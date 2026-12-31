import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	BackupConflictError,
	BackupError,
	BackupSafetyError,
	createGhApi,
	gitBlobSha1,
	MANAGED_MARKER,
	main,
	parseBackupState,
	pushBackup,
	renderBackup,
	runBackup,
} from "../services/homes/backup.mjs";
import { parseIncludedResponse } from "../services/homes/github.mjs";
import { assertSafeRepoPath, isManagedBackupFile, sensitive } from "../services/homes/markdown.mjs";

const tmpRoot = resolve(".tmp");
const createdDirs = [];
after(async () => {
	for (const dir of createdDirs) {
		await rm(dir, { recursive: true, force: true, maxRetries: 3 });
	}
});

async function makeTempDir() {
	await mkdir(tmpRoot, { recursive: true });
	const dir = await mkdtemp(join(tmpRoot, "backup-"));
	createdDirs.push(dir);
	return dir;
}

/** 将北京时间 ISO 字符串转为毫秒时间戳，避免测试受本机时区影响。 */
function bjt(isoWithoutTz) {
	return Date.parse(`${isoWithoutTz}+08:00`);
}

function sha1Hex(text) {
	return createHash("sha1").update(text).digest("hex");
}

/** 验证备份结果中所有相对 Markdown 链接都能解析到实际存在的文件。 */
function assertAllRelativeLinksValid(files) {
	const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
	for (const [filePath, content] of files.entries()) {
		// 跳过围栏代码块，只检验本程序生成的索引和导航链接。
		const lines = content.split("\n");
		let fenceChar = "";
		let fenceLen = 0;
		for (const line of lines) {
			const open = /^(`{3,}|~{3,})/.exec(line);
			if (open) {
				if (!fenceChar) {
					fenceChar = open[1][0];
					fenceLen = open[1].length;
					continue;
				}
				if (open[1][0] === fenceChar && open[1].length >= fenceLen && line.trim() === open[1]) {
					fenceChar = "";
					fenceLen = 0;
					continue;
				}
			}
			if (fenceChar) continue;
			for (const match of line.matchAll(linkRe)) {
				const target = match[1];
				assert.ok(!/^(?:https?:|javascript:|data:)/i.test(target), `发现非相对链接：${filePath} -> ${target}`);
				const decoded = target
					.split("/")
					.map((seg) => decodeURIComponent(seg))
					.join("/");
				const resolved = posix.normalize(posix.join(posix.dirname(filePath), decoded));
				assert.ok(files.has(resolved), `链接目标不存在：${filePath} -> ${target}（解析为 ${resolved}）`);
			}
		}
	}
}

/** 本地内存模拟 GitHub Git Data API，不发起任何网络请求。 */
function createFakeGitHub({
	repo = "alice/homes-backup",
	repoInfo = {},
	branch = "main",
	initialFiles = { ".gitkeep": "" },
	truncatedRecursive = false,
	truncatedPostTree = false,
	writeQuota = Number.POSITIVE_INFINITY,
	maxRequestBytes = Number.POSITIVE_INFINITY,
	maxTreeRequestBytes = Number.POSITIVE_INFINITY,
	failOn = undefined,
} = {}) {
	const blobs = new Map();
	const trees = new Map();
	const commits = new Map();
	const calls = [];
	const normalizedRepo = repo.toLowerCase();
	let writesUsed = 0;

	function storeBlob(content) {
		const buf = Buffer.from(content, "utf8");
		const sha = gitBlobSha1(buf);
		blobs.set(sha, { content: buf.toString("base64"), encoding: "base64", size: buf.byteLength, text: content });
		return sha;
	}

	function buildTreeFromMap(fileMap) {
		// 将扁平路径树构造成嵌套 Git Tree 对象，支持非递归逐级读取。
		const rootNode = { dirs: new Map(), files: new Map() };
		for (const [filePath, blobSha] of fileMap.entries()) {
			const parts = filePath.split("/");
			let cur = rootNode;
			for (let i = 0; i < parts.length - 1; i++) {
				const name = parts[i];
				if (!cur.dirs.has(name)) cur.dirs.set(name, { dirs: new Map(), files: new Map() });
				cur = cur.dirs.get(name);
			}
			cur.files.set(parts[parts.length - 1], blobSha);
		}
		function materialize(node) {
			const entries = [];
			for (const [name, sub] of [...node.dirs.entries()].sort()) {
				entries.push({ path: name, mode: "040000", type: "tree", sha: materialize(sub) });
			}
			for (const [name, sha] of [...node.files.entries()].sort()) {
				entries.push({ path: name, mode: "100644", type: "blob", sha });
			}
			const sha = sha1Hex(`tree\0${JSON.stringify(entries)}`);
			trees.set(sha, entries);
			return sha;
		}
		return materialize(rootNode);
	}

	function flattenTree(treeSha, prefix = "") {
		const entries = trees.get(treeSha) ?? [];
		const out = [];
		for (const entry of entries) {
			const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;
			out.push({ path: fullPath, mode: entry.mode, type: entry.type, sha: entry.sha });
			if (entry.type === "tree") {
				out.push(...flattenTree(entry.sha, fullPath));
			}
		}
		return out;
	}

	let headSha = null;
	if (initialFiles !== null) {
		const map = new Map();
		for (const [p, text] of Object.entries(initialFiles)) map.set(p, storeBlob(text));
		const rootTreeSha = buildTreeFromMap(map);
		headSha = sha1Hex(`commit\0init\0${rootTreeSha}`);
		commits.set(headSha, { sha: headSha, tree: rootTreeSha, parents: [], message: "初始提交" });
	}

	function currentFiles() {
		if (!headSha) return new Map();
		const commit = commits.get(headSha);
		const out = new Map();
		for (const entry of flattenTree(commit.tree)) {
			if (entry.type === "blob") out.set(entry.path, blobs.get(entry.sha).text);
		}
		return out;
	}

	async function api(method, endpoint, body) {
		const requestBytes = body !== undefined ? Buffer.byteLength(JSON.stringify(body), "utf8") : 0;
		calls.push({ method, endpoint, body, requestBytes });
		if (failOn) {
			const override = failOn({ method, endpoint, body, calls, requestBytes });
			if (override) return override;
		}
		if (method !== "GET") {
			if (requestBytes > maxRequestBytes) {
				return { status: 413, data: { message: "Payload Too Large" } };
			}
			if (method === "POST" && endpoint.endsWith("/git/trees") && requestBytes > maxTreeRequestBytes) {
				return { status: 413, data: { message: "Tree Payload Too Large" } };
			}
			if (++writesUsed > writeQuota) {
				return { status: 403, data: { message: "Secondary rate limit exceeded" } };
			}
		}
		const base = `/repos/${repo}`;
		if (!endpoint.toLowerCase().startsWith(base.toLowerCase())) {
			return { status: 404, data: { message: "Not Found" } };
		}
		const sub = endpoint.slice(base.length);

		if (method === "GET" && sub === "") {
			return {
				status: 200,
				data: {
					full_name: repo,
					private: true,
					visibility: "private",
					fork: false,
					archived: false,
					disabled: false,
					default_branch: branch,
					owner: { type: "User" },
					...repoInfo,
				},
			};
		}

		if (method === "GET" && sub === `/branches/${encodeURIComponent(branch)}`) {
			if (!headSha) return { status: 404, data: { message: "Branch not found" } };
			const commit = commits.get(headSha);
			return { status: 200, data: { name: branch, commit: { sha: headSha, commit: { tree: { sha: commit.tree } } } } };
		}

		const treeMatch = /^\/git\/trees\/([0-9a-f]{40})(\?recursive=1)?$/.exec(sub);
		if (method === "GET" && treeMatch) {
			const [, sha, recursive] = treeMatch;
			if (!trees.has(sha)) return { status: 404, data: { message: "Not Found" } };
			if (recursive) {
				if (truncatedRecursive) return { status: 200, data: { sha, truncated: true, tree: [] } };
				return { status: 200, data: { sha, truncated: false, tree: flattenTree(sha) } };
			}
			return { status: 200, data: { sha, truncated: false, tree: trees.get(sha) } };
		}

		const blobMatch = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(sub);
		if (method === "GET" && blobMatch) {
			const found = blobs.get(blobMatch[1]);
			if (!found) return { status: 404, data: { message: "Not Found" } };
			return { status: 200, data: { sha: blobMatch[1], size: found.size, encoding: "base64", content: found.content } };
		}

		if (method === "POST" && sub === "/git/blobs") {
			assert.equal(body.encoding, "base64");
			const text = Buffer.from(body.content, "base64").toString("utf8");
			const sha = storeBlob(text);
			return { status: 201, data: { sha } };
		}

		if (method === "POST" && sub === "/git/trees") {
			const baseMap = new Map();
			if (body.base_tree) {
				assert.ok(trees.has(body.base_tree), `未知的 base_tree：${body.base_tree}`);
				for (const item of flattenTree(body.base_tree)) {
					if (item.type === "blob") baseMap.set(item.path, item.sha);
				}
			}
			for (const entry of body.tree) {
				assert.equal(entry.mode, "100644");
				assert.equal(entry.type, "blob");
				const hasContent = Object.hasOwn(entry, "content");
				const hasSha = Object.hasOwn(entry, "sha");
				assert.notEqual(hasContent, hasSha, "GitHub Create a tree 的 content 与 sha 必须二选一");
				if (hasContent) {
					assert.equal(typeof entry.content, "string");
					baseMap.set(entry.path, storeBlob(entry.content));
				} else if (entry.sha === null) {
					baseMap.delete(entry.path);
				} else {
					assert.ok(blobs.has(entry.sha));
					baseMap.set(entry.path, entry.sha);
				}
			}
			const newSha = buildTreeFromMap(baseMap);
			return {
				status: 201,
				data: {
					sha: newSha,
					truncated: truncatedPostTree,
					tree: truncatedPostTree ? [] : trees.get(newSha),
				},
			};
		}

		if (method === "POST" && sub === "/git/commits") {
			const sha = sha1Hex(`commit\0${body.tree}\0${JSON.stringify(body.parents)}\0${body.message}\0${commits.size}`);
			commits.set(sha, { sha, tree: body.tree, parents: body.parents, message: body.message });
			return { status: 201, data: { sha } };
		}

		const encodedRef = branch
			.split("/")
			.map((p) => encodeURIComponent(p))
			.join("/");
		if (method === "PATCH" && sub === `/git/refs/heads/${encodedRef}`) {
			assert.equal(body.force, false, "绝不能 force 更新分支");
			const target = commits.get(body.sha);
			if (!target || !target.parents.includes(headSha)) {
				return { status: 422, data: { message: "Update is not a fast forward" } };
			}
			headSha = body.sha;
			return { status: 200, data: { ref: `refs/heads/${branch}`, object: { sha: headSha } } };
		}

		assert.fail(`未预期的模拟请求（${normalizedRepo}）：${method} ${endpoint}`);
	}

	return {
		api,
		calls,
		commits,
		trees,
		blobs,
		storeBlob,
		buildTreeFromMap,
		flattenTree,
		currentFiles,
		getHead: () => headSha,
		getWritesUsed: () => writesUsed,
		resetWriteQuota: (nextQuota = writeQuota) => {
			writesUsed = 0;
			writeQuota = nextQuota;
		},
		advanceHead: (extraPath, extraText) => {
			const map = new Map();
			for (const item of flattenTree(commits.get(headSha).tree)) {
				if (item.type === "blob") map.set(item.path, item.sha);
			}
			map.set(extraPath, storeBlob(extraText));
			const treeSha = buildTreeFromMap(map);
			const nextSha = sha1Hex(`commit\0advance\0${treeSha}\0${commits.size}`);
			commits.set(nextSha, { sha: nextSha, tree: treeSha, parents: [headSha], message: "外部提交" });
			headSha = nextSha;
			return nextSha;
		},
	};
}

test("按北京时间目录、跨午夜互链、多分支分节、去重与四级 README 索引正确渲染", () => {
	const s1 = "11111111-1111-4111-8111-111111111111";
	const s2 = "22222222-2222-4222-8222-222222222222";
	const snapshot = {
		chronicle: [
			// 2026-03-15 23:50 北京时间 = 2026-03-15T15:50:00Z
			{
				id: "desk/p1",
				key: "p1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "跨夜架构讨论",
					messages: [
						{ entry: 1, at: Date.parse("2026-03-15T15:50:00Z"), role: "user", text: "今晚讨论备份格式。" },
						{ entry: 2, at: Date.parse("2026-03-15T15:55:00Z"), role: "assistant", text: "按北京时间分日。" },
					],
				},
			},
			// 重复条目 entry 2 应去重，且跨午夜进入 2026-03-16 00:10 北京时间（UTC 2026-03-15T16:10:00Z）
			{
				id: "desk/p2",
				key: "p2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					messages: [
						{ entry: 2, at: Date.parse("2026-03-15T15:55:00Z"), role: "assistant", text: "按北京时间分日。" },
						{ entry: 3, at: Date.parse("2026-03-15T16:10:00Z"), role: "user", text: "过午夜后继续补充。" },
					],
				},
			},
			// 同一会话 2026-03-16 的第二个分支，应合并在同一份当日文件内分节展示
			{
				id: "desk/p3",
				key: "p3",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: s1,
					conversation: "branch-alt",
					messages: [{ entry: 4, at: Date.parse("2026-03-15T16:20:00Z"), role: "assistant", text: "这是分支二。" }],
				},
			},
			// 另一台设备 laptop 在 2026-03-16 09:05 的会话，且标题与另一个会话重名也不覆盖
			{
				id: "laptop/p1",
				key: "p1",
				device: "laptop",
				seq: 4,
				data: {
					kind: "page",
					session: s2,
					conversation: "c1",
					title: "晨间排查",
					messages: [{ entry: 1, at: bjt("2026-03-16T09:05:00"), role: "user", text: "查看日志。" }],
				},
			},
			// 同设备同分钟同标题不同会话，稳定短号不同，不覆盖
			{
				id: "laptop/p2",
				key: "p2",
				device: "laptop",
				seq: 5,
				data: {
					kind: "page",
					session: "33333333-3333-4333-8333-333333333333",
					conversation: "c1",
					title: "晨间排查",
					messages: [{ entry: 1, at: bjt("2026-03-16T09:05:30"), role: "user", text: "第二个同名会话。" }],
				},
			},
		],
		courier: [],
	};

	const files = renderBackup(snapshot);
	assertAllRelativeLinksValid(files);

	// 纯函数确定性验证
	assert.deepEqual([...renderBackup(snapshot).entries()], [...files.entries()]);

	// 根、年、月、日四级 README 都存在且包含明确的可读原文非重放声明
	for (const idx of ["README.md", "2026/README.md", "2026/03/README.md", "2026/03/15/README.md", "2026/03/16/README.md"]) {
		assert.ok(files.has(idx), `缺少索引：${idx}`);
		const text = files.get(idx);
		assert.ok(isManagedBackupFile(text));
		assert.match(text, /可读原文/);
		assert.match(text, /不作为可执行或可重放指令/);
	}

	const paths = [...files.keys()];
	const day15File = paths.find((p) => p.startsWith("2026/03/15/desk/2350-跨夜架构讨论-") && p.endsWith(".md"));
	const day16DeskFile = paths.find((p) => p.startsWith("2026/03/16/desk/0010-跨夜架构讨论-") && p.endsWith(".md"));
	const laptopDay16Files = paths.filter((p) => p.startsWith("2026/03/16/laptop/0905-晨间排查-") && p.endsWith(".md"));
	assert.ok(day15File);
	assert.ok(day16DeskFile);
	assert.equal(laptopDay16Files.length, 2, "同设备同分钟同标题不同会话不应互相覆盖");

	// 检查跨午夜互链与多分支分节
	const day15Content = files.get(day15File);
	const day16DeskContent = files.get(day16DeskFile);
	assert.match(day15Content, /后一日：\[2026-03-16\]/);
	assert.equal((day15Content.match(/按北京时间分日。/g) ?? []).length, 1, "重复条目应去重");
	assert.match(day16DeskContent, /前一日：\[2026-03-15\]/);
	assert.match(day16DeskContent, /## 分支 1：`main`/);
	assert.match(day16DeskContent, /## 分支 2：`branch-alt`/);

	// 检查日目录单页按时间列所有设备对应的可点击会话、时段与消息数
	const day16Readme = files.get("2026/03/16/README.md");
	const deskPos = day16Readme.indexOf("00:10 - 00:20");
	const laptopPos = day16Readme.indexOf("09:05");
	assert.ok(deskPos > 0 && laptopPos > deskPos, "日索引应按时间顺序列出各设备会话");
	assert.match(day16Readme, /\| 00:10 - 00:20 \| `desk` \| \[跨夜架构讨论\]\(.+\) \| 2 \|/);
});

test("禁录、凭据过滤、空设备不建目录与已撤销设备历史保留", () => {
	const forgottenSession = "aaaa1111-1111-4111-8111-111111111111";
	const keptSession = "bbbb2222-2222-4222-8222-222222222222";
	const snapshot = {
		chronicle: [
			// 禁录前后页都不应复活
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: forgottenSession,
					conversation: "c1",
					title: "机密草稿",
					messages: [{ entry: 1, at: bjt("2026-04-01T10:00:00"), role: "user", text: "不该出现的禁录内容" }],
				},
			},
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: { kind: "forget", session: forgottenSession },
			},
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: forgottenSession,
					conversation: "c1",
					messages: [{ entry: 2, at: bjt("2026-04-01T10:05:00"), role: "user", text: "企图复活的内容" }],
				},
			},
			// 另一台设备同 session UUID 不受 desk 的禁录影响（禁录按 device+session）
			{
				id: "old-revoked/1",
				key: "1",
				device: "old-revoked",
				seq: 4,
				data: {
					kind: "page",
					session: forgottenSession,
					conversation: "c1",
					title: "历史保留会话",
					messages: [
						{ entry: 1, at: bjt("2026-04-01T11:00:00"), role: "user", text: "已撤销设备的正常历史应保留。" },
						{ entry: 2, at: bjt("2026-04-01T11:01:00"), role: "user", text: "密码是什么？password: null，token: string;" },
					],
				},
			},
			// 仅包含凭据的设备 ghost 不应建目录
			{
				id: "ghost/1",
				key: "1",
				device: "ghost",
				seq: 5,
				data: {
					kind: "page",
					session: keptSession,
					conversation: "c1",
					title: "token=ghp_1234567890abcdef123456",
					messages: [
						{ entry: 1, at: bjt("2026-04-01T12:00:00"), role: "user", text: "DB_PASSWORD=supersecret" },
						{ entry: 2, at: bjt("2026-04-01T12:01:00"), role: "user", text: "-----BEGIN PRIVATE KEY-----\nabc" },
						{ entry: 3, at: bjt("2026-04-01T12:02:00"), role: "user", text: "Authorization: Bearer abcdef12345678" },
						{ entry: 4, at: bjt("2026-04-01T12:03:00"), role: "user", text: "https://alice:mypass@example.com/repo" },
						{ entry: 5, at: bjt("2026-04-01T12:04:00"), role: "user", text: "密码是123456" },
					],
				},
			},
			// 仅标题含凭据的会话：标题脱敏为未命名会话，正常消息保留
			{
				id: "clean/1",
				key: "1",
				device: "clean",
				seq: 6,
				data: {
					kind: "page",
					session: keptSession,
					conversation: "c1",
					title: "我的密钥是abcdef123456",
					messages: [{ entry: 1, at: bjt("2026-04-01T13:00:00"), role: "user", text: "这条正文不含凭据。" }],
				},
			},
		],
		courier: [
			{
				id: "ghost/m1",
				key: "m1",
				device: "ghost",
				seq: 7,
				data: { kind: "message", at: bjt("2026-04-01T13:10:00"), to: "desk", text: "GITHUB_TOKEN=ghp_1234567890abcdef123456" },
			},
		],
	};

	const files = renderBackup(snapshot);
	assertAllRelativeLinksValid(files);

	const joinedAll = [...files.entries()].map(([k, v]) => `${k}\n${v}`).join("\n");
	assert.doesNotMatch(joinedAll, /不该出现的禁录内容|企图复活的内容|supersecret|BEGIN PRIVATE KEY|abcdef123456|mypass|123456/);
	assert.ok(![...files.keys()].some((p) => p.includes("/desk/") || p.includes("/ghost/") || p.includes("/letters/")));
	assert.ok([...files.keys()].some((p) => p.startsWith("2026/04/01/old-revoked/")));
	assert.ok([...files.keys()].some((p) => p.startsWith("2026/04/01/clean/1300-未命名会话-")));
	assert.match(joinedAll, /密码是什么？password: null，token: string;/);

	// 空快照不建任何年/月/日或设备目录
	const emptyFiles = renderBackup({ chronicle: [], courier: [] });
	assert.deepEqual([...emptyFiles.keys()], ["README.md"]);
	assert.equal(sensitive("Authorization: Basic dXNlcjpwYXNz"), true);
});

test("安全呈现用户原文：防远程图片、HTML、恶意链接、围栏逃逸、BiDi 与路径越界", () => {
	const evilTitle = "../../etc/passwd | ![track](https://evil.example/a.png) <img src=x onerror=alert(1)>";
	const evilBody = [
		"![remote](https://evil.example/pixel.png)",
		'<img src="https://evil.example/img.gif" />',
		"[点我](javascript:alert(1))",
		"```",
		"<script>alert(1)</script>",
		"````",
		"四反引号尝试逃逸 \u202E反转字符",
	].join("\n");

	const files = renderBackup({
		chronicle: [
			{
				id: "bad/1",
				key: "1",
				device: "../letters",
				seq: 1,
				data: {
					kind: "page",
					session: "55555555-5555-4555-8555-555555555555",
					conversation: "c1",
					title: evilTitle,
					messages: [{ entry: 1, at: bjt("2026-05-02T08:00:00"), role: "user", text: evilBody }],
				},
			},
			// 设备名恰好叫 letters 或 con，不能与 letters/ 或 Windows 保留名冲突
			{
				id: "l/1",
				key: "1",
				device: "letters",
				seq: 2,
				data: {
					kind: "page",
					session: "66666666-6666-4666-8666-666666666666",
					conversation: "c1",
					title: "con",
					messages: [{ entry: 1, at: bjt("2026-05-02T08:05:00"), role: "assistant", text: "普通回复" }],
				},
			},
		],
		courier: [],
	});

	for (const filePath of files.keys()) {
		assert.doesNotThrow(() => assertSafeRepoPath(filePath));
		assert.ok(!filePath.includes(".."));
		assert.ok(!filePath.startsWith("2026/05/02/letters/"));
	}
	assertAllRelativeLinksValid(files);

	const evilFilePath = [...files.keys()].find((p) => p.includes("/0800-"));
	assert.ok(evilFilePath);
	const content = files.get(evilFilePath);
	// 正文含 4 个连续反引号，必须自动升级为 5 个反引号围栏包裹
	assert.match(content, /`````text\n/);
	assert.ok(!content.includes("\u202E"), "BiDi 欺骗控制符应被移除");

	// 日索引标题中的危险字符已转义，不会生成真实远程图片或 HTML 标签
	const dayReadme = files.get("2026/05/02/README.md");
	assert.doesNotMatch(dayReadme, /!\[track\]\(/);
	assert.doesNotMatch(dayReadme, /<img\b/i);
});

test("信件按任务与固定信箱分日存放于 letters/，标明方向、回执、交接核对清单并跨日可追溯", () => {
	const topic = "alpha/99999999-9999-4999-8999-999999999999";
	const checklist = {
		authorization: "已在主会话获批",
		progress: "完成前两阶段",
		revision: "154ff8c",
		changes: "无未提交改动",
		files: "services/homes/backup.mjs",
	};

	const files = renderBackup({
		chronicle: [],
		courier: [
			// 跨日任务交接：2026-06-10 23:55 发信
			{
				id: "alpha/h1",
				key: "h1",
				device: "alpha",
				seq: 1,
				data: {
					kind: "handoff",
					topic,
					title: "夜间发布交接",
					at: bjt("2026-06-10T23:55:00"),
					to: "beta",
					text: "请接手完成验证。",
					checklist,
				},
			},
			// 2026-06-11 00:02 跨日回执（正文为空）与完整交接步骤
			{
				id: "beta/s1",
				key: "s1",
				device: "beta",
				seq: 2,
				data: {
					kind: "step",
					letter: "alpha/h1",
					parent: "alpha/h1",
					action: "received",
					at: bjt("2026-06-11T00:02:00"),
					to: "alpha",
					text: "",
				},
			},
			{
				id: "beta/s2",
				key: "s2",
				device: "beta",
				seq: 3,
				data: {
					kind: "step",
					letter: "alpha/h1",
					parent: "alpha/h1",
					action: "ready",
					at: bjt("2026-06-11T00:05:00"),
					to: "alpha",
					text: "环境已核对，准备接手。",
					checklist,
				},
			},
			{
				id: "alpha/s3",
				key: "s3",
				device: "alpha",
				seq: 4,
				data: {
					kind: "step",
					letter: "alpha/h1",
					parent: "beta/s2",
					action: "release",
					at: bjt("2026-06-11T00:06:00"),
					to: "beta",
					text: "已停手并放行。",
					checklist,
				},
			},
			{
				id: "beta/s4",
				key: "s4",
				device: "beta",
				seq: 5,
				data: {
					kind: "step",
					letter: "alpha/h1",
					parent: "alpha/s3",
					action: "take",
					at: bjt("2026-06-11T00:07:00"),
					to: "alpha",
					text: "已接手继续执行。",
					checklist,
				},
			},
			// 第三方伪造步骤应被忽略
			{
				id: "mallory/s5",
				key: "s5",
				device: "mallory",
				seq: 6,
				data: {
					kind: "step",
					letter: "alpha/h1",
					parent: "alpha/h1",
					action: "cancel",
					at: bjt("2026-06-11T00:08:00"),
					to: "beta",
					text: "第三方非法取消",
				},
			},
			// 固定信箱普通信及当日回复
			{
				id: "alpha/m1",
				key: "m1",
				device: "alpha",
				seq: 7,
				data: {
					kind: "message",
					at: bjt("2026-06-10T18:00:00"),
					to: "beta",
					text: "普通同步问候。",
				},
			},
			{
				id: "beta/r1",
				key: "r1",
				device: "beta",
				seq: 8,
				data: {
					kind: "step",
					letter: "alpha/m1",
					parent: "alpha/m1",
					action: "reply",
					at: bjt("2026-06-10T18:05:00"),
					to: "alpha",
					text: "已收到普通信件。",
				},
			},
		],
	});

	assertAllRelativeLinksValid(files);

	const taskDay1 = [...files.keys()].find((p) => p.startsWith("2026/06/10/letters/2355-夜间发布交接-"));
	const taskDay2 = [...files.keys()].find((p) => p.startsWith("2026/06/11/letters/0002-夜间发布交接-"));
	const inboxDay1 = "2026/06/10/letters/inbox.md";
	assert.ok(taskDay1);
	assert.ok(taskDay2);
	assert.ok(files.has(inboxDay1));

	const d1Text = files.get(taskDay1);
	const d2Text = files.get(taskDay2);
	assert.match(d1Text, /`alpha` → `beta`/);
	assert.match(d1Text, /请接手完成验证。/);
	assert.match(d1Text, /授权：已在主会话获批/);
	assert.match(d1Text, /跨日进展/);
	assert.match(d1Text, /后一日：\[2026-06-11\]/);

	assert.match(d2Text, /前一日：\[2026-06-10\]/);
	assert.match(d2Text, /回执（已收到）/);
	assert.match(d2Text, /交接就绪/);
	assert.match(d2Text, /交接放行/);
	assert.match(d2Text, /交接接手/);
	assert.match(d2Text, /原信追溯/);
	assert.doesNotMatch(d2Text, /第三方非法取消/);

	const day10Readme = files.get("2026/06/10/README.md");
	const day11Readme = files.get("2026/06/11/README.md");
	assert.match(day10Readme, /当日通信/);
	assert.match(day10Readme, /夜间发布交接/);
	assert.match(day10Readme, /固定信箱/);
	assert.match(day11Readme, /跨日交接接手/);
});

test("GitHub 推送拒绝非法仓库名、非私库、组织仓库、fork、改名与空仓库", async () => {
	const files = renderBackup({ chronicle: [], courier: [] });
	for (const badRepo of ["onlyname", "me/..", "me/a/b", "me/a;rm", "https://github.com/me/repo"]) {
		await assert.rejects(pushBackup({ repo: badRepo, files, api: async () => assert.fail("不应发起请求") }), /owner\/repo/);
	}

	const rejectCases = [
		[{ private: false, visibility: "public" }, /不是私有仓库/],
		[{ private: true, visibility: "internal" }, /不是私有仓库/],
		[{ fork: true }, /不能是 fork/],
		[{ owner: { type: "Organization" } }, /单人账号/],
		[{ full_name: "alice/renamed" }, /改名或迁移/],
		[{ archived: true }, /已归档或停用/],
		[{ default_branch: "" }, /没有默认分支/],
	];
	for (const [repoInfo, expected] of rejectCases) {
		const fake = createFakeGitHub({ repoInfo });
		await assert.rejects(pushBackup({ repo: "alice/homes-backup", files, api: fake.api }), expected);
		assert.equal(fake.calls.length, 1);
	}

	const emptyRepo = createFakeGitHub({ initialFiles: null });
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files, api: emptyRepo.api }), /仓库为空/);
});

test("GitHub 推送显式处理根 README 冲突与非托管文件冲突，零写入中止", async () => {
	const files = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: "77777777-7777-4777-8777-777777777777",
					conversation: "c1",
					title: "测试",
					messages: [{ entry: 1, at: bjt("2026-07-01T10:00:00"), role: "user", text: "你好" }],
				},
			},
		],
		courier: [],
	});

	// 场景 1：仓库已有非本程序生成的根 README.md
	const withUserReadme = createFakeGitHub({
		initialFiles: { "README.md": "# 用户自己的仓库说明\n" },
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files, api: withUserReadme.api }), (err) => {
		assert.ok(err instanceof BackupConflictError);
		assert.equal(err.rootReadmeConflict, true);
		assert.equal(err.code, "ROOT_README_CONFLICT");
		assert.match(err.message, /根 README\.md/);
		return true;
	});
	assert.equal(withUserReadme.calls.filter((c) => c.method !== "GET").length, 0, "冲突时不应上传任何对象或提交");
	assert.equal(withUserReadme.currentFiles().get("README.md"), "# 用户自己的仓库说明\n");

	// 场景 2：大小写变体 readme.md 冲突
	const withLowerReadme = createFakeGitHub({
		initialFiles: { "readme.md": "lowercase readme" },
	});
	await assert.rejects(
		pushBackup({ repo: "alice/homes-backup", files, api: withLowerReadme.api }),
		(err) => err instanceof BackupConflictError && err.rootReadmeConflict === true,
	);

	// 场景 3：根 README 是托管的，但子目录 2026/README.md 属于用户
	const withSubConflict = createFakeGitHub({
		initialFiles: {
			"README.md": `${MANAGED_MARKER}\n# 旧托管根索引\n`,
			"2026/README.md": "# 用户手写的年报\n",
		},
	});
	await assert.rejects(
		pushBackup({ repo: "alice/homes-backup", files, api: withSubConflict.api }),
		(err) => err instanceof BackupConflictError && err.rootReadmeConflict === false && err.conflicts.includes("2026/README.md"),
	);
	assert.equal(withSubConflict.calls.filter((c) => c.method !== "GET").length, 0);

	// 场景 4：远端存在同名文件挡住目录路径（2026 是文件而非目录）
	const withPrefixConflict = createFakeGitHub({
		initialFiles: { 2026: "not a directory" },
	});
	await assert.rejects(
		pushBackup({ repo: "alice/homes-backup", files, api: withPrefixConflict.api }),
		(err) => err instanceof BackupConflictError && err.conflicts.includes("2026"),
	);
});

