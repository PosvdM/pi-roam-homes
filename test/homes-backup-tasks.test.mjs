import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { after, test } from "node:test";
import {
	BackupConflictError,
	BackupSafetyError,
	gitBlobSha1,
	MANAGED_MARKER,
	parseBackupState,
	pushBackup,
	renderBackup,
	runBackup,
} from "../services/homes/backup.mjs";
import { assertSafeRepoPath, getBackupLineage, isManagedBackupFile, parseBackupMeta } from "../services/homes/markdown.mjs";

const tmpRoot = resolve(".tmp");
const createdDirs = [];
after(async () => {
	for (const dir of createdDirs) {
		await rm(dir, { recursive: true, force: true, maxRetries: 3 });
	}
});

async function makeTempDir() {
	await mkdir(tmpRoot, { recursive: true });
	const dir = await mkdtemp(join(tmpRoot, "backup-tasks-"));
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

/** 验证备份结果中所有相对 Markdown 链接都能解析到实际存在的文件，且路径安全。 */
function assertAllLinksAndPathsValid(files) {
	const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
	for (const [filePath, content] of files.entries()) {
		assertSafeRepoPath(filePath);
		assert.ok(isManagedBackupFile(content), `缺少托管标记：${filePath}`);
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

/** 本地内存模拟 GitHub Git Data API，仅用于虚构快照验证。 */
function createFakeGitHub({ repo = "tester/homes-backup", branch = "main", initialFiles = { ".gitkeep": "" } } = {}) {
	const blobs = new Map();
	const trees = new Map();
	const commits = new Map();
	const calls = [];

	function storeBlob(content) {
		const buf = Buffer.from(content, "utf8");
		const sha = gitBlobSha1(buf);
		blobs.set(sha, { content: buf.toString("base64"), encoding: "base64", size: buf.byteLength, text: content });
		return sha;
	}

	function buildTreeFromMap(fileMap) {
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
			if (entry.type === "tree") out.push(...flattenTree(entry.sha, fullPath));
		}
		return out;
	}

	const initMap = new Map();
	for (const [p, text] of Object.entries(initialFiles)) initMap.set(p, storeBlob(text));
	const initTreeSha = buildTreeFromMap(initMap);
	let headSha = sha1Hex(`commit\0init\0${initTreeSha}`);
	commits.set(headSha, { sha: headSha, tree: initTreeSha, parents: [], message: "初始提交" });

	function currentFiles() {
		const commit = commits.get(headSha);
		const out = new Map();
		for (const entry of flattenTree(commit.tree)) {
			if (entry.type === "blob") out.set(entry.path, blobs.get(entry.sha).text);
		}
		return out;
	}

	async function api(method, endpoint, body) {
		calls.push({ method, endpoint, body });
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
				},
			};
		}
		if (method === "GET" && sub === `/branches/${encodeURIComponent(branch)}`) {
			const commit = commits.get(headSha);
			return { status: 200, data: { name: branch, commit: { sha: headSha, commit: { tree: { sha: commit.tree } } } } };
		}
		const treeMatch = /^\/git\/trees\/([0-9a-f]{40})(\?recursive=1)?$/.exec(sub);
		if (method === "GET" && treeMatch) {
			const [, sha, recursive] = treeMatch;
			if (!trees.has(sha)) return { status: 404, data: { message: "Not Found" } };
			return {
				status: 200,
				data: { sha, truncated: false, tree: recursive ? flattenTree(sha) : trees.get(sha) },
			};
		}
		const blobMatch = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(sub);
		if (method === "GET" && blobMatch) {
			const found = blobs.get(blobMatch[1]);
			if (!found) return { status: 404, data: { message: "Not Found" } };
			return { status: 200, data: { sha: blobMatch[1], size: found.size, encoding: "base64", content: found.content } };
		}
		if (method === "POST" && sub === "/git/blobs") {
			const text = Buffer.from(body.content, "base64").toString("utf8");
			return { status: 201, data: { sha: storeBlob(text) } };
		}
		if (method === "POST" && sub === "/git/trees") {
			const baseMap = new Map();
			if (body.base_tree) {
				for (const item of flattenTree(body.base_tree)) {
					if (item.type === "blob") baseMap.set(item.path, item.sha);
				}
			}
			for (const entry of body.tree) {
				if (entry.sha === null) baseMap.delete(entry.path);
				else if (typeof entry.content === "string") baseMap.set(entry.path, storeBlob(entry.content));
				else baseMap.set(entry.path, entry.sha);
			}
			const newTreeSha = buildTreeFromMap(baseMap);
			return { status: 201, data: { sha: newTreeSha, truncated: false, tree: trees.get(newTreeSha) } };
		}
		if (method === "POST" && sub === "/git/commits") {
			const commitSha = sha1Hex(`commit\0${body.tree}\0${body.parents.join(",")}\0${body.message}\0${commits.size}`);
			commits.set(commitSha, { sha: commitSha, tree: body.tree, parents: body.parents, message: body.message });
			return { status: 201, data: { sha: commitSha } };
		}
		if (method === "PATCH" && sub === `/git/refs/heads/${branch}`) {
			assert.equal(body.force, false, "备份禁止 force 更新分支");
			headSha = body.sha;
			return { status: 200, data: { ref: `refs/heads/${branch}`, object: { sha: headSha } } };
		}
		return { status: 404, data: { message: `Unhandled ${method} ${sub}` } };
	}

	return { api, calls, currentFiles, repo };
}

function makeTaskUpdate(seq, device, key, data) {
	return { id: `${device}/${key}`, key, device, seq, data };
}

