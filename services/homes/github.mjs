import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { assertSafeRepoPath, isManagedBackupFile } from "./markdown.mjs";

const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_CONFLICT_BLOB_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const windows = process.platform === "win32";
const ghBinary = windows ? "gh.exe" : "gh";

const HTTP_REASONS = {
	301: "仓库已改名或迁移",
	302: "仓库已迁移",
	401: "GitHub 登录已失效或无凭据",
	403: "权限不足或触发限流",
	404: "仓库、分支或对象不存在，或当前账号无权访问",
	409: "仓库为空或提交冲突",
	422: "提交被拒绝或分支已被其他提交推进",
	429: "请求过于频繁",
};

export class BackupError extends Error {
	constructor(message, code = "BACKUP_ERROR") {
		super(message);
		this.name = "BackupError";
		this.code = code;
	}
}

export class BackupConflictError extends BackupError {
	constructor(message, conflicts, rootReadmeConflict) {
		super(message, rootReadmeConflict ? "ROOT_README_CONFLICT" : "FILE_CONFLICT");
		this.name = "BackupConflictError";
		this.conflicts = conflicts;
		this.rootReadmeConflict = rootReadmeConflict;
	}
}

export function validateRepo(repo) {
	if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
		throw new BackupError("GitHub 仓库须写成 owner/repo", "INVALID_REPO");
	}
	return repo;
}

/** 计算与 Git 对象库一致的 blob SHA-1，用于离线比对无变化文件。 */
export function gitBlobSha1(content) {
	const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
	return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

function isAbsoluteDir(dir) {
	return windows ? /^[a-z]:[\\/]/i.test(dir) : isAbsolute(dir);
}

/** 从绝对 PATH 条目定位 gh 可执行文件，不从当前工作目录查找。 */
export function locateGh(pathEnv = process.env.PATH ?? "") {
	for (const entry of pathEnv.split(delimiter)) {
		const dir = windows && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
		if (!isAbsoluteDir(dir)) continue;
		const candidate = join(dir, ghBinary);
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// 继续尝试下一个 PATH 目录。
		}
	}
	throw new BackupError("找不到 GitHub CLI（gh），请先安装并登录 github.com", "GH_NOT_FOUND");
}

/** 解析 gh api --include 的 HTTP 响应头与正文，兼容多重状态头与 CRLF/LF。 */
export function parseIncludedResponse(rawText) {
	let rest = rawText;
	let status;
	while (/^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.test(rest)) {
		const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(rest);
		status = Number(match[1]);
		const sep = /\r?\n\r?\n/.exec(rest);
		if (!sep) return { status, data: undefined };
		rest = rest.slice(sep.index + sep[0].length);
	}
	if (status === undefined) return undefined;
	const trimmed = rest.trim();
	if (!trimmed) return { status, data: undefined };
	try {
		return { status, data: JSON.parse(trimmed) };
	} catch {
		return { status, data: undefined };
	}
}

/**
 * 创建基于 `gh api` 的请求函数。
 * 全部参数以数组传入且不经 shell，JSON 负载通过 stdin 传递，避免命令注入和参数暴露。
 */