test("单次原子增量提交、保留仓库原有文件、二次无变化不提交、截断树安全遍历与失败可重试", async () => {
	const fake = createFakeGitHub({
		initialFiles: {
			".gitkeep": "",
			"notes/personal.md": "用户自留笔记，绝不能被清理。\n",
		},
		truncatedRecursive: true,
	});

	const snapshot1 = {
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: "88888888-8888-4888-8888-888888888888",
					conversation: "c1",
					title: "首次备份",
					messages: [{ entry: 1, at: bjt("2026-08-01T09:00:00"), role: "user", text: "第一条消息" }],
				},
			},
		],
		courier: [],
	};
	const files1 = renderBackup(snapshot1);

	// 首次推送：单次 commit，保留 .gitkeep 与 notes/personal.md
	const r1 = await pushBackup({ repo: "alice/homes-backup", files: files1, api: fake.api });
	assert.equal(r1.committed, true);
	assert.equal(r1.uploaded, files1.size);
	assert.equal(fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length, 1);
	assert.equal(fake.currentFiles().get("notes/personal.md"), "用户自留笔记，绝不能被清理。\n");
	assert.equal(fake.currentFiles().get("README.md"), files1.get("README.md"));

	// 二次无变化：零写入、零提交
	const beforeNoopCalls = fake.calls.length;
	const r2 = await pushBackup({ repo: "alice/homes-backup", files: files1, api: fake.api });
	assert.equal(r2.committed, false);
	assert.equal(r2.uploaded, 0);
	assert.equal(r2.unchanged, files1.size);
	assert.equal(fake.calls.slice(beforeNoopCalls).filter((c) => c.method !== "GET").length, 0);

	// 增量更新：新增第二天会话，第一天会话文件未变化不重复上传，第一天日索引因新增“后一日”链接而更新
	const snapshot2 = {
		chronicle: [
			...snapshot1.chronicle,
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: "99999999-9999-4999-8999-999999999999",
					conversation: "c1",
					title: "次日备份",
					messages: [{ entry: 1, at: bjt("2026-08-02T10:00:00"), role: "user", text: "第二天消息" }],
				},
			},
		],
		courier: [],
	};
	const files2 = renderBackup(snapshot2);
	const beforeIncCalls = fake.calls.length;
	const r3 = await pushBackup({ repo: "alice/homes-backup", files: files2, api: fake.api });
	assert.equal(r3.committed, true);
	assert.equal(r3.unchanged, 1, "8 月 1 日的会话文件未变化，不应重复上传");
	assert.equal(r3.uploaded, files2.size - 1);
	assert.equal(
		fake.calls.slice(beforeIncCalls).filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/blobs")).length,
		0,
		"常规大小文件应通过 git/trees 内联 content 上传，不逐个调用 git/blobs",
	);
	const inlineUploadedCount = fake.calls
		.slice(beforeIncCalls)
		.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/trees"))
		.reduce((sum, c) => sum + c.body.tree.filter((entry) => Object.hasOwn(entry, "content")).length, 0);
	assert.equal(inlineUploadedCount, r3.uploaded);
	assert.equal(fake.currentFiles().get("notes/personal.md"), "用户自留笔记，绝不能被清理。\n");

	// 再新增第三天会话时，8 月 1 日的会话文件和日索引都不再变化（已有后一日 08-02），两者均跳过上传
	const snapshot2b = {
		chronicle: [
			...snapshot2.chronicle,
			{
				id: "desk/2b",
				key: "2b",
				device: "desk",
				seq: 25,
				data: {
					kind: "page",
					session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					conversation: "c1",
					title: "第三天备份",
					messages: [{ entry: 1, at: bjt("2026-08-03T10:00:00"), role: "user", text: "第三天消息" }],
				},
			},
		],
		courier: [],
	};
	const files2b = renderBackup(snapshot2b);
	const r3b = await pushBackup({ repo: "alice/homes-backup", files: files2b, api: fake.api });
	assert.equal(r3b.committed, true);
	assert.equal(r3b.unchanged, 3, "8 月 1 日会话与日索引及 8 月 2 日会话均不应重复上传");

	// 失败可重试：先模拟 PATCH ref 遇到并发冲突 422，随后重试成功
	const snapshot3 = {
		chronicle: [
			...snapshot2b.chronicle,
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 30,
				data: {
					kind: "page",
					session: "99999999-9999-4999-8999-999999999999",
					conversation: "c1",
					title: "次日备份",
					messages: [{ entry: 2, at: bjt("2026-08-02T10:05:00"), role: "assistant", text: "新增一条回复" }],
				},
			},
		],
		courier: [],
	};
	const files3 = renderBackup(snapshot3);
	let failOnce = true;
	const wrappedApi = async (method, endpoint, body, signal) => {
		if (failOnce && method === "PATCH" && endpoint.includes("/git/refs/heads/")) {
			failOnce = false;
			fake.advanceHead("notes/other.md", "并发外部提交\n");
			return { status: 422, data: { message: "Update is not a fast forward" } };
		}
		return fake.api(method, endpoint, body, signal);
	};
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: files3, api: wrappedApi }), /422/);
	const retryResult = await pushBackup({ repo: "alice/homes-backup", files: files3, api: wrappedApi });
	assert.equal(retryResult.committed, true);
	assert.equal(fake.currentFiles().get("notes/other.md"), "并发外部提交\n");
});

