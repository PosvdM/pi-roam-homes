import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { homesPaths } from "../packages/core/homes.ts";
import { gitBlobSha1, parseBackupState, pushBackup, renderBackup, runBackup } from "../services/homes/backup.mjs";
import { readSnapshot, registerDevice, startHomes } from "../services/homes/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const repo = "tester/homes-backup";
const topic = "desk/00000000-0000-4000-8000-000000000001";
const userFiles = { ".gitkeep": "", "notes/own.md": "# 用户自己的笔记\n" };

/** 在回环地址启动真实的 Homes 服务，并登记两台虚构设备。 */
async function startWorld(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const base = mkdtempSync(join(root, ".tmp", "homes-task-backup-"));
	let server;
	t.after(async () => {
		await server?.close();
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const dir = join(base, "server");
	const tokens = { desk: registerDevice(dir, "desk"), laptop: registerDevice(dir, "laptop") };
	server = await startHomes({ dir, port: 0 });
	// 所有事件使用同一时间，避免在北京时间零点前后运行时分到两天。
	const at = Date.now();

	/** 以指定设备的身份提交，返回 HTTP 状态和记录编号。 */
	async function submit(device, channel, key, data) {
		const response = await fetch(server.url + homesPaths[channel], {
			method: "POST",
			redirect: "error",
			headers: { authorization: `Bearer ${tokens[device]}`, "x-homes-checkpoint": "0" },
			body: JSON.stringify({ key, data: { to: device === "desk" ? "laptop" : "desk", at, ...data } }),
		});
		const body = await response.json();
		return { status: response.status, id: body.id, error: JSON.stringify(body) };
	}
	async function accept(...args) {
		const { status, id, error } = await submit(...args);
		assert.equal(status, 200, error);
		return id;
	}
	return { dir, tokens, expires: at + 60 * 60 * 1000, submit, accept };
}

/** 在内存中模拟备份用到的 GitHub 接口，并记录全部请求。其他请求一律报错。 */
function fakeGitHub() {
	const blobs = new Map();
	const trees = new Map();
	const commits = new Map();
	const calls = [];
	const sha1 = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex");

	function saveBlob(text) {
		const sha = gitBlobSha1(text);
		blobs.set(sha, text);
		return sha;
	}
	/** 由“路径 → blob”建立目录树，返回根目录的 SHA。 */
	function saveTree(files) {
		const entries = [];
		const folders = new Map();
		for (const [path, sha] of files) {
			const slash = path.indexOf("/");
			if (slash < 0) {
				entries.push({ path, mode: "100644", type: "blob", sha });
				continue;
			}
			const name = path.slice(0, slash);
			if (!folders.has(name)) folders.set(name, new Map());
			folders.get(name).set(path.slice(slash + 1), sha);
		}
		for (const [name, inner] of folders) entries.push({ path: name, mode: "040000", type: "tree", sha: saveTree(inner) });
		entries.sort((a, b) => (a.path < b.path ? -1 : 1));
		const sha = sha1(["tree", entries]);
		trees.set(sha, entries);
		return sha;
	}
	function flatten(sha, prefix = "") {
		return trees.get(sha).flatMap((entry) => {
			const path = prefix + entry.path;
			return [{ ...entry, path }, ...(entry.type === "tree" ? flatten(entry.sha, `${path}/`) : [])];
		});
	}
	const blobsOf = (sha) =>
		new Map(
			flatten(sha)
				.filter((entry) => entry.type === "blob")
				.map((entry) => [entry.path, entry.sha]),
		);
	function saveCommit(tree, parents, message) {
		const sha = sha1(["commit", tree, parents, message]);
		commits.set(sha, { tree, parents });
		return sha;
	}
	let head = saveCommit(saveTree(new Map(Object.entries(userFiles).map(([path, text]) => [path, saveBlob(text)]))), [], "初始提交");

	async function api(method, endpoint, body) {
		calls.push({ method, endpoint, body });
		const base = `/repos/${repo}`;
		const route = `${method} ${endpoint.startsWith(base) ? endpoint.slice(base.length) : endpoint}`;
		const ok = (data, status = 200) => ({ status, data });
		if (route === "GET ")
			return ok({
				full_name: repo,
				private: true,
				visibility: "private",
				fork: false,
				archived: false,
				disabled: false,
				default_branch: "main",
				owner: { type: "User" },
			});
		if (route === "GET /branches/main") return ok({ commit: { sha: head, commit: { tree: { sha: commits.get(head).tree } } } });
		const [, kind, sha] = /^GET \/git\/(trees|blobs)\/([0-9a-f]{40})(?:\?recursive=1)?$/.exec(route) ?? [];
		if (kind === "trees") return ok({ sha, truncated: false, tree: route.includes("?") ? flatten(sha) : trees.get(sha) });
		if (kind === "blobs") {
			const bytes = Buffer.from(blobs.get(sha));
			return ok({ sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
		}
		if (route === "POST /git/blobs") return ok({ sha: saveBlob(Buffer.from(body.content, "base64").toString()) }, 201);
		if (route === "POST /git/trees") {
			const files = blobsOf(body.base_tree);
			for (const { path, sha, content } of body.tree) {
				if (sha === null) files.delete(path);
				else files.set(path, content === undefined ? sha : saveBlob(content));
			}
			const tree = saveTree(files);
			return ok({ sha: tree, truncated: false, tree: trees.get(tree) }, 201);
		}
		if (route === "POST /git/commits") return ok({ sha: saveCommit(body.tree, body.parents, body.message) }, 201);
		if (route === "PATCH /git/refs/heads/main") {
			assert.equal(body.force, false, "不得强制更新分支");
			assert.deepEqual(commits.get(body.sha).parents, [head], "新提交必须接在当前提交之后");
			head = body.sha;
			return ok({ object: { sha: head } });
		}
		throw new Error(`未模拟的 GitHub 请求：${route}`);
	}
	return {
		api,
		calls,
		files: () => new Map([...blobsOf(commits.get(head).tree)].map(([path, sha]) => [path, blobs.get(sha)])),
	};
}

/** 找出唯一包含指定文字的信件或任务文件。 */
function fileWith(files, text) {
	const found = [...files].filter(([path, content]) => path.includes("/letters/") && content.includes(text));
	assert.equal(found.length, 1, `应恰有一个文件包含“${text}”，实际为 ${found.length} 个`);
	return { path: found[0][0], content: found[0][1] };
}
const statusOf = (content) => /^- \*\*任务状态\*\*：(.+)$/m.exec(content)?.[1];
const eventsOf = (content) => [...content.matchAll(/^## \d\d:\d\d:\d\d · .+ · (.+)$/gm)].map((match) => match[1]);

test("两台设备的任务经真实服务、快照和渲染推送到模拟 GitHub，状态正确、旧信保留且不写入策略和令牌", async (t) => {
	const { dir, tokens, expires, submit, accept } = await startWorld(t);
	const github = fakeGitHub();
	const backUp = async () => pushBackup({ repo, files: renderBackup(readSnapshot(dir)), api: github.api });

	// 启用任务之前已有固定信箱和按任务分信的信件，并已备份。
	const letter = await accept("desk", "courier", "old-letter", { kind: "message", text: "升级前的固定信箱来信" });
	await accept("laptop", "courier", "old-reply", {
		kind: "step",
		letter,
		parent: letter,
		action: "reply",
		text: "升级前的固定信箱回信",
	});
	await accept("desk", "courier", "old-topic", { kind: "help", topic, title: "旧主题", text: "升级前的主题来信" });
	assert.equal("tasks" in readSnapshot(dir), false);
	assert.equal((await backUp()).committed, true);
	const before = github.files();
	const oldLetters = ["升级前的固定信箱来信", "升级前的主题来信"].map((text) => fileWith(before, text));
	assert.ok(oldLetters[0].content.includes("升级前的固定信箱回信"));

	// 双方开启策略，但还没有任务时，备份中不应出现任务文件。
	const consent = await accept("desk", "tasks", "switch-desk-on", { kind: "policy", send: true, receive: false });
	const grant = await accept("laptop", "tasks", "switch-laptop-on", { kind: "policy", send: false, receive: true });
	await backUp();
	const paths = (files) => [...files.keys()].sort();
	assert.deepEqual(paths(github.files()), paths(before));

	const dispatch = (key, title, text) => accept("desk", "tasks", key, { kind: "dispatch", grant, consent, title, text, expires });
	const followup = (key, task, after, text) => accept("desk", "tasks", key, { kind: "followup", task, after, text, expires });
	const report = (key, kind, task, request, text = "") => accept("laptop", "tasks", key, { kind, task, request, text });

	// 提问后追问，得到结果后再停止。
	const finished = await dispatch("finished", "整理演示资料", "请整理这份虚构资料");
	await report("finished-run-1", "running", finished, finished);
	const question = await report("finished-question", "question", finished, finished, "需要包含附录吗");
	const answer = await followup("finished-answer", finished, question, "需要，请包含附录");
	await report("finished-run-2", "running", finished, answer);
	await backUp();
	assert.equal(statusOf(fileWith(github.files(), "请整理这份虚构资料").content), "执行中");
	await report("finished-result", "result", finished, answer, "虚构资料已整理完成");
	await backUp();
	const resultOnly = fileWith(github.files(), "虚构资料已整理完成");
	assert.equal(statusOf(resultOnly.content), "已返回结果");
	await accept("desk", "tasks", "finished-stop", { kind: "stop", task: finished });

	// 执行中停止。停止后的结果由服务拒收，只接受确认停止。
	const halted = await dispatch("halted", "整理演示资料", "请执行另一项虚构检查");
	await report("halted-run", "running", halted, halted);
	await accept("desk", "tasks", "halted-stop", { kind: "stop", task: halted });
	const late = { kind: "result", task: halted, request: halted, text: "停止后才到的结果" };
	assert.equal((await submit("laptop", "tasks", "halted-late", late)).status, 409);
	await report("halted-stopped", "stopped", halted, halted, "已按要求停止");

	// 最后关闭策略，已有任务仍应保留。
	await accept("laptop", "tasks", "switch-laptop-off", { kind: "policy", send: false, receive: false });

	const snapshot = readSnapshot(dir);
	assert.equal(snapshot.courier.length, 3);
	assert.equal(snapshot.tasks.length, 14);
	const policies = snapshot.tasks.filter((item) => item.data.kind === "policy");
	assert.equal(policies.length, 3, "快照应含策略，后面的检查才有意义");
	const pushed = await pushBackup({ repo, files: renderBackup(snapshot), api: github.api });
	assert.equal(pushed.committed, true);
	assert.equal(pushed.deleted, 0);
	const files = github.files();

	// 已有结果后停止，仍显示已返回结果，正文和停止记录都在。同名任务各有一份文件。
	const finishedFile = fileWith(files, "请整理这份虚构资料");
	assert.equal(finishedFile.path, resultOnly.path);
	assert.equal(statusOf(finishedFile.content), "已返回结果");
	assert.deepEqual(eventsOf(finishedFile.content), [
		"派发任务",
		"开始执行",
		"请求确认",
		"追问",
		"开始执行",
		"返回结果",
		"请求停止",
	]);
	for (const text of ["需要包含附录吗", "需要，请包含附录", "虚构资料已整理完成"]) assert.ok(finishedFile.content.includes(text));
	const haltedFile = fileWith(files, "请执行另一项虚构检查");
	assert.equal(statusOf(haltedFile.content), "已停止");
	assert.deepEqual(eventsOf(haltedFile.content), ["派发任务", "开始执行", "请求停止", "已停止"]);
	assert.deepEqual(paths(files), [...paths(before), finishedFile.path, haltedFile.path].sort());

	// 旧信和用户文件逐字不变。
	for (const { path, content } of oldLetters) assert.equal(files.get(path), content, `旧信有变化：${path}`);
	for (const [path, content] of Object.entries(userFiles)) assert.equal(files.get(path), content, `用户文件有变化：${path}`);

	// 检查推送过的全部请求，不只看最终文件。策略只以摘要形式参与连续性校验，不能出现编号或内容。
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"), { readOnly: true });
	let hashes;
	try {
		hashes = db
			.prepare("SELECT token FROM devices")
			.all()
			.map((row) => row.token);
	} finally {
		db.close();
	}
	assert.equal(hashes.length, 2);
	const sent = JSON.stringify(github.calls);
	assert.ok(sent.includes("虚构资料已整理完成"), "请求记录应包含推送的正文");
	for (const secret of [...Object.values(tokens), ...hashes])
		assert.equal(sent.includes(secret), false, "推送内容含有设备令牌或其哈希");
	for (const { id, key } of policies) assert.equal(sent.includes(id) || sent.includes(key), false, `推送内容含有策略 ${id}`);
	assert.doesNotMatch(sent, /policy|策略|停止后才到的结果/i);

	// 状态标记覆盖全部记录。正式备份入口读取同一份数据时没有变化。
	const state = parseBackupState(files.get("README.md"));
	assert.equal(state.kind, "valid");
	assert.equal(state.state.maxSeq, 17);
	assert.equal(state.state.tasks, true);
	assert.equal((await runBackup({ dir, repo, api: github.api })).committed, false);
});