export function createGhApi({ executable, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn } = {}) {
	let resolvedExecutable = executable;
	return async function ghApi(method, endpoint, body, signal) {
		if (!resolvedExecutable) resolvedExecutable = locateGh();
		if (signal?.aborted) throw new BackupError("备份已取消", "ABORTED");

		const args = [
			"api",
			"--hostname",
			"github.com",
			"--include",
			"--method",
			method,
			"-H",
			"Accept: application/vnd.github+json",
			"-H",
			"X-GitHub-Api-Version: 2022-11-28",
		];
		if (body !== undefined) args.push("--input", "-");
		args.push(endpoint);

		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			if (/^GH_DEBUG$/i.test(key)) delete env[key];
		}
		env.GH_PROMPT_DISABLED = "1";
		env.GH_NO_UPDATE_NOTIFIER = "1";

		return new Promise((resolve, reject) => {
			let finished = false;
			let timedOut = false;
			let aborted = false;
			let overflow = false;
			let stdoutBytes = 0;
			let stderrBytes = 0;
			const stdoutChunks = [];
			const stderrChunks = [];

			const child = spawnImpl(resolvedExecutable, args, {
				env,
				shell: false,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			});

			const done = (err, value) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				if (err) reject(err);
				else resolve(value);
			};

			const stopChild = () => {
				try {
					child.kill();
				} catch {
					// 进程可能已退出。
				}
			};

			const timer = setTimeout(() => {
				timedOut = true;
				stopChild();
			}, timeoutMs);
			timer.unref?.();

			const onAbort = () => {
				aborted = true;
				stopChild();
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			child.stdout?.on("data", (chunk) => {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				stdoutBytes += buf.byteLength;
				if (stdoutBytes > MAX_RESPONSE_BYTES) {
					overflow = true;
					stopChild();
					return;
				}
				stdoutChunks.push(buf);
			});

			child.stderr?.on("data", (chunk) => {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				if (stderrBytes < 65_536) {
					stderrBytes += buf.byteLength;
					stderrChunks.push(buf);
				}
			});

			child.on("error", () => {
				done(new BackupError("无法启动 GitHub CLI（gh）", "GH_EXEC_FAILED"));
			});

			child.on("close", (code) => {
				if (aborted) return done(new BackupError("备份已取消", "ABORTED"));
				if (timedOut) return done(new BackupError("GitHub CLI 请求超时", "GH_TIMEOUT"));
				if (overflow) return done(new BackupError("GitHub 响应超过大小上限", "RESPONSE_TOO_LARGE"));

				const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
				const parsed = parseIncludedResponse(stdoutText);
				if (parsed) return done(null, parsed);

				// 不把原始 stderr 暴露给调用方，避免泄露令牌或敏感信息。
				const stderrText = Buffer.concat(stderrChunks).toString("utf8");
				const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(stderrText);
				if (httpMatch) return done(null, { status: Number(httpMatch[1]), data: undefined });
				if (/not logged|gh auth login|authentication/i.test(stderrText)) {
					return done(new BackupError("GitHub CLI 未登录，请先执行 gh auth login", "GH_UNAUTHENTICATED"));
				}
				if (code === 0) return done(new BackupError("GitHub API 响应格式无效", "BAD_RESPONSE"));
				return done(new BackupError("调用 GitHub CLI 失败，请检查登录状态和网络", "GH_FAILED"));
			});

			child.stdin?.on("error", () => {
				// 目标进程提前关闭 stdin 时交由 close 事件处理。
			});
			if (body !== undefined) {
				child.stdin?.end(JSON.stringify(body), "utf8");
			} else {
				child.stdin?.end();
			}
		});
	};
}

function expectStatus(reply, allowedStatuses, context) {
	if (!reply || typeof reply.status !== "number") {
		throw new BackupError(`${context}：GitHub 响应格式无效`, "BAD_RESPONSE");
	}
	if (allowedStatuses.includes(reply.status)) return reply.data;
	const reason = HTTP_REASONS[reply.status];
	throw new BackupError(`${context}失败（HTTP ${reply.status}${reason ? `：${reason}` : ""}）`, `HTTP_${reply.status}`);
}

function encodeBranchRef(branch) {
	return branch
		.split("/")
		.map((part) => encodeURIComponent(part))
		.join("/");
}

async function readBackupTree(api, base, rootTreeSha, signal) {
	const full = expectStatus(
		await api("GET", `${base}/git/trees/${rootTreeSha}?recursive=1`, undefined, signal),
		[200],
		"读取仓库文件树",
	);
	if (!full || !Array.isArray(full.tree) || typeof full.truncated !== "boolean") {
		throw new BackupError("GitHub 文件树响应格式无效", "BAD_RESPONSE");
	}
	const entries = new Map();
	if (!full.truncated) {
		for (const item of full.tree) {
			if (item && typeof item.path === "string" && typeof item.type === "string" && typeof item.sha === "string") {
				entries.set(item.path, { type: item.type, sha: item.sha });
			}
		}
		return entries;
	}

	// 完整树被截断时，读取根目录以及所有年份目录（YYYY/），跳过仓库中其他无关目录。
	const queue = [{ prefix: "", sha: rootTreeSha }];
	const visited = new Set([""]);
	while (queue.length > 0) {
		const current = queue.shift();
		const level = expectStatus(
			await api("GET", `${base}/git/trees/${current.sha}`, undefined, signal),
			[200],
			`读取目录 ${current.prefix || "/"}`,
		);
		if (!level || !Array.isArray(level.tree) || typeof level.truncated !== "boolean") {
			throw new BackupError("GitHub 目录响应格式无效", "BAD_RESPONSE");
		}
		if (level.truncated) {
			throw new BackupError(`仓库目录 ${current.prefix || "/"} 条目过多被截断，已中止以免误覆盖`, "TREE_TRUNCATED");
		}
		for (const item of level.tree) {
			if (!item || typeof item.path !== "string" || typeof item.type !== "string" || typeof item.sha !== "string") continue;
			const fullPath = current.prefix ? `${current.prefix}/${item.path}` : item.path;
			entries.set(fullPath, { type: item.type, sha: item.sha });
			const shouldDescend = item.type === "tree" && (current.prefix !== "" || /^\d{4}$/.test(item.path));
			if (shouldDescend && !visited.has(fullPath)) {
				visited.add(fullPath);
				queue.push({ prefix: fullPath, sha: item.sha });
			}
		}
	}
	return entries;
}