test("createGhApi 参数数组直传、经 stdin 传 JSON、不经 shell 且不泄露 stderr 凭据", async () => {
	// 验证 HTTP/2 与多重状态头解析
	const parsed = parseIncludedResponse(
		'HTTP/1.1 100 Continue\r\n\r\nHTTP/2 201 Created\r\nContent-Type: application/json\r\n\r\n{"sha":"abc"}',
	);
	assert.deepEqual(parsed, { status: 201, data: { sha: "abc" } });

	const dir = await makeTempDir();
	const fakeGhScript = join(dir, "fake-gh.mjs");
	await writeFile(
		fakeGhScript,
		`import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
if (args.at(-1) === "/leak-test") {
	process.stderr.write("fatal: token ghp_should_never_appear_in_error\\n");
	process.exit(1);
}
const payload = {
	args,
	body: stdin ? JSON.parse(stdin) : null,
	hasGhDebug: "GH_DEBUG" in process.env,
	promptDisabled: process.env.GH_PROMPT_DISABLED,
};
process.stdout.write("HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" + JSON.stringify(payload));
`,
		"utf8",
	);

	// 通过 spawnImpl 包装 node 运行假 gh 脚本，验证 createGhApi 的真实子进程参数与 stdin 行为。
	let capturedOptions;
	const { spawn } = await import("node:child_process");
	const ghApi = createGhApi({
		executable: "fake-gh",
		spawnImpl: (_cmd, args, options) => {
			capturedOptions = options;
			return spawn(process.execPath, [fakeGhScript, ...args], options);
		},
	});

	const prevDebug = process.env.GH_DEBUG;
	process.env.GH_DEBUG = "api";
	try {
		const reply = await ghApi("POST", "/repos/alice/homes-backup/git/blobs", { content: "aGVsbG8=", encoding: "base64" });
		assert.equal(capturedOptions.shell, false);
		assert.equal(reply.status, 200);
		assert.equal(reply.data.hasGhDebug, false);
		assert.equal(reply.data.promptDisabled, "1");
		assert.ok(reply.data.args.includes("--input"));
		assert.ok(reply.data.args.includes("-"));
		assert.deepEqual(reply.data.body, { content: "aGVsbG8=", encoding: "base64" });

		await assert.rejects(ghApi("GET", "/leak-test"), (err) => {
			assert.ok(err instanceof BackupError);
			assert.doesNotMatch(err.message, /ghp_should_never_appear_in_error/);
			return true;
		});
	} finally {
		if (prevDebug === undefined) delete process.env.GH_DEBUG;
		else process.env.GH_DEBUG = prevDebug;
	}
});

