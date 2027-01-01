import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { BackupConflictError, BackupError, BackupSafetyError } from "./backup-errors.mjs";
import { historyHash } from "./backup-lineage.mjs";
import { assertSafeRepoPath, getBackupLineage, isManagedBackupFile, parseBackupMeta, parseBackupState } from "./markdown.mjs";

const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_CONFLICT_BLOB_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TREE_BATCH_ITEMS = 200;
const DEFAULT_MAX_TREE_BATCH_BYTES = 1024 * 1024;
const DEFAULT_MAX_INLINE_ENTRY_BYTES = 512 * 1024;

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

export { BackupConflictError, BackupError, BackupSafetyError };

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

const sameTip = (first, second) => first?.e === second?.e && first?.u === second?.u;

/** 切换后的历史是完整的，可以按序号逐条核对，不需要为禁录放宽。 */
function verifyRetentionProgression(localLineage, remoteState) {
	const { state: local, events, cutoverTip } = localLineage;
	const details = { localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq };
	if (local.v !== 2) {
		throw new BackupSafetyError(
			"远端已改为只备份永久收录的对话，但当前数据库尚未切换，可能是旧库副本，已拒绝覆盖。",
			"RETENTION_REQUIRED",
			details,
		);
	}
	const { cutover } = local;
	if (remoteState.v === 2) {
		const other = remoteState.cutover;
		if (other.id !== cutover.id || other.seq !== cutover.seq || other.freeze !== cutover.freeze) {
			throw new BackupSafetyError("当前数据库与远端备份的切换记录不同，来源不一致，已拒绝覆盖。", "SOURCE_MISMATCH", details);
		}
		if (local.maxSeq < remoteState.maxSeq) {
			throw new BackupSafetyError(
				`当前快照最大序号（${local.maxSeq}）低于远端已备份序号（${remoteState.maxSeq}），疑似恢复过旧库，已拒绝覆盖和删除。`,
				"STALE_SNAPSHOT",
				details,
			);
		}
	} else if (remoteState.maxSeq !== cutover.freeze || !sameTip(remoteState.tip, cutoverTip)) {
		throw new BackupSafetyError(
			`远端备份（序号 ${remoteState.maxSeq}）与切换时记录的最后一次备份（序号 ${cutover.freeze}）不符，已拒绝覆盖。请核对目标仓库，以及切换后是否仍运行过旧版备份。`,
			"CUTOVER_MISMATCH",
			details,
		);
	}
	const known = events.filter(({ seq }) => seq <= remoteState.maxSeq);
	const entities = new Set(known.map(({ e }) => e));
	const continuous =
		sameTip(known.at(-1), remoteState.tip) &&
		remoteState.anchors.every((anchor) => entities.has(anchor)) &&
		(remoteState.v === 1 || historyHash(known) === remoteState.history);
	if (!continuous) {
		throw new BackupSafetyError("当前数据库与远端备份的历史不连续，已拒绝覆盖和删除。", "SOURCE_MISMATCH", details);
	}
	if (remoteState.tasks === true && local.tasks !== true) {
		throw new BackupSafetyError("远端备份含有跨设备任务，但当前快照没有，已拒绝覆盖和删除。", "SOURCE_MISMATCH", details);
	}
	if (local.maxSeq === remoteState.maxSeq && local.content !== remoteState.content) {
		throw new BackupSafetyError(
			`当前快照与远端备份序号相同（${local.maxSeq}）但内容不一致，已拒绝覆盖。`,
			"DIVERGENT_SNAPSHOT",
			details,
		);
	}
}

/** 远端之后只增加了未导出的对话，导出内容没有变化。此时不必为更新序号单独提交。 */
function onlyActiveSince({ state: local, events }, remoteState) {
	return (
		local.v === 2 &&
		remoteState?.v === 2 &&
		local.content === remoteState.content &&
		events.every(({ seq, kind }) => seq <= remoteState.maxSeq || kind === "active")
	);
}