async function readBlobText(api, base, sha, signal) {
	if (!GIT_SHA.test(sha)) throw new BackupError("GitHub 文件对象编号无效", "BAD_RESPONSE");
	const blob = expectStatus(await api("GET", `${base}/git/blobs/${sha}`, undefined, signal), [200], "读取已有文件内容");
	if (!blob || typeof blob !== "object") throw new BackupError("GitHub Blob 响应格式无效", "BAD_RESPONSE");
	if (typeof blob.size === "number" && blob.size > MAX_CONFLICT_BLOB_BYTES) return undefined;
	if (typeof blob.content !== "string") return undefined;
	if (blob.encoding === "base64") {
		return Buffer.from(blob.content.replace(/\s+/g, ""), "base64").toString("utf8");
	}
	if (blob.encoding === "utf-8" || blob.encoding === "utf8") {
		return blob.content;
	}
	return undefined;
}

/**
 * 将渲染好的备份文件单向、增量、原子地提交到单人 GitHub 私有仓库默认分支。
 * 不 force，不删除仓库原有文件，不覆盖非本程序托管文件（包含根 README.md 冲突检查），无变化不提交。
 */
export async function pushBackup({ repo, files, api, commitMessage, signal }) {
	validateRepo(repo);
	if (!(files instanceof Map)) throw new BackupError("备份文件集合格式无效", "INVALID_FILES");
	if (typeof api !== "function") throw new BackupError("缺少 GitHub API 调用器", "INVALID_API");

	const normalized = new Map();
	const lowerSeen = new Set();
	for (const [filePath, content] of files.entries()) {
		assertSafeRepoPath(filePath);
		if (typeof content !== "string") throw new BackupError(`备份文件内容必须是文本：${filePath}`, "INVALID_FILES");
		const lower = filePath.toLowerCase();
		if (lowerSeen.has(lower)) throw new BackupError(`备份文件存在大小写重名冲突：${filePath}`, "DUPLICATE_PATH");
		lowerSeen.add(lower);
		normalized.set(filePath, content);
	}

	const base = `/repos/${repo}`;
	const info = expectStatus(await api("GET", base, undefined, signal), [200], "检查目标仓库");
	if (!info || typeof info !== "object") throw new BackupError("GitHub 仓库信息格式无效", "BAD_RESPONSE");
	if (String(info.full_name ?? "").toLowerCase() !== repo.toLowerCase()) {
		throw new BackupError("GitHub 仓库名不符，可能已改名或迁移", "REPO_MISMATCH");
	}
	// 组织内部仓库也可能返回 private: true，必须同时校验 visibility 与 owner.type。
	if (info.private !== true || info.visibility !== "private") {
		throw new BackupError("目标 GitHub 仓库不是私有仓库，已拒绝备份", "REPO_NOT_PRIVATE");
	}
	if (info.fork !== false) {
		throw new BackupError("目标 GitHub 仓库不能是 fork", "REPO_IS_FORK");
	}
	if (info.owner?.type !== "User") {
		throw new BackupError("目标 GitHub 仓库必须是单人账号名下的私有仓库", "REPO_NOT_PERSONAL");
	}
	if (info.archived === true || info.disabled === true) {
		throw new BackupError("目标 GitHub 仓库已归档或停用，无法写入", "REPO_READONLY");
	}
	if (typeof info.default_branch !== "string" || !info.default_branch) {
		throw new BackupError("目标 GitHub 仓库没有默认分支", "NO_DEFAULT_BRANCH");
	}
	const branch = info.default_branch;

	const branchReply = await api("GET", `${base}/branches/${encodeURIComponent(branch)}`, undefined, signal);
	if (branchReply?.status === 404 || branchReply?.status === 409) {
		throw new BackupError(`目标仓库默认分支 ${branch} 不存在或仓库为空，请先初始化提交后再备份`, "EMPTY_OR_MISSING_BRANCH");
	}
	const branchInfo = expectStatus(branchReply, [200], "读取默认分支");
	const headCommitSha = branchInfo?.commit?.sha;
	const baseTreeSha = branchInfo?.commit?.commit?.tree?.sha;
	if (
		typeof headCommitSha !== "string" ||
		!GIT_SHA.test(headCommitSha) ||
		typeof baseTreeSha !== "string" ||
		!GIT_SHA.test(baseTreeSha)
	) {
		throw new BackupError("默认分支提交信息格式无效", "BAD_RESPONSE");
	}

	const remoteEntries = await readBackupTree(api, base, baseTreeSha, signal);
	const remoteLowerMap = new Map();
	for (const remotePath of remoteEntries.keys()) {
		remoteLowerMap.set(remotePath.toLowerCase(), remotePath);
	}
	const managedCache = new Map();
	async function isRemoteManaged(remotePath, entry) {
		if (!entry || entry.type !== "blob") return false;
		if (managedCache.has(remotePath)) return managedCache.get(remotePath);
		const text = await readBlobText(api, base, entry.sha, signal);
		const managed = isManagedBackupFile(text);
		managedCache.set(remotePath, managed);
		return managed;
	}

	// 校验所有变更路径：无变化跳过；已有文件若非本程序托管（含大小写碰撞）则拒绝覆盖。
	const toUpload = [];
	const conflicts = [];
	let rootReadmeConflict = false;
	let unchanged = 0;

	for (const [filePath, content] of normalized.entries()) {
		const parts = filePath.split("/");
		let prefixConflict = false;
		for (let i = 1; i < parts.length; i++) {
			const parentPath = parts.slice(0, i).join("/");
			const matchedParent = remoteLowerMap.get(parentPath.toLowerCase());
			const parentEntry = matchedParent ? remoteEntries.get(matchedParent) : undefined;
			if (parentEntry && parentEntry.type !== "tree") {
				conflicts.push(matchedParent);
				prefixConflict = true;
			}
		}
		if (prefixConflict) continue;

		const existing = remoteEntries.get(filePath);
		if (!existing) {
			const caseVariant = remoteLowerMap.get(filePath.toLowerCase());
			if (caseVariant && caseVariant !== filePath) {
				const variantEntry = remoteEntries.get(caseVariant);
				// 根 README 大小写碰撞一律视为用户文件；备份目录内若为本程序旧托管文件，则允许随重命名清理替换。
				const removableManagedVariant =
					filePath !== "README.md" && /^\d{4}\//.test(caseVariant) && (await isRemoteManaged(caseVariant, variantEntry));
				if (!removableManagedVariant) {
					conflicts.push(caseVariant);
					if (filePath === "README.md") rootReadmeConflict = true;
					continue;
				}
			}
		}

		const localSha = gitBlobSha1(content);
		if (existing) {
			if (existing.type !== "blob") {
				conflicts.push(filePath);
				if (filePath === "README.md") rootReadmeConflict = true;
				continue;
			}
			if (existing.sha === localSha) {
				unchanged++;
				continue;
			}
			if (!(await isRemoteManaged(filePath, existing))) {
				conflicts.push(filePath);
				if (filePath === "README.md") rootReadmeConflict = true;
				continue;
			}
		}
		toUpload.push({ filePath, content, expectedSha: localSha });
	}

	if (conflicts.length > 0) {
		const unique = [...new Set(conflicts)].sort();
		if (rootReadmeConflict) {
			const others = unique.filter((p) => p.toLowerCase() !== "readme.md");
			const extra = others.length > 0 ? `；另有其他非托管冲突路径：${others.join("、")}` : "";
			throw new BackupConflictError(
				`仓库根 README.md 已存在且不属于 Homes 备份，已中止提交以免覆盖${extra}。请先移走或删除已有 README.md，或改用专用空仓库初始化后再备份。`,
				unique,
				true,
			);
		}
		throw new BackupConflictError(`以下路径已存在且不属于 Homes 备份，已中止提交以免覆盖：${unique.join("、")}`, unique, false);
	}

	// 仅清理备份目录（YYYY/）内已不再属于本次快照的本程序托管旧文件（例如会话改名或禁录清除），绝不删除用户文件。
	const toDelete = [];
	for (const [remotePath, entry] of [...remoteEntries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (entry.type !== "blob" || !/^\d{4}\//.test(remotePath) || normalized.has(remotePath)) continue;
		if (await isRemoteManaged(remotePath, entry)) {
			toDelete.push(remotePath);
		}
	}

	if (toUpload.length === 0 && toDelete.length === 0) {
		return {
			committed: false,
			repo,
			branch,
			baseCommit: headCommitSha,
			commit: headCommitSha,
			uploaded: 0,
			deleted: 0,
			unchanged,
			total: normalized.size,
		};
	}

	// 仅为新增或有变更的文件创建 Blob，与已失效托管文件的删除项通过 base_tree 原子合成单次增量提交。
	const treeItems = [];
	for (const item of toUpload) {
		const created = expectStatus(
			await api(
				"POST",
				`${base}/git/blobs`,
				{ content: Buffer.from(item.content, "utf8").toString("base64"), encoding: "base64" },
				signal,
			),
			[201],
			`上传备份文件 ${item.filePath}`,
		);
		if (typeof created?.sha !== "string" || !GIT_SHA.test(created.sha)) {
			throw new BackupError(`GitHub 返回的文件对象编号无效：${item.filePath}`, "BAD_RESPONSE");
		}
		if (created.sha !== item.expectedSha) {
			throw new BackupError(`上传内容校验不一致：${item.filePath}`, "SHA_MISMATCH");
		}
		treeItems.push({ path: item.filePath, mode: "100644", type: "blob", sha: created.sha });
	}
	for (const obsoletePath of toDelete) {
		treeItems.push({ path: obsoletePath, mode: "100644", type: "blob", sha: null });
	}

	const newTree = expectStatus(
		await api("POST", `${base}/git/trees`, { base_tree: baseTreeSha, tree: treeItems }, signal),
		[201],
		"创建备份文件树",
	);
	if (typeof newTree?.sha !== "string" || !GIT_SHA.test(newTree.sha)) {
		throw new BackupError("GitHub 返回的文件树编号无效", "BAD_RESPONSE");
	}
	if (newTree.sha === baseTreeSha) {
		return {
			committed: false,
			repo,
			branch,
			baseCommit: headCommitSha,
			commit: headCommitSha,
			uploaded: 0,
			deleted: 0,
			unchanged: normalized.size,
			total: normalized.size,
		};
	}

	const summaryParts = [];
	if (toUpload.length > 0) summaryParts.push(`更新 ${toUpload.length} 个文件`);
	if (toDelete.length > 0) summaryParts.push(`移除 ${toDelete.length} 个旧托管文件`);
	const message = commitMessage ?? `备份 Homes 记录（${summaryParts.join("，")}）`;
	const newCommit = expectStatus(
		await api("POST", `${base}/git/commits`, { message, tree: newTree.sha, parents: [headCommitSha] }, signal),
		[201],
		"创建备份提交",
	);
	if (typeof newCommit?.sha !== "string" || !GIT_SHA.test(newCommit.sha)) {
		throw new BackupError("GitHub 返回的提交编号无效", "BAD_RESPONSE");
	}

	// 严格禁止 force 更新分支引用，遇到并发推进返回失败供后续重试。
	expectStatus(
		await api("PATCH", `${base}/git/refs/heads/${encodeBranchRef(branch)}`, { sha: newCommit.sha, force: false }, signal),
		[200],
		"更新默认分支引用",
	);

	return {
		committed: true,
		repo,
		branch,
		baseCommit: headCommitSha,
		commit: newCommit.sha,
		uploaded: toUpload.length,
		deleted: toDelete.length,
		unchanged,
		total: normalized.size,
	};
}