test("无 tasks 字段或空 tasks 数组不改变旧快照渲染与状态标记", async () => {
	const baseSnapshot = {
		chronicle: [
			{
				id: "alpha/p1",
				key: "p1",
				device: "alpha",
				seq: 1,
				data: {
					kind: "page",
					session: "sess-1",
					conversation: "conv-1",
					title: "排查日志",
					messages: [{ entry: 1, at: bjt("2026-06-15T09:00:00"), role: "user", text: "检查构建脚本" }],
				},
			},
		],
		courier: [
			{
				id: "alpha/m1",
				key: "m1",
				device: "alpha",
				seq: 2,
				data: { kind: "message", to: "beta", at: bjt("2026-06-15T09:10:00"), text: "普通留言" },
			},
		],
	};

	const withoutTasks = renderBackup(baseSnapshot);
	const undefinedTasks = renderBackup({ ...baseSnapshot, tasks: undefined });
	const emptyTasks = renderBackup({ ...baseSnapshot, tasks: [] });

	assert.deepEqual([...withoutTasks.entries()], [...undefinedTasks.entries()]);
	assert.deepEqual([...withoutTasks.entries()], [...emptyTasks.entries()]);

	const parsed = parseBackupState(withoutTasks.get("README.md"));
	assert.equal(parsed.kind, "valid");
	assert.equal(parsed.state.maxSeq, 2);
	assert.equal("tasks" in parsed.state, false);

	const gh = createFakeGitHub();
	const first = await pushBackup({ repo: gh.repo, files: withoutTasks, api: gh.api });
	assert.equal(first.committed, true);

	// 再次推送空 tasks 数组应完全无变化。
	const second = await pushBackup({ repo: gh.repo, files: emptyTasks, api: gh.api });
	assert.equal(second.committed, false);

	// 回退到低序号快照仍被 STALE_SNAPSHOT 拦截。
	const stale = renderBackup({ chronicle: baseSnapshot.chronicle, courier: [] });
	await assert.rejects(
		() => pushBackup({ repo: gh.repo, files: stale, api: gh.api }),
		(err) => err instanceof BackupSafetyError && err.code === "STALE_SNAPSHOT",
	);
});