test("CLI main 与 runBackup 运行时动态加载服务端 readSnapshot，参数校验与输出正常", async () => {
	const dir = await makeTempDir();
	const mockServerPath = join(dir, "mock-server.mjs");
	await writeFile(
		mockServerPath,
		`export function readSnapshot(targetDir) {
	return {
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: "12345678-1234-4123-8123-123456789abc",
					conversation: "c1",
					title: "动态快照验证",
					messages: [{ entry: 1, at: Date.parse("2026-09-01T01:00:00Z"), role: "user", text: "来自 " + targetDir.split(/[\\\\/]/).at(-1) }],
				},
			},
		],
		courier: [],
	};
}
`,
		"utf8",
	);

	const fake = createFakeGitHub({ repo: "alice/homes-backup", initialFiles: { ".gitkeep": "" } });
	const out = [];
	const err = [];

	// 缺参报错
	assert.equal(await main([], { stdout: (l) => out.push(l), stderr: (l) => err.push(l) }), 1);
	assert.match(err[0], /用法：node services\/homes\/backup\.mjs/);

	// 正常执行（通过 serverModule 动态导入模拟 server.mjs）
	const code1 = await main([dir, "alice/homes-backup"], {
		serverModule: pathToFileURL(mockServerPath).href,
		api: fake.api,
		stdout: (l) => out.push(l),
		stderr: (l) => err.push(l),
	});
	assert.equal(code1, 0);
	assert.match(out.at(-1), /备份完成/);

	// 再次执行无变化
	const code2 = await main([dir, "alice/homes-backup"], {
		serverModule: pathToFileURL(mockServerPath).href,
		api: fake.api,
		stdout: (l) => out.push(l),
		stderr: (l) => err.push(l),
	});
	assert.equal(code2, 0);
	assert.match(out.at(-1), /备份无变化/);

	// 不存在的目录报错
	await assert.rejects(
		runBackup({ dir: join(dir, "missing"), repo: "alice/homes-backup", api: fake.api }),
		/找不到指定的 Homes 数据目录/,
	);

	// 真实子进程运行 CLI（缺参和不存在目录），验证不会泄漏堆栈且退出码为 1
	const { execFileSync } = await import("node:child_process");
	assert.throws(
		() => execFileSync(process.execPath, [resolve("services/homes/backup.mjs")], { encoding: "utf8", stdio: "pipe" }),
		(error) => {
			assert.equal(error.status, 1);
			assert.match(String(error.stderr), /用法：node services\/homes\/backup\.mjs/);
			return true;
		},
	);
});