function verifyRemoteProgression(localLineage, remoteState) {
	if (!localLineage?.state) {
		throw new BackupSafetyError("当前备份缺少快照状态标记，已中止提交以免误覆盖远端备份", "INVALID_LOCAL_STATE");
	}
	const local = localLineage.state;
	if (local.v === 2 || remoteState.v === 2) {
		verifyRetentionProgression(localLineage, remoteState);
		return;
	}
	if (local.maxSeq < remoteState.maxSeq) {
		throw new BackupSafetyError(
			`当前快照最大序号（${local.maxSeq}）低于远端已备份序号（${remoteState.maxSeq}），疑似空库、旧库恢复或并发滞后，已拒绝覆盖和删除。`,
			"STALE_SNAPSHOT",
			{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
		);
	}
	if (remoteState.tasks === true && local.tasks !== true) {
		throw new BackupSafetyError(
			"远端备份已包含跨设备任务记录，但当前快照缺少 tasks 通道数据，疑似上游快照读取版本过旧或来源不一致，已拒绝覆盖和删除。",
			"SOURCE_MISMATCH",
			{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
		);
	}
	if (local.maxSeq === remoteState.maxSeq) {
		if (local.content !== remoteState.content) {
			// 兼容从不读取 tasks 的旧版升级：仅当剥离 tasks 后与远端序号、内容摘要、锚点和前沿完全一致时才允许补全任务记录。
			const legacy = remoteState.tasks !== true && local.tasks === true ? localLineage.getLegacyLineage?.() : undefined;
			const legacyMatches =
				legacy?.state?.maxSeq === remoteState.maxSeq &&
				legacy.state.content === remoteState.content &&
				remoteState.anchors.every((anchor) => legacy.entities.has(anchor)) &&
				(!remoteState.tip || legacy.forgottenEntities.has(remoteState.tip.e) || legacy.updateHashes.has(remoteState.tip.u));
			if (!legacyMatches) {
				throw new BackupSafetyError(
					`当前快照与远端备份序号相同（${local.maxSeq}）但内容不一致，疑似不同来源或历史分叉，已拒绝静默覆盖。`,
					"DIVERGENT_SNAPSHOT",
					{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
				);
			}
		}
		for (const anchor of remoteState.anchors) {
			if (!localLineage.entities.has(anchor)) {
				throw new BackupSafetyError(
					`当前快照与远端备份序号相同（${local.maxSeq}）但来源锚点不匹配，已拒绝覆盖。`,
					"SOURCE_MISMATCH",
					{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
				);
			}
		}
		if (
			remoteState.tip &&
			!localLineage.forgottenEntities.has(remoteState.tip.e) &&
			!localLineage.updateHashes.has(remoteState.tip.u)
		) {
			throw new BackupSafetyError(
				`当前快照与远端备份序号相同（${local.maxSeq}）但前沿记录不匹配，已拒绝覆盖。`,
				"SOURCE_MISMATCH",
				{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
			);
		}
		return;
	}
	// local.maxSeq > remoteState.maxSeq：必须保留远端全部历史锚点，且未禁录的远端前沿记录必须延续存在。
	for (const anchor of remoteState.anchors) {
		if (!localLineage.entities.has(anchor)) {
			throw new BackupSafetyError(
				`当前快照（序号 ${local.maxSeq}）与远端备份（序号 ${remoteState.maxSeq}）来源不一致，缺少远端历史锚点，已拒绝覆盖和删除。`,
				"SOURCE_MISMATCH",
				{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
			);
		}
	}
	if (
		remoteState.tip &&
		!localLineage.forgottenEntities.has(remoteState.tip.e) &&
		!localLineage.updateHashes.has(remoteState.tip.u)
	) {
		throw new BackupSafetyError(
			`当前快照（序号 ${local.maxSeq}）与远端备份（序号 ${remoteState.maxSeq}）不连续，疑似旧库恢复后分叉或来源不同，已拒绝覆盖和删除。`,
			"SOURCE_MISMATCH",
			{ localMaxSeq: local.maxSeq, remoteMaxSeq: remoteState.maxSeq },
		);
	}
}

function hasCaseRenameOverlap(deletePaths, uploadItems) {
	if (deletePaths.length === 0 || uploadItems.length === 0) return false;
	const deleteExact = new Set(deletePaths);
	const deleteLower = new Set(deletePaths.map((p) => p.toLowerCase()));
	for (const item of uploadItems) {
		if (deleteLower.has(item.filePath.toLowerCase()) && !deleteExact.has(item.filePath)) return true;
	}
	const delDirExact = new Set();
	const delDirLower = new Set();
	for (const p of deletePaths) {
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			delDirExact.add(dir);
			delDirLower.add(dir.toLowerCase());
		}
	}
	for (const item of uploadItems) {
		const parts = item.filePath.split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (delDirLower.has(dir.toLowerCase()) && !delDirExact.has(dir)) return true;
		}
	}
	return false;
}

function packTreeBatches(entries, maxItems, maxBytes, envelopeBytes) {
	const batches = [];
	let current = [];
	let currentBytes = envelopeBytes;

	for (const entry of entries) {
		const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
		const nextBytes = current.length === 0 ? envelopeBytes + entryBytes : currentBytes + 1 + entryBytes;
		if (current.length > 0 && (current.length >= maxItems || nextBytes > maxBytes)) {
			batches.push(current);
			current = [entry];
			currentBytes = envelopeBytes + entryBytes;
		} else {
			current.push(entry);
			currentBytes = nextBytes;
		}
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

function verifyBatchRootEntries(createdTree, batch, expectedShaByPath) {
	if (!Array.isArray(createdTree?.tree) || createdTree.truncated === true) return;
	const rootMap = new Map();
	for (const item of createdTree.tree) {
		if (item && typeof item.path === "string" && typeof item.type === "string" && typeof item.sha === "string") {
			rootMap.set(item.path, item);
		}
	}
	for (const entry of batch) {
		if (entry.path.includes("/")) continue;
		const landed = rootMap.get(entry.path);
		if (entry.sha === null) {
			if (landed) throw new BackupError(`根路径清理核验失败：${entry.path}`, "TREE_VERIFY_FAILED");
			continue;
		}
		const expectedSha = expectedShaByPath.get(entry.path);
		if (!landed || landed.type !== "blob" || landed.sha !== expectedSha) {
			throw new BackupError(`根路径内容校验不一致：${entry.path}`, "SHA_MISMATCH");
		}
	}
}

function verifyFinalTreeIntegrity(verifiedEntries, remoteEntries, toUpload, toDelete) {
	for (const item of toUpload) {
		const landed = verifiedEntries.get(item.filePath);
		if (!landed || landed.type !== "blob" || landed.sha !== item.expectedSha) {
			throw new BackupError(`备份文件树完整性核验失败：${item.filePath}`, "SHA_MISMATCH");
		}
	}

	for (const obsoletePath of toDelete) {
		if (verifiedEntries.has(obsoletePath)) {
			throw new BackupError(`旧托管文件清理核验失败：${obsoletePath}`, "TREE_VERIFY_FAILED");
		}
	}

	const uploadedPaths = new Set(toUpload.map((item) => item.filePath));
	const deletedPaths = new Set(toDelete);
	for (const [remotePath, prevEntry] of remoteEntries.entries()) {
		// 根目录的非年份目录（如 notes/）按顶层 tree SHA 核验，即使递归树被截断也能保证其内部零改动。
		if (!remotePath.includes("/") && prevEntry.type === "tree" && !/^\d{4}$/.test(remotePath)) {
			const afterDir = verifiedEntries.get(remotePath);
			if (!afterDir || afterDir.type !== "tree" || afterDir.sha !== prevEntry.sha) {
				throw new BackupError(`非备份目录完整性核验失败：${remotePath}`, "TREE_VERIFY_FAILED");
			}
			continue;
		}
		if (prevEntry.type !== "blob" || uploadedPaths.has(remotePath) || deletedPaths.has(remotePath)) continue;
		if (remotePath.includes("/") && !/^\d{4}\//.test(remotePath)) continue;
		const after = verifiedEntries.get(remotePath);
		if (!after || after.type !== "blob" || after.sha !== prevEntry.sha) {
			throw new BackupError(`已有文件完整性核验失败（可能被意外修改或移除）：${remotePath}`, "TREE_VERIFY_FAILED");
		}
	}
}

/**
 * 将渲染好的备份文件单向、增量、原子地提交到单人 GitHub 私有仓库默认分支。
 * 不 force，不清理仓库，不覆盖非本程序托管文件，并校验远端状态标记防止旧快照、空库或异源覆盖删除。
 * 常规文件通过 POST /git/trees 内联 content 按 UTF-8 JSON 大小和条数分批链式构造文件树，超大单文件回退 POST /git/blobs，最终仍只产生单次提交。
 */
export async function pushBackup({
	repo,
	files,
	api,
	commitMessage,
	signal,
	maxTreeBatchItems = DEFAULT_MAX_TREE_BATCH_ITEMS,
	maxTreeBatchBytes = DEFAULT_MAX_TREE_BATCH_BYTES,
	maxInlineEntryBytes = DEFAULT_MAX_INLINE_ENTRY_BYTES,
}) {
	validateRepo(repo);
	if (!(files instanceof Map)) throw new BackupError("备份文件集合格式无效", "INVALID_FILES");
	if (typeof api !== "function") throw new BackupError("缺少 GitHub API 调用器", "INVALID_API");
	if (
		!Number.isSafeInteger(maxTreeBatchItems) ||
		maxTreeBatchItems < 1 ||
		!Number.isSafeInteger(maxTreeBatchBytes) ||
		maxTreeBatchBytes < 512 ||
		!Number.isSafeInteger(maxInlineEntryBytes) ||
		maxInlineEntryBytes < 1
	) {
		throw new BackupError("文件树分批参数无效", "INVALID_OPTIONS");
	}

	const localLineage = getBackupLineage(files);
	const retained = localLineage?.state.v === 2;
	if (retained && !localLineage.events) {
		throw new BackupSafetyError(
			"备份文件集合缺少历史记录，已中止。请在同一进程中把 renderBackup 的返回值原样传给 pushBackup。",
			"INVALID_LOCAL_STATE",
		);
	}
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
	const blobTextCache = new Map();
	async function getRemoteText(remotePath, entry) {
		if (!entry || entry.type !== "blob") return undefined;
		if (blobTextCache.has(remotePath)) return blobTextCache.get(remotePath);
		const text = await readBlobText(api, base, entry.sha, signal);
		blobTextCache.set(remotePath, text);
		return text;
	}
	async function inspectRemoteFile(remotePath, entry) {
		const text = await getRemoteText(remotePath, entry);
		const managed = isManagedBackupFile(text);
		return { text, managed, meta: managed ? parseBackupMeta(text) : undefined };
	}

	// 优先校验根 README.md：核对托管归属与快照状态（最大 seq 与来源锚点），阻止旧快照、空库或异源覆盖删除。
	const remoteRoot = remoteEntries.get("README.md");
	const localRoot = normalized.get("README.md");
	let remoteProgress;
	if (remoteRoot && remoteRoot.type === "blob") {
		const localRootSha = localRoot !== undefined ? gitBlobSha1(localRoot) : undefined;
		if (remoteRoot.sha !== localRootSha) {
			const remoteRootText = await getRemoteText("README.md", remoteRoot);
			if (isManagedBackupFile(remoteRootText)) {
				const remoteState = parseBackupState(remoteRootText);
				if (remoteState.kind === "invalid") {
					throw new BackupSafetyError("远端根 README.md 的备份状态标记损坏，已中止以免误覆盖或误删。", "INVALID_REMOTE_STATE");
				}
				if (remoteState.kind === "valid") {
					verifyRemoteProgression(localLineage, remoteState.state);
					remoteProgress = remoteState.state;
				} else if (retained) {
					throw new BackupSafetyError("远端根 README.md 没有备份状态标记，无法核对切换前的历史，已拒绝覆盖。", "CUTOVER_MISMATCH");
				} else if (
					(localLineage?.state?.maxSeq ?? 0) === 0 &&
					[...remoteEntries.entries()].some(([p, e]) => e.type === "blob" && /^\d{4}\//.test(p))
				) {
					throw new BackupSafetyError("远端已有历史备份且当前快照为空，已拒绝覆盖或删除。", "STALE_SNAPSHOT", {
						localMaxSeq: 0,
					});
				}
			}
		}
	}

	// 仓库没有根索引时，只允许从未备份过的库写入，并且仓库中不能有其他来源的备份。
	if (retained && !remoteRoot) {
		let occupied = localLineage.state.cutover.freeze > 0;
		for (const [remotePath, entry] of remoteEntries) {
			if (occupied) break;
			if (entry.type === "blob" && /^\d{4}\//.test(remotePath)) occupied = (await inspectRemoteFile(remotePath, entry)).managed;
		}
		if (occupied) {
			throw new BackupSafetyError(
				"远端缺少根 README.md，无法核对切换前的历史，已拒绝写入。请核对目标仓库，并从 Git 历史恢复该文件。",
				"CUTOVER_MISMATCH",
			);
		}
	}

	function canReplaceOrDeleteManaged(meta) {
		if (!meta || !localLineage) return false;
		if (meta.kind === "session") {
			return localLineage.activeSessionEntities.has(meta.entity) || localLineage.forgottenEntities.has(meta.entity);
		}
		if (meta.kind === "topic") {
			return localLineage.activeTopicEntities.has(meta.entity);
		}
		if (meta.kind === "task") {
			return Boolean(localLineage.activeTaskEntities?.has(meta.entity));
		}
		return false;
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
				// 根 README 大小写碰撞一律视为用户文件；备份目录内仅当确认属于本快照活跃会话或任务的旧托管文件时，才允许随重命名替换。
				let removableManagedVariant = false;
				if (filePath !== "README.md" && /^\d{4}\//.test(caseVariant)) {
					const inspected = await inspectRemoteFile(caseVariant, variantEntry);
					removableManagedVariant = inspected.managed && canReplaceOrDeleteManaged(inspected.meta);
				}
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
			const inspected = await inspectRemoteFile(filePath, existing);
			if (!inspected.managed) {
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

	// 仅清理确认属于本快照改名或禁录的本程序托管旧文件，绝不删除用户文件或其他来源的托管文件。
	const toDelete = [];
	const candidateIndexDeletes = [];
	const preservedManagedPaths = [];
	for (const [remotePath, entry] of [...remoteEntries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (entry.type !== "blob" || !/^\d{4}\//.test(remotePath) || normalized.has(remotePath)) continue;
		const inspected = await inspectRemoteFile(remotePath, entry);
		if (!inspected.managed) continue;
		if (canReplaceOrDeleteManaged(inspected.meta)) {
			toDelete.push(remotePath);
		} else if (inspected.meta?.kind === "index" && remotePath.endsWith("/README.md")) {
			candidateIndexDeletes.push(remotePath);
		} else {
			preservedManagedPaths.push(remotePath);
		}
	}

	// 仅当存在明确禁录且对应年/月/日目录下已无任何保留的托管文件时，才清理已空的托管索引。
	if (candidateIndexDeletes.length > 0 && (localLineage?.forgottenEntities?.size ?? 0) > 0) {
		const activePaths = [...normalized.keys(), ...preservedManagedPaths];
		for (const indexPath of candidateIndexDeletes) {
			const dirPrefix = indexPath.slice(0, -"README.md".length);
			const hasRemainingManaged = activePaths.some((p) => p.startsWith(dirPrefix));
			if (!hasRemainingManaged) {
				toDelete.push(indexPath);
			}
		}
	}
	toDelete.sort();

	const stateOnly = toUpload.length === 1 && toUpload[0].filePath === "README.md";
	const unpublished = stateOnly && toDelete.length === 0 && onlyActiveSince(localLineage, remoteProgress);
	if (unpublished || (toUpload.length === 0 && toDelete.length === 0)) {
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

	// 常规文件直接以 UTF-8 content 内联进 POST /git/trees，仅超大单文件或非法代理项回退 POST /git/blobs；按实测 UTF-8 JSON 字节数和条数拆批链式构造 base_tree。
	const envelopeBytes = Buffer.byteLength(JSON.stringify({ base_tree: "0".repeat(64), tree: [] }), "utf8");
	const expectedShaByPath = new Map(toUpload.map((item) => [item.filePath, item.expectedSha]));
	const deleteEntries = toDelete.map((obsoletePath) => ({ path: obsoletePath, mode: "100644", type: "blob", sha: null }));
	const uploadEntries = [];
	let blobUploads = 0;

	for (const item of toUpload) {
		const inlineEntry = { path: item.filePath, mode: "100644", type: "blob", content: item.content };
		const inlineBytes = Buffer.byteLength(JSON.stringify(inlineEntry), "utf8");
		const wellFormed = typeof item.content.isWellFormed === "function" ? item.content.isWellFormed() : true;
		const needsBlob = !wellFormed || inlineBytes > maxInlineEntryBytes || envelopeBytes + inlineBytes > maxTreeBatchBytes;
		if (needsBlob) {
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
			blobUploads++;
			uploadEntries.push({ path: item.filePath, mode: "100644", type: "blob", sha: created.sha });
		} else {
			uploadEntries.push(inlineEntry);
		}
	}

	// 存在大小写重命名重叠时，先单独提交删除批次再链式提交上传批次，避免中间树或批内大小写碰撞。
	const batches = hasCaseRenameOverlap(toDelete, toUpload)
		? [
				...packTreeBatches(deleteEntries, maxTreeBatchItems, maxTreeBatchBytes, envelopeBytes),
				...packTreeBatches(uploadEntries, maxTreeBatchItems, maxTreeBatchBytes, envelopeBytes),
			]
		: packTreeBatches([...deleteEntries, ...uploadEntries], maxTreeBatchItems, maxTreeBatchBytes, envelopeBytes);

	let currentTreeSha = baseTreeSha;
	for (const batch of batches) {
		const payload = { base_tree: currentTreeSha, tree: batch };
		const createdTree = expectStatus(await api("POST", `${base}/git/trees`, payload, signal), [201], "创建备份文件树");
		if (typeof createdTree?.sha !== "string" || !GIT_SHA.test(createdTree.sha)) {
			throw new BackupError("GitHub 返回的文件树编号无效", "BAD_RESPONSE");
		}
		verifyBatchRootEntries(createdTree, batch, expectedShaByPath);
		currentTreeSha = createdTree.sha;
	}

	// 在创建提交与更新分支前，只读复核最终文件树的完整内容与删除结果；若递归树截断则逐级安全核验，不静默放过。
	const verifiedEntries = await readBackupTree(api, base, currentTreeSha, signal);
	verifyFinalTreeIntegrity(verifiedEntries, remoteEntries, toUpload, toDelete);

	if (currentTreeSha === baseTreeSha) {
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
			treeBatches: batches.length,
			blobUploads,
		};
	}

	const summaryParts = [];
	if (toUpload.length > 0) summaryParts.push(`更新 ${toUpload.length} 个文件`);
	if (toDelete.length > 0) summaryParts.push(`移除 ${toDelete.length} 个旧托管文件`);
	const message = commitMessage ?? `备份 Homes 记录（${summaryParts.join("，")}）`;
	const newCommit = expectStatus(
		await api("POST", `${base}/git/commits`, { message, tree: currentTreeSha, parents: [headCommitSha] }, signal),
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
		treeBatches: batches.length,
		blobUploads,
	};
}