test("跨设备任务按唯一任务与北京时间日期分文件，支持追问、跨日互链、按 seq 排序，并隐藏策略事件", () => {
	const t1 = "alpha/task-01";
	const r1 = "beta/rep-01";
	const f1 = "alpha/fup-01";

	const snapshot = {
		chronicle: [],
		courier: [],
		tasks: [
			makeTaskUpdate(1, "alpha", "pol-1", {
				kind: "policy",
				to: "beta",
				at: bjt("2026-06-15T23:40:00"),
				send: true,
				receive: false,
			}),
			makeTaskUpdate(2, "beta", "pol-2", {
				kind: "policy",
				to: "alpha",
				at: bjt("2026-06-15T23:41:00"),
				send: false,
				receive: true,
			}),
			makeTaskUpdate(3, "alpha", "task-01", {
				kind: "dispatch",
				to: "beta",
				at: bjt("2026-06-15T23:55:00"),
				grant: "beta/pol-2",
				consent: "alpha/pol-1",
				title: "整理测试环境日志",
				text: "请统计近一小时的错误行数并返回摘要。",
				expires: bjt("2026-06-16T23:55:00"),
			}),
			// 刻意令 beta 时钟略慢于 alpha，验证按 seq 排序且不破坏文件名前缀和因果顺序。
			makeTaskUpdate(4, "beta", "run-01", {
				kind: "running",
				to: "alpha",
				at: bjt("2026-06-15T23:54:50"),
				task: t1,
				request: t1,
				text: "",
			}),
			makeTaskUpdate(5, "beta", "rep-01", {
				kind: "question",
				to: "alpha",
				at: bjt("2026-06-16T00:05:00"),
				task: t1,
				request: t1,
				text: "发现两个归档目录，需要一并统计吗？",
			}),
			makeTaskUpdate(6, "alpha", "fup-01", {
				kind: "followup",
				to: "beta",
				at: bjt("2026-06-16T00:10:00"),
				task: t1,
				after: r1,
				text: "只统计最新的那个归档目录即可。",
				expires: bjt("2026-06-17T00:10:00"),
			}),
			makeTaskUpdate(7, "beta", "run-02", {
				kind: "running",
				to: "alpha",
				at: bjt("2026-06-16T00:10:15"),
				task: t1,
				request: f1,
				text: "",
			}),
			makeTaskUpdate(8, "beta", "rep-02", {
				kind: "result",
				to: "alpha",
				at: bjt("2026-06-16T00:12:00"),
				task: t1,
				request: f1,
				text: "最新目录共统计到 3 条超时记录，其余正常。",
			}),
			makeTaskUpdate(9, "alpha", "stop-01", {
				kind: "stop",
				to: "beta",
				at: bjt("2026-06-17T08:00:00"),
				task: t1,
			}),
		],
	};

	const files = renderBackup(snapshot);
	assertAllLinksAndPathsValid(files);

	// 策略事件不得出现在任何文件正文里，grant/consent 也不得泄露。
	for (const [path, content] of files.entries()) {
		assert.doesNotMatch(content, /pol-1|pol-2|policy/i, `策略信息意外出现在 ${path}`);
	}

	const day1TaskFiles = [...files.keys()].filter((p) => p.startsWith("2026/06/15/letters/2355-task-"));
	const day2TaskFiles = [...files.keys()].filter((p) => p.startsWith("2026/06/16/letters/0005-task-"));
	const day3TaskFiles = [...files.keys()].filter((p) => p.startsWith("2026/06/17/letters/0800-task-"));
	assert.equal(day1TaskFiles.length, 1);
	assert.equal(day2TaskFiles.length, 1);
	assert.equal(day3TaskFiles.length, 1);

	const day1Text = files.get(day1TaskFiles[0]);
	const day2Text = files.get(day2TaskFiles[0]);
	const day3Text = files.get(day3TaskFiles[0]);

	// 托管元信息标记为 task 且跨日共享同一实体哈希。
	const meta1 = parseBackupMeta(day1Text);
	const meta2 = parseBackupMeta(day2Text);
	assert.equal(meta1?.kind, "task");
	assert.deepEqual(meta1, meta2);

	// 按 seq 排序：23:55 派发先于时钟略慢的 23:54:50 开始执行。
	assert.ok(day1Text.indexOf("派发任务") < day1Text.indexOf("开始执行"));
	assert.match(day1Text, /## 跨日进展/);
	assert.match(day1Text, /2026-06-16/);
	assert.match(day1Text, /2026-06-17/);

	assert.match(day2Text, /前一日：\[2026-06-15\]/);
	assert.match(day2Text, /后一日：\[2026-06-17\]/);
	assert.match(day2Text, /\*\*任务派发\*\*：\[2026-06-15 23:55:00\]/);
	assert.match(day2Text, /承接回复.*`beta\/rep-01`/);
	assert.match(day2Text, /对应请求.*`alpha\/fup-01`/);
	assert.match(day2Text, /最新目录共统计到 3 条超时记录/);

	assert.match(day3Text, /请求停止/);
	assert.match(day3Text, /前一日：\[2026-06-16\]/);

	// 上一轮已有 result 终态后再发 stop 只关闭后续追问，各日文件均保持“已返回结果”并保留结果与停止原文。
	assert.match(day1Text, /\*\*任务状态\*\*：已返回结果/);
	assert.match(day2Text, /\*\*任务状态\*\*：已返回结果/);
	assert.match(day3Text, /\*\*任务状态\*\*：已返回结果/);

	// 各级索引可见且统计准确。
	assert.match(files.get("2026/06/15/README.md"), /跨设备任务（派发任务 → 开始执行）/);
	assert.match(files.get("2026/06/16/README.md"), /跨设备任务（请求确认 → 追问 → 开始执行 → 返回结果）/);
	assert.match(files.get("2026/06/17/README.md"), /跨设备任务（请求停止）/);
	assert.match(files.get("2026/06/README.md"), /\| \[2026-06-15\]\(\.\/15\/README\.md\) \| `alpha`、`beta` \| 0 \| 0 \| 1 \|/);
	assert.match(files.get("README.md"), /\| \[2026 年\]\(\.\/2026\/README\.md\) \| 3 \| 0 \| 0 \| 3 \|/);

	const state = parseBackupState(files.get("README.md"));
	assert.equal(state.kind, "valid");
	assert.equal(state.state.maxSeq, 9);
	assert.equal(state.state.tasks, true);
});

test("同名跨设备任务、普通固定信箱与同名主题信件共存于 letters/ 且互不覆盖", () => {
	const at = bjt("2026-06-18T10:30:00");
	const snapshot = {
		chronicle: [],
		courier: [
			{
				id: "alpha/msg-inbox",
				key: "msg-inbox",
				device: "alpha",
				seq: 1,
				data: { kind: "message", to: "beta", at, text: "固定信箱通知" },
			},
			{
				id: "alpha/msg-topic",
				key: "msg-topic",
				device: "alpha",
				seq: 2,
				data: {
					kind: "handoff",
					to: "beta",
					at,
					topic: "release-check",
					title: "task-发布检查",
					text: "旧版按主题交接信件内容",
				},
			},
		],
		tasks: [
			makeTaskUpdate(3, "alpha", "task-a", {
				kind: "dispatch",
				to: "beta",
				at,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "发布检查",
				text: "第一个同名任务的正文",
				expires: at + 3600_000,
			}),
			makeTaskUpdate(4, "alpha", "task-b", {
				kind: "dispatch",
				to: "beta",
				at,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "发布检查",
				text: "第二个同名任务的正文",
				expires: at + 3600_000,
			}),
		],
	};

	const files = renderBackup(snapshot);
	assertAllLinksAndPathsValid(files);

	const letterPaths = [...files.keys()].filter((p) => p.startsWith("2026/06/18/letters/")).sort();
	assert.equal(letterPaths.length, 4);
	assert.ok(letterPaths.includes("2026/06/18/letters/inbox.md"));
	assert.equal(letterPaths.filter((p) => p.includes("/1030-task-发布检查-")).length, 3);

	const joined = letterPaths.map((p) => files.get(p)).join("\n");
	assert.match(joined, /固定信箱通知/);
	assert.match(joined, /旧版按主题交接信件内容/);
	assert.match(joined, /第一个同名任务的正文/);
	assert.match(joined, /第二个同名任务的正文/);

	const dayIndex = files.get("2026/06/18/README.md");
	assert.match(dayIndex, /普通信件/);
	assert.match(dayIndex, /任务交接/);
	assert.equal((dayIndex.match(/跨设备任务（派发任务）/g) ?? []).length, 2);
});

test("长工具输出、危险 Markdown/HTML、敏感凭据过滤、畸形输入与状态机越权防护", () => {
	const t0 = bjt("2026-06-20T14:00:00");
	const longToolOutput = `${"工具输出行：状态正常\n".repeat(1500)}末尾标记`;
	assert.ok(longToolOutput.length > 15_000);

	const dangerousText = [
		"``````text",
		"![tracking](https://evil.example/pixel.png)",
		'<script>alert("xss")</script>',
		MANAGED_MARKER,
		'<!-- pi-roam-homes-state:{"v":1,"maxSeq":999999} -->',
		"双向控制符\u202E反转\u2066测试",
		"| 伪造表格 | [外链](https://evil.example) |",
	].join("\n");

	const snapshot = {
		chronicle: [],
		courier: [],
		tasks: [
			// 1. 合法任务 + 超长输出 + 危险文本 + 恶意标题/路径穿越 + 敏感标题回退 + 越权事件拦截
			makeTaskUpdate(1, "alpha", "t-safe", {
				kind: "dispatch",
				to: "beta",
				at: t0,
				grant: "beta/g-secret",
				consent: "alpha/c-secret",
				title: "../../etc/passwd | [点击](https://evil.example)<img src=x>",
				text: dangerousText,
				expires: t0 + 3600_000,
			}),
			// 同 key 重复提交不同内容：应忽略后来的冲突条目。
			makeTaskUpdate(2, "alpha", "t-safe", {
				kind: "dispatch",
				to: "beta",
				at: t0 + 1000,
				grant: "beta/g-secret",
				consent: "alpha/c-secret",
				title: "篡改标题",
				text: "篡改正文",
				expires: t0 + 3600_000,
			}),
			// 非法 running（携带正文）：必须跳过。
			makeTaskUpdate(3, "beta", "bad-run", {
				kind: "running",
				to: "alpha",
				at: t0 + 2000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: "夹带私货",
			}),
			// 合法 running。
			makeTaskUpdate(4, "beta", "ok-run", {
				kind: "running",
				to: "alpha",
				at: t0 + 3000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: "",
			}),
			// 同轮重复 running：必须跳过。
			makeTaskUpdate(5, "beta", "dup-run", {
				kind: "running",
				to: "alpha",
				at: t0 + 4000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: "",
			}),
			// 发送方伪造 result：角色方向错误，必须跳过。
			makeTaskUpdate(6, "alpha", "spoof-res", {
				kind: "result",
				to: "beta",
				at: t0 + 5000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: "冒充执行方伪造结果",
			}),
			// 合法超长工具结果。
			makeTaskUpdate(7, "beta", "ok-res", {
				kind: "result",
				to: "alpha",
				at: t0 + 6000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: longToolOutput,
			}),
			// 同轮重复终态报告：必须跳过。
			makeTaskUpdate(8, "beta", "dup-res", {
				kind: "failed",
				to: "alpha",
				at: t0 + 7000,
				task: "alpha/t-safe",
				request: "alpha/t-safe",
				text: "重复终态不应入档",
			}),
			// 接收方伪造 followup：方向错误，必须跳过。
			makeTaskUpdate(9, "beta", "spoof-fup", {
				kind: "followup",
				to: "alpha",
				at: t0 + 8000,
				task: "alpha/t-safe",
				after: "beta/ok-res",
				text: "接收方越权追问",
				expires: t0 + 7200_000,
			}),
			// 含敏感凭据的追问：追问及对其的回复都应跳过，且消耗该 after 不被冒用。
			makeTaskUpdate(10, "alpha", "sec-fup", {
				kind: "followup",
				to: "beta",
				at: t0 + 9000,
				task: "alpha/t-safe",
				after: "beta/ok-res",
				text: "使用令牌 ghp_1234567890abcdef123456 登录测试",
				expires: t0 + 7200_000,
			}),
			makeTaskUpdate(11, "beta", "sec-fup-res", {
				kind: "result",
				to: "alpha",
				at: t0 + 10_000,
				task: "alpha/t-safe",
				request: "alpha/sec-fup",
				text: "敏感追问的回复也不应入档",
			}),
			// 复用已消费的 after 再次追问：必须跳过。
			makeTaskUpdate(12, "alpha", "replay-fup", {
				kind: "followup",
				to: "beta",
				at: t0 + 11_000,
				task: "alpha/t-safe",
				after: "beta/ok-res",
				text: "重放旧回复编号",
				expires: t0 + 7200_000,
			}),

			// 2. 派发正文含凭据的任务：整任务及后续事件全部过滤。
			makeTaskUpdate(13, "alpha", "t-secret", {
				kind: "dispatch",
				to: "beta",
				at: t0 + 12_000,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "含密钥派发",
				text: "请用 Authorization: Bearer secret_token_987654321 访问接口",
				expires: t0 + 7200_000,
			}),
			makeTaskUpdate(14, "beta", "t-secret-res", {
				kind: "result",
				to: "alpha",
				at: t0 + 13_000,
				task: "alpha/t-secret",
				request: "alpha/t-secret",
				text: "已执行敏感任务",
			}),

			// 3. 敏感标题回退 + 敏感结果单条跳过但后续非敏感追问保留 + stop 后仅允许 stopped/refused。
			makeTaskUpdate(15, "alpha", "t-title-sec", {
				kind: "dispatch",
				to: "beta",
				at: t0 + 14_000,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "password=MySuperSecret99",
				text: "请检查状态并回报。",
				expires: t0 + 7200_000,
			}),
			makeTaskUpdate(16, "beta", "t-title-sec-r1", {
				kind: "result",
				to: "alpha",
				at: t0 + 15_000,
				task: "alpha/t-title-sec",
				request: "alpha/t-title-sec",
				text: "api_key: sk-1234567890abcdef123456",
			}),
			makeTaskUpdate(17, "alpha", "t-title-sec-f1", {
				kind: "followup",
				to: "beta",
				at: t0 + 16_000,
				task: "alpha/t-title-sec",
				after: "beta/t-title-sec-r1",
				text: "请脱敏后再汇报一次。",
				expires: t0 + 7200_000,
			}),
			makeTaskUpdate(18, "alpha", "t-title-sec-stop", {
				kind: "stop",
				to: "beta",
				at: t0 + 17_000,
				task: "alpha/t-title-sec",
			}),
			// 停止后再尝试产生 result：必须拒绝。
			makeTaskUpdate(19, "beta", "t-title-sec-late-res", {
				kind: "result",
				to: "alpha",
				at: t0 + 18_000,
				task: "alpha/t-title-sec",
				request: "alpha/t-title-sec-f1",
				text: "停止后偷跑的结果",
			}),
			// 停止后的收尾 stopped：允许记录。
			makeTaskUpdate(20, "beta", "t-title-sec-stopped", {
				kind: "stopped",
				to: "alpha",
				at: t0 + 19_000,
				task: "alpha/t-title-sec",
				request: "alpha/t-title-sec-f1",
				text: "已按请求停止执行。",
			}),

			// 4. 各种畸形输入：发给自己、空字节、非法时间、空正文、未知类型、保留名设备。
			makeTaskUpdate(21, "alpha", "bad-self", {
				kind: "dispatch",
				to: "alpha",
				at: t0,
				grant: "g",
				consent: "c",
				title: "自发任务",
				text: "不应入档",
				expires: t0 + 1000,
			}),
			makeTaskUpdate(22, "alpha", "bad-null", {
				kind: "dispatch",
				to: "beta",
				at: t0,
				grant: "g",
				consent: "c",
				title: "CON",
				text: "含空字节\0文本",
				expires: t0 + 1000,
			}),
			makeTaskUpdate(23, "alpha", "bad-time", {
				kind: "dispatch",
				to: "beta",
				at: -1,
				grant: "g",
				consent: "c",
				title: "坏时间",
				text: "不应入档",
				expires: 1000,
			}),
			{ id: "bad", seq: Number.POSITIVE_INFINITY, device: "../evil", data: null },
		],
	};

	const files = renderBackup(snapshot);
	assertAllLinksAndPathsValid(files);

	const taskPaths = [...files.keys()].filter((p) => p.startsWith("2026/06/20/letters/"));
	assert.equal(taskPaths.length, 2);

	const allContent = [...files.values()].join("\n");
	assert.doesNotMatch(allContent, /ghp_1234567890abcdef/);
	assert.doesNotMatch(allContent, /secret_token_987654321/);
	assert.doesNotMatch(allContent, /MySuperSecret99/);
	assert.doesNotMatch(allContent, /sk-1234567890abcdef/);
	assert.doesNotMatch(
		allContent,
		/篡改正文|夹带私货|冒充执行方|重复终态|接收方越权|敏感追问的回复|重放旧回复|已执行敏感任务|停止后偷跑|不应入档/,
	);
	assert.doesNotMatch(allContent, /\u202E|\u2066/);

	const safePath = taskPaths.find((p) => files.get(p).includes("alpha/t-safe"));
	assert.ok(safePath);
	const safeDoc = files.get(safePath);
	// 至少 7 个反引号围栏包裹含 6 个反引号的原文，防止围栏逃逸。
	assert.match(safeDoc, /```````text\n/);
	assert.match(safeDoc, /工具输出行：状态正常/);
	assert.match(safeDoc, /末尾标记/);
	assert.equal((safeDoc.match(/开始执行/g) ?? []).length, 1);
	assert.doesNotMatch(safeDoc, /<img src=x>/);

	const secTitlePath = taskPaths.find((p) => files.get(p).includes("alpha/t-title-sec"));
	assert.ok(secTitlePath);
	assert.match(secTitlePath, /未命名任务/);
	const secTitleDoc = files.get(secTitlePath);
	assert.match(secTitleDoc, /# 跨设备任务：未命名任务/);
	assert.match(secTitleDoc, /请脱敏后再汇报一次/);
	assert.match(secTitleDoc, /已按请求停止执行/);
	assert.match(secTitleDoc, /\*\*任务状态\*\*：已停止/);
});

test("策略事件维护全局历史锚点与连续性，支持旧版遗漏 tasks 的同序号安全升级并阻止降级漏传与回滚分叉", async () => {
	const t0 = bjt("2026-06-22T11:00:00");
	const chronicle1 = {
		id: "alpha/p1",
		key: "p1",
		device: "alpha",
		seq: 1,
		data: {
			kind: "page",
			session: "s1",
			conversation: "c1",
			title: "日常记录",
			messages: [{ entry: 1, at: t0, role: "user", text: "第一条记录" }],
		},
	};
	const policy1 = makeTaskUpdate(2, "alpha", "pol-1", {
		kind: "policy",
		to: "beta",
		at: t0 + 1000,
		send: true,
		receive: false,
	});
	const task1 = makeTaskUpdate(3, "alpha", "task-1", {
		kind: "dispatch",
		to: "beta",
		at: t0 + 2000,
		grant: "beta/pol-0",
		consent: "alpha/pol-1",
		title: "遗漏任务补录",
		text: "旧版备份未读取此任务，升级后应补全。",
		expires: t0 + 3600_000,
	});
	const chronicle2 = {
		id: "alpha/p2",
		key: "p2",
		device: "alpha",
		seq: 4,
		data: {
			kind: "page",
			session: "s1",
			conversation: "c1",
			title: "日常记录",
			messages: [{ entry: 2, at: t0 + 3000, role: "assistant", text: "第二条记录" }],
		},
	};

	// 1. 模拟旧版 0.2.x 漏读了 seq 2..3 的 tasks，先推送了 maxSeq=4（无 tasks: true）。
	const gh = createFakeGitHub();
	const legacyFiles = renderBackup({ chronicle: [chronicle1, chronicle2], courier: [] });
	const legacyRes = await pushBackup({ repo: gh.repo, files: legacyFiles, api: gh.api });
	assert.equal(legacyRes.committed, true);
	assert.equal(parseBackupState(gh.currentFiles().get("README.md")).state.tasks, undefined);

	// 2. 异源库伪造同 maxSeq=4 且带上 tasks：剥离 tasks 后与远端内容摘要不一致，必须拒绝。
	const forgedChronicle2 = {
		...chronicle2,
		data: {
			...chronicle2.data,
			messages: [{ entry: 2, at: t0 + 3000, role: "assistant", text: "被篡改的记录" }],
		},
	};
	const forgedUpgrade = renderBackup({
		chronicle: [chronicle1, forgedChronicle2],
		courier: [],
		tasks: [policy1, task1],
	});
	await assert.rejects(
		() => pushBackup({ repo: gh.repo, files: forgedUpgrade, api: gh.api }),
		(err) => err instanceof BackupSafetyError && err.code === "DIVERGENT_SNAPSHOT",
	);

	// 3. 同一真实库升级到带 tasks 的新版，同 maxSeq=4 应安全放行并补齐任务文件与 tasks: true 标记。
	const upgradedFiles = renderBackup({
		chronicle: [chronicle1, chronicle2],
		courier: [],
		tasks: [policy1, task1],
	});
	const upgradeRes = await pushBackup({ repo: gh.repo, files: upgradedFiles, api: gh.api });
	assert.equal(upgradeRes.committed, true);
	const afterUpgrade = gh.currentFiles();
	const afterState = parseBackupState(afterUpgrade.get("README.md"));
	assert.equal(afterState.kind, "valid");
	assert.equal(afterState.state.maxSeq, 4);
	assert.equal(afterState.state.tasks, true);
	assert.ok([...afterUpgrade.keys()].some((p) => p.startsWith("2026/06/22/letters/1100-task-遗漏任务补录-")));

	// 4. 远端已含 tasks: true 后，上游漏传 tasks（即使 chronicle 出现更高 seq=5）必须被拒绝。
	const chronicle3 = {
		id: "alpha/p3",
		key: "p3",
		device: "alpha",
		seq: 5,
		data: {
			kind: "page",
			session: "s1",
			conversation: "c1",
			title: "日常记录",
			messages: [{ entry: 3, at: t0 + 4000, role: "user", text: "后续记录" }],
		},
	};
	const droppedTasksFiles = renderBackup({ chronicle: [chronicle1, chronicle2, chronicle3], courier: [] });
	await assert.rejects(
		() => pushBackup({ repo: gh.repo, files: droppedTasksFiles, api: gh.api }),
		(err) => err instanceof BackupSafetyError && err.code === "SOURCE_MISMATCH",
	);

	// 5. 新增仅 policy 事件（seq 6）：不产生新任务文件，但推进 maxSeq 与前沿锚点。
	const policy2 = makeTaskUpdate(6, "beta", "pol-2", {
		kind: "policy",
		to: "alpha",
		at: t0 + 5000,
		send: false,
		receive: true,
	});
	const policyOnlyAdvance = renderBackup({
		chronicle: [chronicle1, chronicle2, chronicle3],
		courier: [],
		tasks: [policy1, task1, policy2],
	});
	const polRes = await pushBackup({ repo: gh.repo, files: policyOnlyAdvance, api: gh.api });
	assert.equal(polRes.committed, true);
	assert.equal(parseBackupState(gh.currentFiles().get("README.md")).state.maxSeq, 6);

	// 6. 回滚丢弃 seq 6 的 policy2 并写入更高 seq 7 的分叉事件：锚点/前沿不连续，必须拦截。
	const forkedTask = makeTaskUpdate(7, "alpha", "task-fork", {
		kind: "dispatch",
		to: "beta",
		at: t0 + 6000,
		grant: "beta/pol-0",
		consent: "alpha/pol-1",
		title: "分叉任务",
		text: "来自回滚分叉库",
		expires: t0 + 7200_000,
	});
	const forkedFiles = renderBackup({
		chronicle: [chronicle1, chronicle2, chronicle3],
		courier: [],
		tasks: [policy1, task1, forkedTask],
	});
	await assert.rejects(
		() => pushBackup({ repo: gh.repo, files: forkedFiles, api: gh.api }),
		(err) => err instanceof BackupSafetyError && err.code === "SOURCE_MISMATCH",
	);

	// 7. 空库回滚仍返回 STALE_SNAPSHOT。
	const emptyFiles = renderBackup({ chronicle: [], courier: [], tasks: [] });
	await assert.rejects(
		() => pushBackup({ repo: gh.repo, files: emptyFiles, api: gh.api }),
		(err) => err instanceof BackupSafetyError && err.code === "STALE_SNAPSHOT",
	);
});

test("纯策略快照防回退、非托管任务路径冲突零写入中止，且不误删其他来源托管任务文件", async () => {
	const t0 = bjt("2026-06-25T09:00:00");
	const ghPolicy = createFakeGitHub();
	const onlyPolicy = renderBackup({
		chronicle: [],
		courier: [],
		tasks: [makeTaskUpdate(1, "alpha", "pol-only", { kind: "policy", to: "beta", at: t0, send: true, receive: false })],
	});
	assert.deepEqual([...onlyPolicy.keys()], ["README.md"]);
	assert.match(onlyPolicy.get("README.md"), /暂无可备份的对话或通信记录/);
	const pState = parseBackupState(onlyPolicy.get("README.md"));
	assert.equal(pState.kind, "valid");
	assert.equal(pState.state.maxSeq, 1);
	assert.equal(pState.state.tasks, true);
	assert.equal(pState.state.anchors.length, 1);

	const pRes = await pushBackup({ repo: ghPolicy.repo, files: onlyPolicy, api: ghPolicy.api });
	assert.equal(pRes.committed, true);

	// 同 seq=1 但不同 policy id：锚点与前沿不匹配，必须拒绝。
	const diffPolicy = renderBackup({
		chronicle: [],
		courier: [],
		tasks: [makeTaskUpdate(1, "alpha", "pol-other", { kind: "policy", to: "beta", at: t0, send: true, receive: false })],
	});
	await assert.rejects(
		() => pushBackup({ repo: ghPolicy.repo, files: diffPolicy, api: ghPolicy.api }),
		(err) => err instanceof BackupSafetyError && err.code === "SOURCE_MISMATCH",
	);

	// 目标任务路径已存在非托管文件时，拒绝覆盖且零写入。
	const taskFiles = renderBackup({
		chronicle: [],
		courier: [],
		tasks: [
			makeTaskUpdate(1, "alpha", "t-conflict", {
				kind: "dispatch",
				to: "beta",
				at: t0,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "冲突测试",
				text: "检验非托管文件保护",
				expires: t0 + 3600_000,
			}),
		],
	});
	const targetTaskPath = [...taskFiles.keys()].find((p) => p.includes("/letters/0900-task-"));
	assert.ok(targetTaskPath);

	const ghConflict = createFakeGitHub({
		initialFiles: {
			".gitkeep": "",
			[targetTaskPath]: "# 用户手工编写的笔记\n",
		},
	});
	await assert.rejects(
		() => pushBackup({ repo: ghConflict.repo, files: taskFiles, api: ghConflict.api }),
		(err) => err instanceof BackupConflictError && err.conflicts.includes(targetTaskPath),
	);
	assert.equal(ghConflict.calls.filter((c) => c.method !== "GET").length, 0);

	// 其他来源的托管任务文件（entity 不在当前活跃任务中）在合法前进推送时应被保留而不误删。
	const foreignManagedPath = "2026/06/25/letters/0800-task-历史任务-deadbeef.md";
	const foreignManagedBody = `${MANAGED_MARKER}\n<!-- pi-roam-homes-meta:{"kind":"task","entity":"0123456789abcdef"} -->\n# 跨设备任务：历史任务\n`;
	const ghForeign = createFakeGitHub({
		initialFiles: {
			".gitkeep": "",
			[foreignManagedPath]: foreignManagedBody,
		},
	});
	const okRes = await pushBackup({ repo: ghForeign.repo, files: taskFiles, api: ghForeign.api });
	assert.equal(okRes.committed, true);
	assert.equal(okRes.deleted, 0);
	assert.equal(ghForeign.currentFiles().get(foreignManagedPath), foreignManagedBody);

	// 克隆 Map（脱离 WeakMap 缓存）时仍能通过 meta 注释恢复 activeTaskEntities，且非法 tasks 状态标记判为 invalid。
	const cloned = new Map(taskFiles);
	const fallbackLineage = getBackupLineage(cloned);
	assert.equal(fallbackLineage?.activeTaskEntities.size, 1);
	const badStateReadme = `${MANAGED_MARKER}\n<!-- pi-roam-homes-state:{"v":1,"maxSeq":1,"content":"0123456789abcdef","anchors":[],"tasks":false} -->\n# bad\n`;
	assert.deepEqual(parseBackupState(badStateReadme), { kind: "invalid" });

	// runBackup 透传带 tasks 的快照并在独立临时目录中完成推送。
	const dir = await makeTempDir();
	const ghRun = createFakeGitHub();
	const runRes = await runBackup({
		dir,
		repo: ghRun.repo,
		api: ghRun.api,
		readSnapshot: () => ({
			chronicle: [],
			courier: [],
			tasks: [
				makeTaskUpdate(1, "alpha", "t-refuse", {
					kind: "dispatch",
					to: "beta",
					at: t0,
					grant: "beta/g1",
					consent: "alpha/c1",
					title: "权限不足任务",
					text: "请执行超出目录范围的检查。",
					expires: t0 + 3600_000,
				}),
				makeTaskUpdate(2, "beta", "t-refuse-r", {
					kind: "refused",
					to: "alpha",
					at: t0 + 1000,
					task: "alpha/t-refuse",
					request: "alpha/t-refuse",
					text: "超出允许工作目录范围，已拒绝执行。",
				}),
				// 已拒绝后不允许继续追问。
				makeTaskUpdate(3, "alpha", "t-refuse-f", {
					kind: "followup",
					to: "beta",
					at: t0 + 2000,
					task: "alpha/t-refuse",
					after: "beta/t-refuse-r",
					text: "强行追问不应出现",
					expires: t0 + 7200_000,
				}),
			],
		}),
	});
	assert.equal(runRes.committed, true);
	const runFiles = ghRun.currentFiles();
	const refusedPath = [...runFiles.keys()].find((p) => p.includes("/letters/0900-task-权限不足任务-"));
	assert.ok(refusedPath);
	assert.match(runFiles.get(refusedPath), /已拒绝/);
	assert.match(runFiles.get(refusedPath), /超出允许工作目录范围/);
	assert.doesNotMatch(runFiles.get(refusedPath), /强行追问不应出现/);
});

test("任务停止后状态与账本一致：result+stop 保持已返回结果，question+stop 为已停止，跨日与增量推送同步", async () => {
	const d1 = bjt("2026-06-28T23:50:00");
	const d2 = bjt("2026-06-29T00:05:00");

	// 1. 同日 result 后 stop：状态保持已返回结果，保留结果与停止两份事件，忽略后续追问和迟到收尾。
	const sameDayResultStop = renderBackup({
		chronicle: [],
		courier: [],
		tasks: [
			makeTaskUpdate(1, "alpha", "res-same", {
				kind: "dispatch",
				to: "beta",
				at: d1,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "同日结果后停止",
				text: "请输出检查结论。",
				expires: d1 + 3600_000,
			}),
			makeTaskUpdate(2, "beta", "res-same-r1", {
				kind: "result",
				to: "alpha",
				at: d1 + 60_000,
				task: "alpha/res-same",
				request: "alpha/res-same",
				text: "检查全部通过，共核验 12 项。",
			}),
			makeTaskUpdate(3, "alpha", "res-same-stop", {
				kind: "stop",
				to: "beta",
				at: d1 + 120_000,
				task: "alpha/res-same",
			}),
			// 关闭追问后的 followup 与重复终态 stopped 均须忽略。
			makeTaskUpdate(4, "alpha", "res-same-f1", {
				kind: "followup",
				to: "beta",
				at: d1 + 180_000,
				task: "alpha/res-same",
				after: "beta/res-same-r1",
				text: "停止后不应生效的追问",
				expires: d1 + 7200_000,
			}),
			makeTaskUpdate(5, "beta", "res-same-st", {
				kind: "stopped",
				to: "alpha",
				at: d1 + 240_000,
				task: "alpha/res-same",
				request: "alpha/res-same",
				text: "已有结果轮次不应再覆盖终态",
			}),
		],
	});
	assertAllLinksAndPathsValid(sameDayResultStop);
	const sameResPath = [...sameDayResultStop.keys()].find((p) => p.startsWith("2026/06/28/letters/2350-task-"));
	assert.ok(sameResPath);
	const sameResDoc = sameDayResultStop.get(sameResPath);
	assert.match(sameResDoc, /\*\*任务状态\*\*：已返回结果/);
	assert.match(sameResDoc, /返回结果/);
	assert.match(sameResDoc, /检查全部通过，共核验 12 项。/);
	assert.match(sameResDoc, /请求停止/);
	assert.match(sameResDoc, /`alpha\/res-same-stop`/);
	assert.doesNotMatch(sameResDoc, /停止后不应生效的追问|已有结果轮次不应再覆盖终态/);

	// 2. 同日 question 后 stop：状态为已停止，同时保留待确认正文与停止事件。
	const sameDayQuestionStop = renderBackup({
		chronicle: [],
		courier: [],
		tasks: [
			makeTaskUpdate(1, "alpha", "q-same", {
				kind: "dispatch",
				to: "beta",
				at: d1,
				grant: "beta/g1",
				consent: "alpha/c1",
				title: "同日追问前停止",
				text: "请核对配置差异。",
				expires: d1 + 3600_000,
			}),
			makeTaskUpdate(2, "beta", "q-same-q1", {
				kind: "question",
				to: "alpha",
				at: d1 + 60_000,
				task: "alpha/q-same",
				request: "alpha/q-same",
				text: "存在两份模板，是否只核对默认那份？",
			}),
			makeTaskUpdate(3, "alpha", "q-same-stop", {
				kind: "stop",
				to: "beta",
				at: d1 + 120_000,
				task: "alpha/q-same",
			}),
		],
	});
	assertAllLinksAndPathsValid(sameDayQuestionStop);
	const sameQPath = [...sameDayQuestionStop.keys()].find((p) => p.startsWith("2026/06/28/letters/2350-task-"));
	assert.ok(sameQPath);
	const sameQDoc = sameDayQuestionStop.get(sameQPath);
	assert.match(sameQDoc, /\*\*任务状态\*\*：已停止/);
	assert.match(sameQDoc, /请求确认/);
	assert.match(sameQDoc, /存在两份模板，是否只核对默认那份？/);
	assert.match(sameQDoc, /请求停止/);
	assert.match(sameQDoc, /`alpha\/q-same-stop`/);

	// 3. 跨日：result 后跨日 stop、question 后跨日 stop、新一轮 followup 未回报前跨日 stop、以及 failed 后 stop。
	const day1Tasks = [
		makeTaskUpdate(1, "alpha", "cross-res", {
			kind: "dispatch",
			to: "beta",
			at: d1,
			grant: "beta/g1",
			consent: "alpha/c1",
			title: "跨日结果任务",
			text: "请生成统计报告。",
			expires: d1 + 7200_000,
		}),
		makeTaskUpdate(2, "beta", "cross-res-r1", {
			kind: "result",
			to: "alpha",
			at: d1 + 120_000,
			task: "alpha/cross-res",
			request: "alpha/cross-res",
			text: "统计报告已生成，无异常项。",
		}),
		makeTaskUpdate(3, "alpha", "cross-q", {
			kind: "dispatch",
			to: "beta",
			at: d1 + 60_000,
			grant: "beta/g1",
			consent: "alpha/c1",
			title: "跨日待确认任务",
			text: "请确认是否继续清理。",
			expires: d1 + 7200_000,
		}),
		makeTaskUpdate(4, "beta", "cross-q-q1", {
			kind: "question",
			to: "alpha",
			at: d1 + 180_000,
			task: "alpha/cross-q",
			request: "alpha/cross-q",
			text: "请确认是否包含归档目录？",
		}),
		makeTaskUpdate(5, "alpha", "cross-fup", {
			kind: "dispatch",
			to: "beta",
			at: d1 + 120_000,
			grant: "beta/g1",
			consent: "alpha/c1",
			title: "跨日追问停止任务",
			text: "第一轮检查。",
			expires: d1 + 7200_000,
		}),
		makeTaskUpdate(6, "beta", "cross-fup-r1", {
			kind: "result",
			to: "alpha",
			at: d1 + 180_000,
			task: "alpha/cross-fup",
			request: "alpha/cross-fup",
			text: "第一轮已完成。",
		}),
		makeTaskUpdate(7, "alpha", "cross-fup-f1", {
			kind: "followup",
			to: "beta",
			at: d1 + 240_000,
			task: "alpha/cross-fup",
			after: "beta/cross-fup-r1",
			text: "请继续执行第二轮复核。",
			expires: d1 + 7200_000,
		}),
		makeTaskUpdate(8, "alpha", "fail-stop", {
			kind: "dispatch",
			to: "beta",
			at: d1 + 300_000,
			grant: "beta/g1",
			consent: "alpha/c1",
			title: "失败后停止任务",
			text: "请运行校验。",
			expires: d1 + 7200_000,
		}),
		makeTaskUpdate(9, "beta", "fail-stop-f1", {
			kind: "failed",
			to: "alpha",
			at: d1 + 360_000,
			task: "alpha/fail-stop",
			request: "alpha/fail-stop",
			text: "目标脚本退出码为 2。",
		}),
	];

	// 先增量推送第一日快照。
	const gh = createFakeGitHub();
	const push1 = await pushBackup({
		repo: gh.repo,
		files: renderBackup({ chronicle: [], courier: [], tasks: day1Tasks }),
		api: gh.api,
	});
	assert.equal(push1.committed, true);
	const afterDay1 = gh.currentFiles();
	const qDay1Before = [...afterDay1.keys()].find((p) => p.includes("2026/06/28/letters/") && p.includes("跨日待确认任务"));
	assert.ok(qDay1Before);
	assert.match(afterDay1.get(qDay1Before), /\*\*任务状态\*\*：待确认/);

	// 第二日对上述四项任务分别发出 stop，验证跨日两份文件的状态、原文与互链。
	const day2Stops = [
		makeTaskUpdate(10, "alpha", "cross-res-stop", { kind: "stop", to: "beta", at: d2, task: "alpha/cross-res" }),
		makeTaskUpdate(11, "alpha", "cross-q-stop", { kind: "stop", to: "beta", at: d2 + 60_000, task: "alpha/cross-q" }),
		makeTaskUpdate(12, "alpha", "cross-fup-stop", { kind: "stop", to: "beta", at: d2 + 120_000, task: "alpha/cross-fup" }),
		makeTaskUpdate(13, "alpha", "fail-stop-s", { kind: "stop", to: "beta", at: d2 + 180_000, task: "alpha/fail-stop" }),
	];
	const day2Files = renderBackup({ chronicle: [], courier: [], tasks: [...day1Tasks, ...day2Stops] });
	assertAllLinksAndPathsValid(day2Files);
	const push2 = await pushBackup({ repo: gh.repo, files: day2Files, api: gh.api });
	assert.equal(push2.committed, true);
	const afterDay2 = gh.currentFiles();

	const findTaskFile = (dayPrefix, titlePart) =>
		[...afterDay2.keys()].find((p) => p.startsWith(`${dayPrefix}/letters/`) && p.includes(titlePart));

	// 跨日 result + stop：两日文件均显示“已返回结果”，分别保留结果正文与停止事件并互链。
	const resDay1 = afterDay2.get(findTaskFile("2026/06/28", "跨日结果任务"));
	const resDay2 = afterDay2.get(findTaskFile("2026/06/29", "跨日结果任务"));
	assert.match(resDay1, /\*\*任务状态\*\*：已返回结果/);
	assert.match(resDay1, /统计报告已生成，无异常项。/);
	assert.match(resDay1, /## 跨日进展[\s\S]*请求停止/);
	assert.match(resDay2, /\*\*任务状态\*\*：已返回结果/);
	assert.match(resDay2, /请求停止/);
	assert.match(resDay2, /`alpha\/cross-res-stop`/);
	assert.match(resDay2, /\*\*任务派发\*\*：\[2026-06-28 23:50:00\]/);

	// 跨日 question + stop：两日文件同步更新为“已停止”，保留提问正文与停止事件。
	const qDay1 = afterDay2.get(findTaskFile("2026/06/28", "跨日待确认任务"));
	const qDay2 = afterDay2.get(findTaskFile("2026/06/29", "跨日待确认任务"));
	assert.match(qDay1, /\*\*任务状态\*\*：已停止/);
	assert.match(qDay1, /请确认是否包含归档目录？/);
	assert.match(qDay1, /## 跨日进展[\s\S]*请求停止/);
	assert.match(qDay2, /\*\*任务状态\*\*：已停止/);
	assert.match(qDay2, /请求停止/);
	assert.match(qDay2, /`alpha\/cross-q-stop`/);

	// 跨日第二轮 followup 尚无终态时 stop：两日文件均为“已请求停止”，不误沿用第一轮 result。
	const fupDay1 = afterDay2.get(findTaskFile("2026/06/28", "跨日追问停止任务"));
	const fupDay2 = afterDay2.get(findTaskFile("2026/06/29", "跨日追问停止任务"));
	assert.match(fupDay1, /\*\*任务状态\*\*：已请求停止/);
	assert.match(fupDay2, /\*\*任务状态\*\*：已请求停止/);

	// failed 后跨日 stop：两日文件保持“执行失败”，保留失败正文与停止事件。
	const failDay1 = afterDay2.get(findTaskFile("2026/06/28", "失败后停止任务"));
	const failDay2 = afterDay2.get(findTaskFile("2026/06/29", "失败后停止任务"));
	assert.match(failDay1, /\*\*任务状态\*\*：执行失败/);
	assert.match(failDay1, /目标脚本退出码为 2。/);
	assert.match(failDay2, /\*\*任务状态\*\*：执行失败/);
	assert.match(failDay2, /请求停止/);

	// 第二轮收到收尾 stopped 后，跨日两份文件同步更新为“已停止”。
	const fupStopped = makeTaskUpdate(14, "beta", "cross-fup-st", {
		kind: "stopped",
		to: "alpha",
		at: d2 + 240_000,
		task: "alpha/cross-fup",
		request: "alpha/cross-fup-f1",
		text: "第二轮复核已停止。",
	});
	const day2ClosedFiles = renderBackup({ chronicle: [], courier: [], tasks: [...day1Tasks, ...day2Stops, fupStopped] });
	assertAllLinksAndPathsValid(day2ClosedFiles);
	const push3 = await pushBackup({ repo: gh.repo, files: day2ClosedFiles, api: gh.api });
	assert.equal(push3.committed, true);
	const afterClose = gh.currentFiles();
	const findAfterClose = (dayPrefix, titlePart) =>
		[...afterClose.keys()].find((p) => p.startsWith(`${dayPrefix}/letters/`) && p.includes(titlePart));
	assert.match(afterClose.get(findAfterClose("2026/06/28", "跨日追问停止任务")), /\*\*任务状态\*\*：已停止/);
	const closedDay2 = afterClose.get(findAfterClose("2026/06/29", "跨日追问停止任务"));
	assert.match(closedDay2, /\*\*任务状态\*\*：已停止/);
	assert.match(closedDay2, /第二轮复核已停止。/);
});