test("边界场景：超长标题、同任务同日多信合并、斜杠分支名与取消信号", async () => {
	const longTitle = "超长标题测试".repeat(200); // 1200 字符
	const topic = "desk/12345678-1234-4123-8123-1234567890ab";
	const files = renderBackup({
		chronicle: [
			{
				id: "desk/long1",
				key: "long1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
					conversation: "main",
					title: longTitle,
					messages: [{ entry: 1, at: bjt("2026-10-01T08:30:00"), role: "user", text: "验证超长标题截断。" }],
				},
			},
		],
		courier: [
			{
				id: "desk/t1",
				key: "t1",
				device: "desk",
				seq: 2,
				data: { kind: "help", topic, title: "联合排障", at: bjt("2026-10-01T23:40:00"), to: "laptop", text: "第一封求助。" },
			},
			{
				id: "laptop/t2",
				key: "t2",
				device: "laptop",
				seq: 3,
				data: { kind: "message", topic, title: "联合排障", at: bjt("2026-10-01T23:45:00"), to: "desk", text: "同日第二封补充。" },
			},
			{
				id: "laptop/st1",
				key: "st1",
				device: "laptop",
				seq: 4,
				data: {
					kind: "step",
					letter: "desk/t1",
					parent: "desk/t1",
					action: "reply",
					at: bjt("2026-10-02T00:15:00"),
					to: "desk",
					text: "次日回复第一封。",
				},
			},
			{
				id: "desk/t3",
				key: "t3",
				device: "desk",
				seq: 5,
				data: { kind: "message", topic, title: "联合排障", at: bjt("2026-10-02T00:20:00"), to: "laptop", text: "次日继续发新信。" },
			},
			// 发件人是原信一方但收件人是第三方，应忽略
			{
				id: "laptop/badto",
				key: "badto",
				device: "laptop",
				seq: 6,
				data: {
					kind: "step",
					letter: "desk/t1",
					parent: "desk/t1",
					action: "decline",
					at: bjt("2026-10-02T00:25:00"),
					to: "outsider",
					text: "错误收件人步骤",
				},
			},
		],
	});

	assertAllRelativeLinksValid(files);
	for (const filePath of files.keys()) {
		assert.ok(filePath.length <= 240, `路径过长：${filePath}`);
	}
	const day1Letters = [...files.keys()].filter((p) => p.startsWith("2026/10/01/letters/"));
	const day2Letters = [...files.keys()].filter((p) => p.startsWith("2026/10/02/letters/"));
	assert.equal(day1Letters.length, 1, "同任务同日多封信应合并为单文件");
	assert.equal(day2Letters.length, 1, "同任务次日新信与跨日步骤应合并为单文件");
	assert.match(files.get(day1Letters[0]), /第一封求助。/);
	assert.match(files.get(day1Letters[0]), /同日第二封补充。/);
	assert.match(files.get(day2Letters[0]), /次日回复第一封。/);
	assert.match(files.get(day2Letters[0]), /次日继续发新信。/);
	assert.doesNotMatch(files.get(day2Letters[0]), /错误收件人步骤/);

	// 带斜杠的默认分支名（backup/main）正常推送
	const slashFake = createFakeGitHub({ branch: "backup/main" });
	const res = await pushBackup({ repo: "alice/homes-backup", files, api: slashFake.api });
	assert.equal(res.committed, true);
	assert.equal(res.branch, "backup/main");

	// 已取消的 AbortSignal 立即拒绝
	const ghApi = createGhApi({ executable: "nonexistent-gh" });
	await assert.rejects(ghApi("GET", "/repos/alice/homes-backup", undefined, AbortSignal.abort()), /已取消/);
});

test("会话重命名取最后可用非敏感标题并清理旧托管文件，禁录清除且保留用户自建文件", async () => {
	const s1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
	const fake = createFakeGitHub({
		initialFiles: {
			".gitkeep": "",
			"notes/personal.md": "仓库原有笔记\n",
			"2026/user-note.md": "用户放在年份目录下的非托管笔记\n",
		},
	});

	// 第一轮：临时标题（大小写测试用 "api草稿"）
	const snap1 = {
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "api草稿",
					messages: [{ entry: 1, at: bjt("2026-11-10T23:50:00"), role: "user", text: "第一天消息。" }],
				},
			},
		],
		courier: [],
	};
	const files1 = renderBackup(snap1);
	const oldDay1Path = [...files1.keys()].find((p) => p.startsWith("2026/11/10/desk/2350-api草稿-"));
	assert.ok(oldDay1Path);
	const r1 = await pushBackup({ repo: "alice/homes-backup", files: files1, api: fake.api });
	assert.equal(r1.committed, true);
	assert.equal(r1.deleted, 0);
	assert.ok(fake.currentFiles().has(oldDay1Path));

	// 第二轮：大小写变体重命名（"API草稿"）不应触发非托管冲突，应替换旧文件
	const snap1b = {
		chronicle: [
			...snap1.chronicle,
			{
				id: "desk/1b",
				key: "1b",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "API草稿",
					messages: [{ entry: 2, at: bjt("2026-11-10T23:52:00"), role: "assistant", text: "补充回复。" }],
				},
			},
		],
		courier: [],
	};
	const files1b = renderBackup(snap1b);
	const upperPath = [...files1b.keys()].find((p) => p.startsWith("2026/11/10/desk/2350-API草稿-"));
	assert.ok(upperPath);
	const r1b = await pushBackup({ repo: "alice/homes-backup", files: files1b, api: fake.api });
	assert.equal(r1b.committed, true);
	assert.equal(r1b.deleted, 1);
	assert.ok(r1b.treeBatches >= 2, "大小写重命名应先单独提交删除批次再链式提交上传批次");
	assert.ok(!fake.currentFiles().has(oldDay1Path), "旧小写托管文件应被清理");
	assert.ok(fake.currentFiles().has(upperPath));

	// 第三轮：跨午夜后改为正式名，紧接着出现带凭据的异常标题——应保留最后可用的非敏感正式名，跨天互链一致，无旧文件残留
	const snap2 = {
		chronicle: [
			...snap1b.chronicle,
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "正式备份方案",
					messages: [{ entry: 3, at: bjt("2026-11-11T00:05:00"), role: "user", text: "跨午夜继续讨论。" }],
				},
			},
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 4,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "api_key=sk-1234567890abcdef",
					messages: [{ entry: 4, at: bjt("2026-11-11T00:06:00"), role: "assistant", text: "正常正文保留。" }],
				},
			},
		],
		courier: [],
	};
	const files2 = renderBackup(snap2);
	assertAllRelativeLinksValid(files2);
	const renamedDay1 = [...files2.keys()].find((p) => p.startsWith("2026/11/10/desk/2350-正式备份方案-"));
	const renamedDay2 = [...files2.keys()].find((p) => p.startsWith("2026/11/11/desk/0005-正式备份方案-"));
	assert.ok(renamedDay1);
	assert.ok(renamedDay2);
	assert.match(files2.get(renamedDay1), /后一日：\[2026-11-11\]/);
	assert.match(files2.get(renamedDay2), /前一日：\[2026-11-10\]/);

	const r2 = await pushBackup({ repo: "alice/homes-backup", files: files2, api: fake.api });
	assert.equal(r2.committed, true);
	assert.equal(r2.deleted, 1);
	assert.ok(!fake.currentFiles().has(upperPath), "重命名前的旧文件不应残留");
	assert.ok(fake.currentFiles().has(renamedDay1));
	assert.ok(fake.currentFiles().has(renamedDay2));

	// 第四轮：禁录该会话（模拟真实 readSnapshot：过滤禁录页，仅保留 forget 标记）——原托管文件与空索引全部清除，用户文件毫发无损
	const snap3 = {
		chronicle: [{ id: "desk/forget", key: "forget", device: "desk", seq: 5, data: { kind: "forget", session: s1 } }],
		courier: [],
	};
	const files3 = renderBackup(snap3);
	assert.deepEqual([...files3.keys()], ["README.md"]);
	const parsedForgetState = parseBackupState(files3.get("README.md"));
	assert.equal(parsedForgetState.kind, "valid");
	assert.equal(parsedForgetState.state.maxSeq, 5, "根 README 状态标记必须计入 forget 序号");
	assert.ok(!files3.get("README.md").includes(s1), "根 README 状态标记不得暴露明文会话 UUID");
	const r3 = await pushBackup({ repo: "alice/homes-backup", files: files3, api: fake.api });
	assert.equal(r3.committed, true);
	assert.ok(r3.deleted >= 6, "应清除两天的会话文件以及 2026 年/月/日已失效的托管索引");

	const afterForget = fake.currentFiles();
	assert.ok(!afterForget.has(renamedDay1));
	assert.ok(!afterForget.has(renamedDay2));
	assert.ok(!afterForget.has("2026/11/10/README.md"));
	assert.ok(!afterForget.has("2026/11/11/README.md"));
	assert.ok(!afterForget.has("2026/11/README.md"));
	assert.ok(!afterForget.has("2026/README.md"));
	assert.equal(afterForget.get("notes/personal.md"), "仓库原有笔记\n");
	assert.equal(afterForget.get("2026/user-note.md"), "用户放在年份目录下的非托管笔记\n");
	assert.match(afterForget.get("README.md"), /暂无可备份的对话或通信记录/);

	// 禁录后再次备份无变化，不产生空提交
	const r4 = await pushBackup({ repo: "alice/homes-backup", files: files3, api: fake.api });
	assert.equal(r4.committed, false);
	assert.equal(r4.deleted, 0);
});

