import { createHash } from "node:crypto";
import { InvalidBlob, maxBlobBytes, type Remote, RemoteIssue } from "./remote.ts";

const origin = "https://api.github.com";
const timeoutMs = 30_000;
const maxJsonBytes = 64 * 1024 * 1024;
const json = "application/vnd.github+json";
const raw = "application/vnd.github.raw+json";
const gitObject = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const filePath = /^v1\/([0-9a-f]{2})\/(\1[0-9a-f]{62})\.bin$/;
const reasons: Record<number, string> = {
	301: "仓库已改名或迁移",
	401: "令牌无效",
	403: "权限不足或请求过于频繁",
	404: "仓库、分支或文件不存在，或令牌无权访问",
	409: "仓库为空或提交冲突",
	422: "请求被拒绝",
	429: "请求过于频繁",
};

interface Reply {
	status: number;
	bytes: Buffer;
}
interface Tree {
	truncated: boolean;
	tree: { path: string; type: string; sha: string }[];
}

/** 将密文存入已初始化的 GitHub 私有仓库的默认分支。失败时不重试，由调用方在下一轮处理。 */
export function github(
	repo: string,
	token: () => Promise<string>,
	request: typeof fetch = fetch,
	service: "chronicle" | "courier" = "chronicle",
): Remote {
	if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) throw new RemoteIssue("GitHub 仓库须写成 owner/name");
	const base = `/repos/${repo}`;

	async function send(path: string, accept: string, limit: number, signal?: AbortSignal, body?: string): Promise<Reply> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
		let problem = "无法取得 GitHub 令牌";
		try {
			stop.throwIfAborted();
			const secret = await abortable(token(), stop);
			problem = "无法连接 GitHub";
			const response = await request(origin + path, {
				method: body === undefined ? "GET" : "PUT",
				headers: { accept, authorization: `Bearer ${secret}`, "user-agent": "pi-roam-homes", "x-github-api-version": "2022-11-28" },
				body,
				redirect: "manual",
				signal: stop,
			});
			const chunks: Uint8Array[] = [];
			if (!response.ok) await response.body?.cancel();
			else {
				let size = 0;
				for await (const chunk of response.body ?? []) {
					size += chunk.byteLength;
					if (size > limit) {
						if (accept === raw) throw new InvalidBlob("分块超过大小上限");
						problem = "GitHub 响应超过大小上限";
						throw new Error(problem);
					}
					chunks.push(chunk);
				}
			}
			return { status: response.status, bytes: Buffer.concat(chunks) };
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof InvalidBlob) throw new InvalidBlob("GitHub 响应超过大小上限");
			// 底层错误可能带有请求头中的令牌，因此只抛出固定文字，不附 cause。
			throw new RemoteIssue(
				timeout.aborted ? "GitHub 请求超时" : problem,
				timeout.aborted || problem === "无法连接 GitHub" ? "downloads" : "round",
			);
		}
	}

	async function read(path: string, signal?: AbortSignal) {
		return parse(expect(200, await send(base + path, json, maxJsonBytes, signal)));
	}
	function parse({ bytes }: Reply) {
		try {
			return JSON.parse(bytes.toString());
		} catch {
			throw new RemoteIssue("GitHub 响应格式不正确");
		}
	}

	/** 检查仓库并返回默认分支名。GitHub 的仓库名不区分大小写。 */
	async function check(signal?: AbortSignal): Promise<string> {
		const info = await read("", signal);
		if (String(info?.full_name).toLowerCase() !== repo.toLowerCase()) throw new RemoteIssue("GitHub 仓库名不符，可能已改名或迁移");
		// 组织内部可见的仓库也返回 private: true，因此还要检查 visibility。
		if (info.private !== true || info.visibility !== "private") throw new RemoteIssue("GitHub 仓库不是私有仓库");
		if (info.fork !== false) throw new RemoteIssue("GitHub 仓库不能是 fork");
		if (typeof info.default_branch !== "string" || !info.default_branch) throw new RemoteIssue("GitHub 仓库没有默认分支");
		return info.default_branch;
	}

	async function tree(sha: string, recursive: boolean, signal?: AbortSignal): Promise<Tree> {
		if (!gitObject.test(sha)) throw new RemoteIssue("GitHub 响应格式不正确");
		const found = await read(`/git/trees/${sha}${recursive ? "?recursive=1" : ""}`, signal);
		if (!Array.isArray(found?.tree) || typeof found.truncated !== "boolean") throw new RemoteIssue("GitHub 响应格式不正确");
		if (found.truncated && !recursive) throw new RemoteIssue("GitHub 文件列表不完整");
		return found;
	}

	/** 完整文件树被截断时，逐级读取密文目录。 */
	async function walk(root: string, files: Map<string, string>, signal?: AbortSignal) {
		let folders = [{ path: "", sha: root }];
		for (const name of [new RegExp(`^${service}$`), /^v1$/, /^[0-9a-f]{2}$/]) {
			const next: typeof folders = [];
			for (const folder of folders)
				for (const entry of (await tree(folder.sha, false, signal)).tree)
					if (entry.type === "tree" && name.test(entry.path)) next.push({ path: `${folder.path}${entry.path}/`, sha: entry.sha });
			folders = next;
		}
		for (const folder of folders) collect(files, service, (await tree(folder.sha, false, signal)).tree, folder.path);
	}

	// Contents 可能把没有空字节的短密文当成文本转码。按 Git 对象读取原始字节，再独立校验密文摘要。
	let blobs = new Map<string, string>();
	async function blob(id: string, sha: unknown, signal?: AbortSignal) {
		if (typeof sha !== "string" || !gitObject.test(sha)) throw new RemoteIssue("GitHub 文件对象编号不正确");
		const { bytes } = expect(200, await send(`${base}/git/blobs/${sha}`, raw, maxBlobBytes, signal));
		if (hash(bytes) !== id) throw new InvalidBlob("GitHub 密文与 id 不符");
		return bytes;
	}

	return {
		async list(signal) {
			const branch = await check(signal);
			const head = await read(`/branches/${encodeURIComponent(branch)}`, signal);
			const root = String(head?.commit?.commit?.tree?.sha);
			const all = await tree(root, true, signal);
			const files = new Map<string, string>();
			if (all.truncated) await walk(root, files, signal);
			else collect(files, service, all.tree);
			blobs = files;
			return [...files.keys()];
		},
		async get(id, signal) {
			const sha = blobs.get(id) ?? (await read(contents(service, id), signal))?.sha;
			return blob(id, sha, signal);
		},
		async put(id, bytes, signal) {
			const path = contents(service, id);
			if (bytes.byteLength > maxBlobBytes) throw new RemoteIssue("密文超过大小上限");
			const copy = Buffer.from(bytes);
			if (hash(copy) !== id) throw new RemoteIssue("密文与 id 不符");
			const branch = await check(signal);
			const body = JSON.stringify({ message: "同步密文", content: copy.toString("base64"), branch });
			// 请求不带 sha，GitHub 不会覆盖已有文件，而是返回 422。
			const reply = await send(base + path, json, maxJsonBytes, signal, body);
			if (reply.status === 422) {
				// 对照写入分支上的当前对象，不能仅依赖上一次列出的清单。
				const old = await send(base + path, json, maxJsonBytes, signal);
				if (old.status === 200) {
					await blob(id, parse(old)?.sha, signal);
					return;
				}
			}
			expect(201, reply);
		},
	};
}

function contents(service: string, id: string): string {
	if (!/^[0-9a-f]{64}$/.test(id)) throw new RemoteIssue("密文 id 不正确");
	return `/contents/${service}/v1/${id.slice(0, 2)}/${id}.bin`;
}

function collect(files: Map<string, string>, service: string, entries: Tree["tree"], folder = "") {
	for (const entry of entries) {
		const path = folder + entry.path;
		const id = entry.type === "blob" && path.startsWith(`${service}/`) && filePath.exec(path.slice(service.length + 1))?.[2];
		if (id) files.set(id, entry.sha);
	}
}

function hash(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function expect(status: number, reply: Reply): Reply {
	if (reply.status === status) return reply;
	const reason = reasons[reply.status];
	throw new RemoteIssue(
		`GitHub 返回 ${reply.status}${reason ? `：${reason}` : ""}`,
		reply.status === 404 ? "item" : reply.status >= 500 || reply.status === 408 ? "downloads" : "round",
	);
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const stop = () => reject(signal.reason);
	signal.addEventListener("abort", stop, { once: true });
	try {
		return await Promise.race([work, promise]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
