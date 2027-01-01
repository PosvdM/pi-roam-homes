import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main as activateMain, activateRetention } from "../services/homes/activate.mjs";
import { gitBlobSha1, MANAGED_MARKER, parseBackupState, pushBackup, renderBackup, runBackup } from "../services/homes/backup.mjs";
import { readRetentionSnapshot } from "../services/homes/retention-backup.mjs";
import { readSnapshot, Store } from "../services/homes/store.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const repo = "tester/homes-backup";
const day = Date.parse("2026-07-01T10:00:00+08:00");
const hour = 60 * 60 * 1000;
const session = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const code = (expected) => (error) => {
	assert.equal(error.code, expected, error.stack);
	return true;
};

function temp(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const dir = mkdtempSync(join(root, ".tmp", "retention-backup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
	return dir;
}

/** 真实的 Homes 数据库，直接写入事件，不经过服务端接口。 */
function library(dir) {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "homes-server.sqlite");
	if (!existsSync(file)) new Store(dir).close();
	let count = 0;
	function edit(fn) {
		const db = new DatabaseSync(file);
		try {
			return fn(db);
		} finally {
			db.close();
		}
	}
	const add = (channel, device, key, data) =>
		edit((db) =>
			Number(
				db
					.prepare(
						"INSERT INTO updates(anchor,channel,device,key,kind,data,session,recipient,topic,letter) VALUES (?,?,?,?,?,?,?,?,?,?)",
					)
					.run(
						randomBytes(16).toString("hex"),
						channel,
						device,
						key,
						data.kind,
						JSON.stringify(data),
						data.session ?? null,
						data.to ?? null,
						data.topic ?? null,
						data.task ?? data.letter ?? null,
					).lastInsertRowid,
			),
		);
	return {
		dir,
		file,
		edit,
		add,
		say(number, text, { device = "desk", title = `对话 ${number}`, at = day } = {}) {
			const entry = ++count;
			const messages = [{ entry, at: at + entry * 1000, role: "user", text }];
			return add("chronicle", device, `page-${randomBytes(8).toString("hex")}`, {
				kind: "page",
				session: session(number),
				conversation: "main",
				title,
				messages,
			});
		},
		mail: (text) =>
			add("courier", "desk", `mail-${randomBytes(8).toString("hex")}`, { kind: "message", at: day, to: "laptop", text }),
		dispatch: (title, text) =>
			add("tasks", "desk", `task-${randomBytes(8).toString("hex")}`, {
				kind: "dispatch",
				to: "laptop",
				at: day,
				grant: "laptop/policy",
				consent: "desk/policy",
				title,
				text,
				expires: day + hour,
			}),
		keep: (number, device = "desk") =>
			add("retention", device, `p-${session(number)}`, { kind: "permanent", session: session(number) }),
		forget(number, device = "desk") {
			edit((db) => {
				db.prepare("INSERT OR IGNORE INTO forgotten VALUES (?,?)").run(device, session(number));
				db.prepare("UPDATE updates SET data=NULL WHERE device=? AND session=? AND kind='page'").run(device, session(number));
			});
			return add("chronicle", device, `forget-${session(number)}`, { kind: "forget", session: session(number) });
		},
		/** 切换后的读取方式。经过一次 JSON 转换，与管道传输相同。 */
		read: () =>
			edit((db) => {
				db.exec("BEGIN");
				return JSON.parse(JSON.stringify(readRetentionSnapshot(db)));
			}),
		dump: () =>
			edit((db) => [db.prepare("PRAGMA user_version").get().user_version, db.prepare("SELECT * FROM updates ORDER BY seq").all()]),
	};
}

/** 在内存中模拟备份用到的 GitHub 接口，其他请求一律报错。 */
function github(initial = { ".gitkeep": "" }) {
	const blobs = new Map();
	const trees = new Map();
	const commits = new Map();
	const calls = [];
	const sha1 = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
	const saveBlob = (text) => {
		const sha = gitBlobSha1(text);
		blobs.set(sha, text);
		return sha;
	};
	const saveTree = (files) => {
		const sha = sha1([...files].sort());
		trees.set(sha, files);
		return sha;
	};
	const saveCommit = (tree, parents) => {
		const sha = sha1([tree, parents, commits.size]);
		commits.set(sha, { tree, parents });
		return sha;
	};
	const list = (files) => [...files].map(([path, sha]) => ({ path, sha, type: "blob", mode: "100644" }));
	let head = saveCommit(saveTree(new Map(Object.entries(initial).map(([path, text]) => [path, saveBlob(text)]))), []);

	async function api(method, endpoint, body) {
		calls.push({ method, endpoint, body });
		const path = endpoint.slice(`/repos/${repo}`.length);
		const ok = (data, status = 200) => ({ status, data });
		if (method === "GET" && path === "")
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
		if (method === "GET" && path === "/branches/main")
			return ok({ commit: { sha: head, commit: { tree: { sha: commits.get(head).tree } } } });
		const [, kind, sha] = /^\/git\/(trees|blobs)\/([0-9a-f]{40})/.exec(path) ?? [];
		if (method === "GET" && kind === "trees") return ok({ sha, truncated: false, tree: list(trees.get(sha)) });
		if (method === "GET" && kind === "blobs")
			return ok({ sha, encoding: "base64", content: Buffer.from(blobs.get(sha)).toString("base64") });
		if (method === "POST" && path === "/git/trees") {
			const files = new Map(trees.get(body.base_tree));
			for (const item of body.tree) {
				if (item.sha === null) files.delete(item.path);
				else files.set(item.path, item.sha ?? saveBlob(item.content));
			}
			const tree = saveTree(files);
			return ok({ sha: tree, truncated: false, tree: list(files).filter((item) => !item.path.includes("/")) }, 201);
		}
		if (method === "POST" && path === "/git/commits") return ok({ sha: saveCommit(body.tree, body.parents) }, 201);
		if (method === "PATCH" && path === "/git/refs/heads/main") {
			assert.equal(body.force, false);
			head = body.sha;
			return ok({});
		}
		throw new Error(`未预期的请求：${method} ${path}`);
	}
	return {
		api,
		calls,
		push: (snapshot) => pushBackup({ repo, files: renderBackup(snapshot), api }),
		files: () => new Map([...trees.get(commits.get(head).tree)].map(([path, sha]) => [path, blobs.get(sha)])),
		text: () => [...trees.get(commits.get(head).tree).values()].map((sha) => blobs.get(sha)).join("\n"),
		state: () => parseBackupState(blobs.get(trees.get(commits.get(head).tree).get("README.md"))).state,
		commits: () => commits.size,
		/** 推送被拒时不能发出任何写入请求。 */
		async refuses(snapshot, expected) {
			const before = calls.length;
			await assert.rejects(this.push(snapshot), code(expected));
			assert.ok(calls.slice(before).every(({ method }) => method === "GET"));
		},
	};
}

/** 旧规则下已有一次备份，然后用仓库里的 README 切换。 */
async function upgraded(t, prepare) {
	const base = temp(t);
	const homes = library(join(base, "server"));
	const hub = github();
	prepare(homes);
	await hub.push(readSnapshot(homes.dir));
	const readme = join(base, "README.md");
	writeFileSync(readme, hub.files().get("README.md"));
	return { base, homes, hub, readme, activate: () => activateRetention({ dir: homes.dir, readme }) };
}
function fresh(t) {
	const homes = library(join(temp(t), "server"));
	return { homes, hub: github(), activate: () => activateRetention({ dir: homes.dir, empty: true }) };
}

test("切换后保留旧备份，活跃对话不导出，永久收录后导出全部及后续内容", async (t) => {
	const { homes, hub, activate } = await upgraded(t, (homes) => {
		homes.say(1, "旧对话一");
		homes.say(2, "旧对话二", { at: day - 48 * hour });
		// con 是 Windows 保留名，目录名另行生成。
		homes.say(4, "旧对话四", { device: "con" });
		homes.mail("旧信件");
		homes.dispatch("旧任务", "旧任务正文");
	});
	const before = hub.files();
	const late = homes.say(1, "备份之后的活跃正文", { title: "活跃新标题" });
	homes.say(3, "从未备份的活跃正文", { device: "laptop", title: "活跃会话标题" });
	const { seq, freeze } = activate();
	assert.deepEqual([freeze, seq], [late - 1, late + 2]);

	// 活跃对话的正文、标题和会话编号都不进入快照。
	const piped = JSON.stringify(homes.read());
	for (const secret of ["活跃正文", "活跃新标题", "活跃会话标题", session(3), '"laptop/page'])
		assert.ok(!piped.includes(secret), secret);

	// 首次推送只改根索引的状态行，旧文件和各级索引逐字节不变。
	const first = await hub.push(homes.read());
	assert.deepEqual([first.committed, first.uploaded, first.deleted], [true, 1, 0]);
	const after = hub.files();
	assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
	const body = (text) => text.split("\n").slice(2).join("\n");
	for (const [path, text] of before)
		assert.equal(path === "README.md" ? body(after.get(path)) : after.get(path), path === "README.md" ? body(text) : text);
	assert.equal(hub.state().v, 2);
	assert.equal(hub.state().maxSeq, seq);

	// 只增加活跃对话时不产生提交。
	homes.say(1, "又一条活跃正文", { title: "活跃新标题" });
	const commits = hub.commits();
	assert.equal((await hub.push(homes.read())).committed, false);
	assert.equal(hub.commits(), commits);
	assert.equal(hub.state().maxSeq, seq);

	// 信件和任务不受影响。
	homes.mail("新信件");
	homes.dispatch("新任务", "新任务正文");
	assert.equal((await hub.push(homes.read())).committed, true);
	assert.match(hub.text(), /新信件/);
	assert.match(hub.text(), /新任务正文/);
	assert.doesNotMatch(hub.text(), /活跃/);

	homes.keep(1);
	await hub.push(homes.read());
	assert.match(hub.text(), /备份之后的活跃正文/);
	assert.match(hub.text(), /又一条活跃正文/);
	assert.match(hub.text(), /活跃新标题/);
	assert.doesNotMatch(hub.text(), /从未备份的活跃正文/);
	homes.say(1, "永久收录后继续聊", { title: "活跃新标题" });
	assert.equal((await hub.push(homes.read())).committed, true);
	assert.match(hub.text(), /永久收录后继续聊/);
	assert.match(hub.text(), /旧对话二/);
	assert.equal((await hub.push(homes.read())).committed, false);
});

test("从未备份的库以空基线切换，只有活跃对话时也写入防覆盖标记", async (t) => {
	const { homes, hub, activate } = fresh(t);
	homes.say(1, "活跃正文");
	assert.deepEqual(activate(), { seq: 2, freeze: 0 });
	const result = await hub.push(homes.read());
	assert.deepEqual([result.committed, result.total], [true, 1]);
	assert.doesNotMatch(JSON.stringify(hub.calls), /活跃正文/);
	assert.deepEqual([hub.state().v, hub.state().cutover.freeze], [2, 0]);

	// 内容同样为空的另一套库不能接管该仓库。
	const other = fresh(t);
	other.homes.say(1, "另一套库");
	other.activate();
	other.homes.keep(1);
	await hub.refuses(other.homes.read(), "SOURCE_MISMATCH");

	homes.keep(1);
	await hub.push(homes.read());
	assert.match(hub.text(), /活跃正文/);

	// 没有任何记录的新库也可以切换。
	const blank = fresh(t);
	assert.deepEqual(blank.activate(), { seq: 1, freeze: 0 });
	assert.equal((await blank.hub.push(blank.homes.read())).committed, true);
	assert.equal(blank.hub.state().maxSeq, 1);
});

test("首次推送要求远端与切换前的备份一致", async (t) => {
	const { homes, hub, activate } = await upgraded(t, (homes) => homes.say(1, "旧对话"));
	const copy = library(join(temp(t), "copy"));
	cpSync(homes.file, copy.file);
	activate();

	await github().refuses(homes.read(), "CUTOVER_MISMATCH");
	await github({ "README.md": `${MANAGED_MARKER}\n# 没有状态标记\n` }).refuses(homes.read(), "CUTOVER_MISMATCH");

	// 切换后，旧版备份又用旧库副本推进了仓库。
	copy.say(1, "副本中的新内容");
	await hub.push(readSnapshot(copy.dir));
	await hub.refuses(homes.read(), "CUTOVER_MISMATCH");

	const empty = fresh(t);
	empty.activate();
	await hub.refuses(empty.homes.read(), "CUTOVER_MISMATCH");
	// 根索引缺失，但仓库里仍有其他来源的备份。
	await github({ "2026/07/01/desk/old.md": `${MANAGED_MARKER}\n# 旧备份\n` }).refuses(empty.homes.read(), "CUTOVER_MISMATCH");
	// 用户自己的文件不影响写入，也不会改动。
	const own = github({ "2026/plan.md": "# 计划\n" });
	assert.equal((await own.push(empty.homes.read())).committed, true);
	assert.equal(own.files().get("2026/plan.md"), "# 计划\n");
});

test("已初始化但没有记录的备份仓库可用其 README 切换", async (t) => {
	const { homes, hub, activate } = await upgraded(t, () => {});
	homes.say(1, "活跃正文");
	assert.equal(activate().freeze, 0);
	assert.equal((await hub.push(homes.read())).committed, true);
	assert.equal(hub.state().v, 2);
});

test("切换拒绝无效的 README、不符的历史、运行中的服务和重复操作，且不改动数据库", async (t) => {
	const { base, homes, hub, readme } = await upgraded(t, (homes) => {
		homes.say(1, "旧对话一");
		homes.say(2, "旧对话二");
	});
	homes.say(3, "活跃对话");
	const { dir } = homes;
	const before = homes.dump();
	const text = hub.files().get("README.md");
	const refuse = (options, expected) => {
		assert.throws(() => activateRetention({ dir, ...options }), code(expected));
		assert.deepEqual(homes.dump(), before);
	};
	const edited = (change) => {
		const path = join(base, "edited.md");
		writeFileSync(path, change(text));
		return { readme: path };
	};

	refuse({}, "INVALID_ARGS");
	refuse({ readme, empty: true }, "INVALID_ARGS");
	refuse({ readme: "https://example.invalid/README.md" }, "INVALID_ARGS");
	refuse({ readme: base }, "ACTIVATION_REFUSED");
	refuse({ readme: join(base, "missing.md") }, "README_UNREADABLE");
	refuse(
		edited(() => "# 普通文件\n"),
		"INVALID_README",
	);
	refuse(
		edited((text) => text.replace('"v":1', '"v":1,"note":1')),
		"INVALID_README",
	);
	refuse(
		edited((text) => text.replace(/,"tip":\{[^}]*\}/, "")),
		"INVALID_README",
	);
	refuse(
		edited((text) => `\uFEFF${text}`),
		"INVALID_README",
	);
	// 填大序号会导出活跃对话，填小会丢失旧备份。
	for (const seq of [1, 3, 99])
		refuse(
			edited((text) => text.replace('"maxSeq":2', `"maxSeq":${seq}`)),
			"HISTORY_MISMATCH",
		);
	refuse(
		edited((text) => text.replace(/"anchors":\["[0-9a-f]{16}"/, '"anchors":["0123456789abcdef"')),
		"HISTORY_MISMATCH",
	);
	const other = await upgraded(t, (homes) => {
		homes.say(1, "其他库一");
		homes.say(2, "其他库二");
	});
	refuse({ readme: other.readme }, "HISTORY_MISMATCH");

	// 服务一直打开着数据库，即使空闲也能发现。
	const running = new Store(dir);
	assert.throws(() => activateRetention({ dir, readme }), code("DATABASE_BUSY"));
	running.close();
	assert.deepEqual(homes.dump(), before);

	const missing = join(base, "missing");
	mkdirSync(missing);
	assert.throws(() => activateRetention({ dir: missing, empty: true }), code("DATABASE_NOT_FOUND"));
	assert.equal(existsSync(join(missing, "homes-server.sqlite")), false);

	// Windows 上检出的文件可能使用 CRLF。
	activateRetention({ dir, ...edited((text) => text.replaceAll("\n", "\r\n")) });
	const active = homes.dump();
	assert.equal(active[0], 3);
	assert.equal(active[1].filter(({ channel }) => channel === "cutover").length, 1);
	assert.throws(() => activateRetention({ dir, readme }), code("ALREADY_ACTIVE"));
	assert.throws(() => activateRetention({ dir, empty: true }), code("ALREADY_ACTIVE"));
	assert.deepEqual(homes.dump(), active);
	await hub.push(homes.read());
	writeFileSync(readme, hub.files().get("README.md"));
	assert.throws(() => activateRetention({ dir: other.homes.dir, readme }), code("INVALID_README"));
});

test("切换命令校验参数，只输出序号和固定提示", async (t) => {
	const { homes, readme } = await upgraded(t, (homes) => homes.say(1, "旧对话", { title: "私密标题" }));
	const run = (...args) => {
		const lines = [];
		const status = activateMain(args, { stdout: (line) => lines.push(line), stderr: (line) => lines.push(line) });
		return [status, lines.join("\n")];
	};
	for (const args of [
		[],
		[homes.dir],
		[homes.dir, "--readme"],
		[homes.dir, "--empty", readme],
		[homes.dir, "--readme", readme, "x"],
	])
		assert.match(run(...args).join(), /^1,用法/);
	assert.match(run(homes.dir, "--readme", readme).join(), /^0,已切换（序号 2）。切换前已备份到序号 1/);
	assert.match(run(homes.dir, "--readme", readme).join(), /^1,该数据库已经切换/);
	assert.doesNotMatch(run(homes.dir, "--readme", readme).join(), /私密|desk/);
});

test("禁录优先于永久收录和旧备份，仓库中的当前文件随之清理", async (t) => {
	const { homes, hub, activate } = await upgraded(t, (homes) => {
		homes.say(1, "保留的旧对话");
		homes.say(2, "最后一次备份的对话", { device: "laptop" });
	});
	// 最后一次备份对应的正文已经清除，仍能用事件编号核对。
	homes.forget(2, "laptop");
	activate();
	await hub.push(homes.read());
	assert.doesNotMatch(hub.text(), /最后一次备份的对话/);
	assert.match(hub.text(), /保留的旧对话/);

	homes.say(3, "先收录后禁录");
	homes.keep(3);
	await hub.push(homes.read());
	assert.match(hub.text(), /先收录后禁录/);
	homes.forget(3);
	assert.doesNotMatch(JSON.stringify(homes.read()), /先收录后禁录/);
	await hub.push(homes.read());
	assert.doesNotMatch(hub.text(), /先收录后禁录/);

	homes.say(4, "活跃时禁录");
	homes.forget(4);
	// 禁录会推进远端序号，防止还原旧库后重新导出。
	assert.equal((await hub.push(homes.read())).committed, true);
	assert.equal(hub.state().maxSeq, homes.read().retention.events.at(-1).seq);
});

test("永久收录的同名会话各自成文件，凭据仍然过滤，其他设备的同号会话不受影响", async (t) => {
	const { homes, hub, activate } = fresh(t);
	activate();
	homes.say(1, "甲的内容", { title: "同名" });
	homes.say(2, "乙的内容", { title: "同名" });
	homes.say(2, "api_key: sk-1234567890abcdef123456", { title: "同名" });
	homes.say(1, "另一台设备的活跃内容", { device: "laptop", title: "同名" });
	homes.keep(1);
	homes.keep(2);
	await hub.push(homes.read());
	const paths = [...hub.files().keys()].filter((path) => path.startsWith("2026/07/01/desk/"));
	assert.equal(paths.length, 2);
	assert.match(hub.text(), /甲的内容/);
	assert.match(hub.text(), /乙的内容/);
	assert.doesNotMatch(hub.text(), /sk-1234567890|另一台设备/);
});

test("快照缺少或多出内容时中止，不会当作旧快照备份", async (t) => {
	const { homes, hub, activate } = await upgraded(t, (homes) => {
		homes.say(1, "旧对话");
		homes.mail("信件");
		homes.dispatch("任务", "任务正文");
	});
	homes.say(1, "活跃正文");
	activate();
	homes.keep(1);
	const change = (fn) => {
		const snapshot = homes.read();
		fn(snapshot);
		assert.throws(() => renderBackup(snapshot), code("INVALID_RETENTION"));
	};
	change((snapshot) => delete snapshot.retention);
	change((snapshot) => delete snapshot.tasks);
	change((snapshot) => delete snapshot.chronicle);
	change((snapshot) => snapshot.chronicle.shift());
	change((snapshot) => snapshot.chronicle.pop());
	change((snapshot) => snapshot.courier.pop());
	change((snapshot) => snapshot.courier.push(snapshot.courier[0]));
	change((snapshot) => {
		snapshot.retention = null;
	});
	change((snapshot) => {
		snapshot.retention.permanent = [];
	});
	change((snapshot) => snapshot.retention.events.splice(1, 1));
	change((snapshot) => {
		snapshot.retention.cutover.freeze = 4;
	});

	const files = renderBackup(homes.read());
	await assert.rejects(pushBackup({ repo, files: new Map(files), api: hub.api }), code("INVALID_LOCAL_STATE"));
	// runBackup 原样传递快照。
	const result = await runBackup({ dir: homes.dir, repo, api: hub.api, readSnapshot: () => homes.read() });
	assert.equal(result.committed, true);
});

test("切换后拒绝未切换的副本、还原的旧库和分叉", async (t) => {
	const { base, homes, hub, activate } = await upgraded(t, (homes) => homes.say(1, "旧对话"));
	const copy = (name) => {
		const next = library(join(base, name));
		cpSync(homes.file, next.file);
		return next;
	};
	const before = copy("before");
	activate();
	const restored = copy("restored");
	homes.say(2, "内容");
	homes.keep(2);
	await hub.push(homes.read());

	before.say(1, "很多新内容");
	for (let index = 0; index < 5; index++) before.say(5, `第 ${index} 条`);
	await hub.refuses(readSnapshot(before.dir), "RETENTION_REQUIRED");
	await hub.refuses(restored.read(), "STALE_SNAPSHOT");
	restored.say(2, "内容");
	restored.keep(2);
	await hub.refuses(restored.read(), "SOURCE_MISMATCH");
	restored.say(2, "分叉后继续");
	await hub.refuses(restored.read(), "SOURCE_MISMATCH");

	// 用旧库副本再切换一次，也不能覆盖原来的历史。
	const again = library(join(base, "before"));
	activateRetention({ dir: again.dir, readme: join(base, "README.md") });
	await hub.refuses(again.read(), "SOURCE_MISMATCH");
});

test("数据库中的切换或永久收录记录无效时拒绝读取", (t) => {
	const check = (change) => {
		const { homes, activate } = fresh(t);
		homes.say(1, "对话");
		homes.mail("信件");
		activate();
		homes.keep(1);
		homes.read();
		change(homes);
		assert.throws(() => homes.read(), code("INVALID_CUTOVER"));
	};
	const sql = (text) => (homes) => homes.edit((db) => db.exec(text));
	check(sql("PRAGMA user_version=2"));
	check(sql("DELETE FROM updates WHERE channel='cutover'"));
	check((homes) => homes.add("cutover", "@server", "v2", { kind: "cutover", freeze: 0, tip: null }));
	check(sql(`UPDATE updates SET data='{"kind":"cutover","freeze":1,"tip":null}' WHERE channel='cutover'`));
	check(sql(`UPDATE updates SET data='{"kind":"cutover","freeze":9,"tip":null}' WHERE channel='cutover'`));
	check(
		sql(
			`UPDATE updates SET data='{"kind":"cutover","freeze":1,"tip":{"e":"0123456789abcdef","u":"0123456789abcdef"}}' WHERE channel='cutover'`,
		),
	);
	check(sql("UPDATE updates SET seq=-1 WHERE channel='retention'"));
	check(sql("UPDATE updates SET key='other' WHERE channel='retention'"));
	check(sql("UPDATE updates SET data='{}' WHERE channel='retention'"));
	check(sql("UPDATE updates SET data=NULL WHERE channel='courier'"));
	check((homes) => homes.add("unknown", "desk", "x", { kind: "x" }));

	const { homes, activate } = fresh(t);
	activate();
	homes.edit((db) => assert.throws(() => readRetentionSnapshot(db), /事务/));
});