test("安全栏回归：阻止空库、旧库、同序号异源、高序号异源、回滚分叉与并发旧快照覆盖删除", async () => {
	const s1 = "1111aaaa-1111-4111-8111-111111111111";
	const s2 = "2222bbbb-2222-4222-8222-222222222222";
	const alienSession = "9999ffff-9999-4999-8999-999999999999";

	const basePages = [
		{
			id: "desk/1",
			key: "1",
			device: "desk",
			seq: 1,
			data: {
				kind: "page",
				session: s1,
				conversation: "main",
				title: "起点会话",
				messages: [{ entry: 1, at: bjt("2026-12-01T10:00:00"), role: "user", text: "第一条记录" }],
			},
		},
		{
			id: "desk/5",
			key: "5",
			device: "desk",
			seq: 5,
			data: {
				kind: "page",
				session: s2,
				conversation: "main",
				title: "进展会话",
				messages: [{ entry: 1, at: bjt("2026-12-02T10:00:00"), role: "user", text: "第五条记录" }],
			},
		},
	];

	const fake = createFakeGitHub({ initialFiles: { ".gitkeep": "" } });
	const filesAt5 = renderBackup({ chronicle: basePages, courier: [] });
	const initial = await pushBackup({ repo: "alice/homes-backup", files: filesAt5, api: fake.api });
	assert.equal(initial.committed, true);
	const savedSnapshot = new Map(fake.currentFiles());
	const countWritesSince = (idx) => fake.calls.slice(idx).filter((c) => c.method !== "GET").length;

	// 1. 服务端 SQLite 损坏重建为空（maxSeq = 0）：必须拒绝，零写入，不删远端任何备份
	const mark1 = fake.calls.length;
	const emptyFiles = renderBackup({ chronicle: [], courier: [] });
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: emptyFiles, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "STALE_SNAPSHOT");
		return true;
	});
	assert.equal(countWritesSince(mark1), 0);
	assert.deepEqual(fake.currentFiles(), savedSnapshot);

	// 2. 从旧 SQLite 恢复（maxSeq = 1 < 5）：必须拒绝，不删除 12-02 的较新会话
	const mark2 = fake.calls.length;
	const oldFiles = renderBackup({ chronicle: [basePages[0]], courier: [] });
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: oldFiles, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "STALE_SNAPSHOT");
		return true;
	});
	assert.equal(countWritesSince(mark2), 0);
	assert.deepEqual(fake.currentFiles(), savedSnapshot);

	// 3. 同序号（maxSeq = 5）但数据不同：禁止静默覆盖不相关来源或被篡改快照
	const mark3 = fake.calls.length;
	const sameSeqDifferent = renderBackup({
		chronicle: [
			basePages[0],
			{
				id: "desk/5",
				key: "5",
				device: "desk",
				seq: 5,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 1, at: bjt("2026-12-02T10:00:00"), role: "user", text: "被改写的同序号内容" }],
				},
			},
		],
		courier: [],
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: sameSeqDifferent, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "DIVERGENT_SNAPSHOT");
		return true;
	});
	assert.equal(countWritesSince(mark3), 0);

	// 4. 不相关来源即使序号更高（maxSeq = 20 > 5），也因缺少远端历史锚点而被拒绝
	const mark4 = fake.calls.length;
	const unrelatedHigher = renderBackup({
		chronicle: [
			{
				id: "other/20",
				key: "20",
				device: "other",
				seq: 20,
				data: {
					kind: "page",
					session: alienSession,
					conversation: "main",
					title: "另一台无关服务端",
					messages: [{ entry: 1, at: bjt("2026-12-05T10:00:00"), role: "user", text: "不相关来源数据" }],
				},
			},
		],
		courier: [],
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: unrelatedHigher, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "SOURCE_MISMATCH");
		return true;
	});
	assert.equal(countWritesSince(mark4), 0);

	// 5. 从 seq=1 旧库恢复后继续写入超过远端 seq=5（共享起点 s1，但丢失远端前沿 s2/desk/5）：必须被识别为回滚分叉并拒绝
	const mark5 = fake.calls.length;
	const restoredThenDiverged = renderBackup({
		chronicle: [
			basePages[0],
			{
				id: "desk/8",
				key: "8",
				device: "desk",
				seq: 8,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "起点会话",
					messages: [{ entry: 2, at: bjt("2026-12-03T10:00:00"), role: "assistant", text: "旧库恢复后的分叉记录" }],
				},
			},
		],
		courier: [],
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: restoredThenDiverged, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "SOURCE_MISMATCH");
		return true;
	});
	assert.equal(countWritesSince(mark5), 0);

	// 6. 两个 cron 并发：Cron A（seq=6）与 Cron B（seq=8）同时基于 seq=5 推送；Cron B 先成功，Cron A 遇 422 重试时重验远端并拒绝，Cron C（seq=10）重试重验后成功
	const filesAt6 = renderBackup({
		chronicle: [
			...basePages,
			{
				id: "desk/6",
				key: "6",
				device: "desk",
				seq: 6,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 2, at: bjt("2026-12-02T11:00:00"), role: "assistant", text: "Cron A 捕获的记录" }],
				},
			},
		],
		courier: [],
	});
	const filesAt8 = renderBackup({
		chronicle: [
			...basePages,
			{
				id: "desk/6",
				key: "6",
				device: "desk",
				seq: 6,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 2, at: bjt("2026-12-02T11:00:00"), role: "assistant", text: "Cron A 捕获的记录" }],
				},
			},
			{
				id: "desk/8",
				key: "8",
				device: "desk",
				seq: 8,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 3, at: bjt("2026-12-02T12:00:00"), role: "user", text: "Cron B 捕获的较新记录" }],
				},
			},
		],
		courier: [],
	});

	let preemptOnce = true;
	const raceApiForCronA = async (method, endpoint, body, signal) => {
		// 模拟 Cron A 在 PATCH ref 前被 Cron B 抢先提交
		if (preemptOnce && method === "PATCH" && endpoint.includes("/git/refs/heads/")) {
			preemptOnce = false;
			const bRes = await pushBackup({ repo: "alice/homes-backup", files: filesAt8, api: fake.api });
			assert.equal(bRes.committed, true);
		}
		return fake.api(method, endpoint, body, signal);
	};
	// Cron A 首次因并发推进返回 422
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: filesAt6, api: raceApiForCronA }), /422/);
	// Cron A 用旧快照重试：重新核对远端 README（已到 seq=8），必须拒绝覆盖
	const markRetryA = fake.calls.length;
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: filesAt6, api: fake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "STALE_SNAPSHOT");
		return true;
	});
	assert.equal(countWritesSince(markRetryA), 0);

	// 较新的 Cron C（seq=10，延续 seq=8）即使也遭遇并发 422，重试重验通过并正常提交
	const filesAt10 = renderBackup({
		chronicle: [
			...basePages,
			{
				id: "desk/6",
				key: "6",
				device: "desk",
				seq: 6,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 2, at: bjt("2026-12-02T11:00:00"), role: "assistant", text: "Cron A 捕获的记录" }],
				},
			},
			{
				id: "desk/8",
				key: "8",
				device: "desk",
				seq: 8,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 3, at: bjt("2026-12-02T12:00:00"), role: "user", text: "Cron B 捕获的较新记录" }],
				},
			},
			{
				id: "desk/10",
				key: "10",
				device: "desk",
				seq: 10,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "进展会话",
					messages: [{ entry: 4, at: bjt("2026-12-02T13:00:00"), role: "assistant", text: "Cron C 最新记录" }],
				},
			},
		],
		courier: [],
	});
	const resC = await pushBackup({ repo: "alice/homes-backup", files: filesAt10, api: fake.api });
	assert.equal(resC.committed, true);
	assert.equal(parseBackupState(fake.currentFiles().get("README.md")).state.maxSeq, 10);
});

test("其他来源的托管文件与损坏远端状态标记：不误删异源备份且状态损坏时安全中止", async () => {
	const s1 = "3333cccc-3333-4333-8333-333333333333";
	const alienSession = "4444dddd-4444-4444-8444-444444444444";

	// 准备另一来源的托管文件（带 MANAGED_MARKER 与异源 meta），预置在 2025 年目录下
	const alienFiles = renderBackup({
		chronicle: [
			{
				id: "other/1",
				key: "1",
				device: "other",
				seq: 1,
				data: {
					kind: "page",
					session: alienSession,
					conversation: "main",
					title: "异源历史会话",
					messages: [{ entry: 1, at: bjt("2025-05-01T09:00:00"), role: "user", text: "另一来源的归档" }],
				},
			},
		],
		courier: [],
	});
	const alienSessionPath = [...alienFiles.keys()].find((p) => p.startsWith("2025/05/01/other/"));
	assert.ok(alienSessionPath);

	const initialFiles = { ".gitkeep": "" };
	for (const [k, v] of alienFiles.entries()) {
		if (k !== "README.md") initialFiles[k] = v;
	}
	const fake = createFakeGitHub({ initialFiles });

	// 本源先备份 s1（seq=1），再禁录 s1（seq=2）
	const ownFiles1 = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "本源会话",
					messages: [{ entry: 1, at: bjt("2026-12-10T10:00:00"), role: "user", text: "本源消息" }],
				},
			},
		],
		courier: [],
	});
	const ownSessionPath = [...ownFiles1.keys()].find((p) => p.startsWith("2026/12/10/desk/"));
	assert.ok(ownSessionPath);
	await pushBackup({ repo: "alice/homes-backup", files: ownFiles1, api: fake.api });

	const ownForgotten = renderBackup({
		chronicle: [{ id: "desk/2", key: "2", device: "desk", seq: 2, data: { kind: "forget", session: s1 } }],
		courier: [],
	});
	const res = await pushBackup({ repo: "alice/homes-backup", files: ownForgotten, api: fake.api });
	assert.equal(res.committed, true);

	const current = fake.currentFiles();
	// 本源被禁录的会话及 2026 空索引被清理
	assert.ok(!current.has(ownSessionPath));
	assert.ok(!current.has("2026/12/10/README.md"));
	assert.ok(!current.has("2026/README.md"));
	// 其他来源的托管会话与 2025 索引全部保留，绝不误删
	assert.ok(current.has(alienSessionPath), "不应误删其他来源的托管会话文件");
	assert.ok(current.has("2025/05/01/README.md"), "不应误删仍含其他来源文件的托管日索引");
	assert.ok(current.has("2025/05/README.md"));
	assert.ok(current.has("2025/README.md"));

	// 远端根 README 状态标记损坏时，安全中止
	const brokenFake = createFakeGitHub({
		initialFiles: {
			"README.md": `${MANAGED_MARKER}\n<!-- pi-roam-homes-state:{broken-json -->\n# 损坏索引\n`,
		},
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: ownFiles1, api: brokenFake.api }), (err) => {
		assert.ok(err instanceof BackupSafetyError);
		assert.equal(err.code, "INVALID_REMOTE_STATE");
		return true;
	});
	assert.equal(brokenFake.calls.filter((c) => c.method !== "GET").length, 0);
});

test("600 会话首次备份在极小写请求额度下通过内联 git/trees 分批链式单次提交成功", async () => {
	const chronicle = [];
	const baseAt = bjt("2026-01-01T08:00:00");
	for (let i = 1; i <= 600; i++) {
		const key = `k${i}`;
		chronicle.push({
			id: `desk/${key}`,
			key,
			device: "desk",
			seq: i,
			data: {
				kind: "page",
				session: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				conversation: "main",
				title: `批量会话-${i}`,
				messages: [
					{
						entry: 1,
						at: baseAt + Math.floor((i - 1) / 10) * 86_400_000 + (i % 10) * 60_000,
						role: "user",
						text: `第 ${i} 条对话记录。`,
					},
				],
			},
		});
	}
	const files = renderBackup({ chronicle, courier: [] });
	assert.ok(files.size > 650, `预期超过 650 个文件，实际 ${files.size}`);

	// 严格限制写请求额度仅 12 次（远低于 665+ 文件数），单次请求体不超过 1 MiB UTF-8 JSON
	const fake = createFakeGitHub({
		initialFiles: {
			".gitkeep": "",
			"notes/personal.md": "非托管笔记保持原样\n",
		},
		writeQuota: 12,
		maxRequestBytes: 1024 * 1024,
	});

	const res = await pushBackup({ repo: "alice/homes-backup", files, api: fake.api });
	assert.equal(res.committed, true);
	assert.equal(res.uploaded, files.size);
	assert.equal(res.blobUploads, 0, "常规大小文件不应调用 POST /git/blobs");
	assert.ok(res.treeBatches >= 4 && res.treeBatches <= 8, `应按批次拆分为少量树请求，实际 ${res.treeBatches}`);
	assert.ok(fake.getWritesUsed() <= 12, `实际写请求数 ${fake.getWritesUsed()} 应远低于文件数`);

	const blobCalls = fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/blobs"));
	const treeCalls = fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/trees"));
	const commitCalls = fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits"));
	const patchCalls = fake.calls.filter((c) => c.method === "PATCH");
	assert.equal(blobCalls.length, 0);
	assert.equal(treeCalls.length, res.treeBatches);
	assert.equal(commitCalls.length, 1, "数百文件仍须单次原子提交");
	assert.equal(patchCalls.length, 1);
	assert.equal(patchCalls[0].body.force, false);

	// 核验每个 POST /git/trees 的 UTF-8 JSON 体积、条数与 base_tree 串联
	for (const call of treeCalls) {
		assert.ok(call.body.tree.length <= 200);
		assert.ok(call.requestBytes <= 1024 * 1024);
	}
	assert.notEqual(treeCalls[0].body.base_tree, treeCalls[1].body.base_tree, "后续批次必须串联前一批生成的 base_tree");

	// 核验全部渲染文件、根 README 状态标记和非托管文件均完整落地
	const landed = fake.currentFiles();
	assert.equal(landed.get("notes/personal.md"), "非托管笔记保持原样\n");
	assert.equal(parseBackupState(landed.get("README.md")).state.maxSeq, 600);
	for (const [filePath, content] of files.entries()) {
		assert.equal(landed.get(filePath), content);
	}

	// 二次无变化零写入
	const beforeNoop = fake.calls.length;
	const noop = await pushBackup({ repo: "alice/homes-backup", files, api: fake.api });
	assert.equal(noop.committed, false);
	assert.equal(fake.calls.slice(beforeNoop).filter((c) => c.method !== "GET").length, 0);
});

test("按 UTF-8 JSON 实测字节拆批、超大单文件回退 git/blobs 与大小写重命名分批隔离", async () => {
	const sBig = "aaaa0000-0000-4000-8000-000000000001";
	const sSmall1 = "aaaa0000-0000-4000-8000-000000000002";
	const sSmall2 = "aaaa0000-0000-4000-8000-000000000003";
	const sCase = "aaaa0000-0000-4000-8000-000000000004";

	// 构造含多字节中文的超大单文件（约 18 KiB UTF-8），配合较小阈值验证字节拆批与单文件 blob 回退
	const bigText = "多字节中文超长记录内容。".repeat(550);
	const files1 = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: sBig,
					conversation: "main",
					title: "超大文件会话",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:00:00"), role: "user", text: bigText }],
				},
			},
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: sSmall1,
					conversation: "main",
					title: "中文小文件甲",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:05:00"), role: "user", text: "普通中文内容甲。".repeat(40) }],
				},
			},
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: sSmall2,
					conversation: "main",
					title: "中文小文件乙",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:10:00"), role: "user", text: "普通中文内容乙。".repeat(40) }],
				},
			},
			{
				id: "desk/4",
				key: "4",
				device: "desk",
				seq: 4,
				data: {
					kind: "page",
					session: sCase,
					conversation: "main",
					title: "case测试",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:15:00"), role: "user", text: "大小写重命名测试。" }],
				},
			},
		],
		courier: [],
	});

	const fake = createFakeGitHub({
		initialFiles: { ".gitkeep": "" },
		maxTreeRequestBytes: 4096,
	});
	const r1 = await pushBackup({
		repo: "alice/homes-backup",
		files: files1,
		api: fake.api,
		maxTreeBatchItems: 100,
		maxTreeBatchBytes: 4096,
		maxInlineEntryBytes: 3000,
	});
	assert.equal(r1.committed, true);
	assert.equal(r1.blobUploads, 1, "仅超大单文件应回退 POST /git/blobs");
	assert.ok(r1.treeBatches >= 2, "按 UTF-8 JSON 实测字节应自动拆分多批");
	for (const call of fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/trees"))) {
		assert.ok(call.requestBytes <= 4096, `单批 POST /git/trees 超过字节上限：${call.requestBytes}`);
	}
	assert.equal(fake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length, 1);
	for (const [filePath, content] of files1.entries()) {
		assert.equal(fake.currentFiles().get(filePath), content);
	}

	// 大小写重命名（case测试 -> CASE测试）：核验删除批与上传批严格分离，且绝不出现在同一树请求中
	const files2 = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: sBig,
					conversation: "main",
					title: "超大文件会话",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:00:00"), role: "user", text: bigText }],
				},
			},
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: sSmall1,
					conversation: "main",
					title: "中文小文件甲",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:05:00"), role: "user", text: "普通中文内容甲。".repeat(40) }],
				},
			},
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: sSmall2,
					conversation: "main",
					title: "中文小文件乙",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:10:00"), role: "user", text: "普通中文内容乙。".repeat(40) }],
				},
			},
			{
				id: "desk/4",
				key: "4",
				device: "desk",
				seq: 4,
				data: {
					kind: "page",
					session: sCase,
					conversation: "main",
					title: "case测试",
					messages: [{ entry: 1, at: bjt("2026-02-01T09:15:00"), role: "user", text: "大小写重命名测试。" }],
				},
			},
			{
				id: "desk/5",
				key: "5",
				device: "desk",
				seq: 5,
				data: {
					kind: "page",
					session: sCase,
					conversation: "main",
					title: "CASE测试",
					messages: [{ entry: 2, at: bjt("2026-02-01T09:16:00"), role: "assistant", text: "改为大写标题。" }],
				},
			},
		],
		courier: [],
	});
	const beforeRename = fake.calls.length;
	const r2 = await pushBackup({ repo: "alice/homes-backup", files: files2, api: fake.api });
	assert.equal(r2.committed, true);
	assert.equal(r2.deleted, 1);
	const renameTreeCalls = fake.calls.slice(beforeRename).filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/trees"));
	assert.equal(renameTreeCalls.length, 2, "大小写重命名应先发删除批再发上传批");
	assert.ok(renameTreeCalls[0].body.tree.every((e) => e.sha === null));
	assert.ok(renameTreeCalls[1].body.tree.every((e) => e.sha !== null));
	assert.equal(fake.calls.slice(beforeRename).filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length, 1);
});

test("树完整性核验、截断树安全中止与中途失败/并发防回退", async () => {
	const s1 = "bbbb0000-0000-4000-8000-000000000001";
	const s2 = "bbbb0000-0000-4000-8000-000000000002";
	const files1 = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "完整核验甲",
					messages: [{ entry: 1, at: bjt("2026-03-01T10:00:00"), role: "user", text: "内容甲" }],
				},
			},
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "完整核验乙",
					messages: [{ entry: 1, at: bjt("2026-03-02T10:00:00"), role: "user", text: "内容乙" }],
				},
			},
		],
		courier: [],
	});

	// 1. POST /git/trees 与 GET ?recursive=1 均截断时，逐级核验仍可安全通过
	const truncOk = createFakeGitHub({
		initialFiles: { ".gitkeep": "", "notes/personal.md": "非托管笔记\n" },
		truncatedRecursive: true,
		truncatedPostTree: true,
	});
	const rTrunc = await pushBackup({ repo: "alice/homes-backup", files: files1, api: truncOk.api });
	assert.equal(rTrunc.committed, true);
	assert.equal(truncOk.currentFiles().get("notes/personal.md"), "非托管笔记\n");

	// 2. 复核阶段若单级目录也返回 truncated: true，必须以 TREE_TRUNCATED 中止，不能创建 commit 或推进分支
	let postTreeSeen = false;
	const truncLevelFail = createFakeGitHub({
		initialFiles: { ".gitkeep": "" },
		truncatedRecursive: true,
		failOn: ({ method, endpoint }) => {
			if (method === "POST" && endpoint.endsWith("/git/trees")) {
				postTreeSeen = true;
				return undefined;
			}
			if (postTreeSeen && method === "GET" && /\/git\/trees\/[0-9a-f]{40}$/.test(endpoint)) {
				return { status: 200, data: { sha: "0".repeat(40), truncated: true, tree: [] } };
			}
			return undefined;
		},
	});
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: files1, api: truncLevelFail.api }), (err) => {
		assert.ok(err instanceof BackupError);
		assert.equal(err.code, "TREE_TRUNCATED");
		return true;
	});
	assert.equal(truncLevelFail.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length, 0);
	assert.equal(truncLevelFail.calls.filter((c) => c.method === "PATCH").length, 0);

	// 3. 若远端静默篡改某个内联文件内容（SHA 不符），复核必须拦截并报 SHA_MISMATCH，避免 silent failure
	const corruptFake = createFakeGitHub({ initialFiles: { ".gitkeep": "" } });
	const corruptApi = async (method, endpoint, body, signal) => {
		if (method === "POST" && endpoint.endsWith("/git/trees")) {
			const tampered = {
				...body,
				tree: body.tree.map((entry) =>
					entry.path.startsWith("2026/03/01/desk/") && Object.hasOwn(entry, "content")
						? { ...entry, content: `${entry.content}\n被静默损坏` }
						: entry,
				),
			};
			return corruptFake.api(method, endpoint, tampered, signal);
		}
		return corruptFake.api(method, endpoint, body, signal);
	};
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: files1, api: corruptApi }), (err) => {
		assert.ok(err instanceof BackupError);
		assert.equal(err.code, "SHA_MISMATCH");
		return true;
	});
	assert.equal(corruptFake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length, 0);

	// 4. 若远端静默丢弃非托管文件（notes/personal.md 被改写），复核必须以 TREE_VERIFY_FAILED 中止
	const dropUserFileFake = createFakeGitHub({ initialFiles: { ".gitkeep": "", "notes/personal.md": "原始笔记\n" } });
	const dropUserFileApi = async (method, endpoint, body, signal) => {
		if (method === "POST" && endpoint.endsWith("/git/trees")) {
			const tampered = {
				...body,
				tree: [...body.tree, { path: "notes/personal.md", mode: "100644", type: "blob", sha: null }],
			};
			return dropUserFileFake.api(method, endpoint, tampered, signal);
		}
		return dropUserFileFake.api(method, endpoint, body, signal);
	};
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: files1, api: dropUserFileApi }), (err) => {
		assert.ok(err instanceof BackupError);
		assert.equal(err.code, "TREE_VERIFY_FAILED");
		return true;
	});
	assert.equal(dropUserFileFake.currentFiles().get("notes/personal.md"), "原始笔记\n");

	// 4b. 若远端静默忽略删除项（sha: null 未生效），复核必须以 TREE_VERIFY_FAILED 拦截
	const ignoreDeleteFake = createFakeGitHub({ initialFiles: { ".gitkeep": "" } });
	await pushBackup({ repo: "alice/homes-backup", files: files1, api: ignoreDeleteFake.api });
	const forgotS1 = renderBackup({
		chronicle: [
			{ id: "desk/forget1", key: "forget1", device: "desk", seq: 3, data: { kind: "forget", session: s1 } },
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "完整核验乙",
					messages: [{ entry: 1, at: bjt("2026-03-02T10:00:00"), role: "user", text: "内容乙" }],
				},
			},
		],
		courier: [],
	});
	const ignoreDeleteApi = async (method, endpoint, body, signal) => {
		if (method === "POST" && endpoint.endsWith("/git/trees")) {
			return ignoreDeleteFake.api(method, endpoint, { ...body, tree: body.tree.filter((entry) => entry.sha !== null) }, signal);
		}
		return ignoreDeleteFake.api(method, endpoint, body, signal);
	};
	const commitsBeforeIgnore = ignoreDeleteFake.calls.filter(
		(c) => c.method === "POST" && c.endpoint.endsWith("/git/commits"),
	).length;
	await assert.rejects(pushBackup({ repo: "alice/homes-backup", files: forgotS1, api: ignoreDeleteApi }), (err) => {
		assert.ok(err instanceof BackupError);
		assert.equal(err.code, "TREE_VERIFY_FAILED");
		return true;
	});
	assert.equal(
		ignoreDeleteFake.calls.filter((c) => c.method === "POST" && c.endpoint.endsWith("/git/commits")).length,
		commitsBeforeIgnore,
	);

	// 5. 多批中途失败（第 2 批遇限流 403）分支 HEAD 纹丝不动；期间若有更新快照推进，旧快照重试仍被 STALE_SNAPSHOT 拦截
	const midFailFake = createFakeGitHub({ initialFiles: { ".gitkeep": "" }, writeQuota: 1 });
	const headBefore = midFailFake.getHead();
	await assert.rejects(
		pushBackup({ repo: "alice/homes-backup", files: files1, api: midFailFake.api, maxTreeBatchItems: 2 }),
		/403/,
	);
	assert.equal(midFailFake.getHead(), headBefore, "中途失败不得推进分支");

	// 额度恢复后，较新快照（seq=3）先成功推进
	midFailFake.resetWriteQuota(50);
	const filesNewer = renderBackup({
		chronicle: [
			{
				id: "desk/1",
				key: "1",
				device: "desk",
				seq: 1,
				data: {
					kind: "page",
					session: s1,
					conversation: "main",
					title: "完整核验甲",
					messages: [{ entry: 1, at: bjt("2026-03-01T10:00:00"), role: "user", text: "内容甲" }],
				},
			},
			{
				id: "desk/2",
				key: "2",
				device: "desk",
				seq: 2,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "完整核验乙",
					messages: [{ entry: 1, at: bjt("2026-03-02T10:00:00"), role: "user", text: "内容乙" }],
				},
			},
			{
				id: "desk/3",
				key: "3",
				device: "desk",
				seq: 3,
				data: {
					kind: "page",
					session: s2,
					conversation: "main",
					title: "完整核验乙",
					messages: [{ entry: 2, at: bjt("2026-03-02T10:05:00"), role: "assistant", text: "较新回复" }],
				},
			},
		],
		courier: [],
	});
	const newerRes = await pushBackup({ repo: "alice/homes-backup", files: filesNewer, api: midFailFake.api, maxTreeBatchItems: 2 });
	assert.equal(newerRes.committed, true);
	// 此时旧快照 files1（seq=2）重试，必须被 STALE_SNAPSHOT 拒绝
	await assert.rejects(
		pushBackup({ repo: "alice/homes-backup", files: files1, api: midFailFake.api, maxTreeBatchItems: 2 }),
		(err) => err instanceof BackupSafetyError && err.code === "STALE_SNAPSHOT",
	);
});
