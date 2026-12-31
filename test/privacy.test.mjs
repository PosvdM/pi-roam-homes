import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { Library } from "../packages/chronicle/library.ts";
import { directory, init, load, pair } from "../packages/core/config.ts";
import { Codec, digest, identity } from "../packages/core/device.ts";
import { github } from "../packages/core/github.ts";
import { sessionOf } from "../packages/core/session.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";

const session = "abcdef00-1234-7777-8888-abcdef123456";
const demo = "远处的雪山在下雨";
const conversation = "a";
const dirs = [];
after(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});
async function place() {
	const dir = await mkdtemp(join(tmpdir(), "homes-privacy-"));
	dirs.push(dir);
	return dir;
}
function page(entry, text) {
	return { conversation, through: entry, after: entry - 1, messages: [{ entry, at: Date.now(), role: "user", text }] };
}

test("新装和错配时不读取其他实例配置；配对、公钥固定与撤销", async () => {
	const root = await place();
	const dir = join(root, "a");
	const archive = init("chronicle", dir, "north", { folder: root });
	const b = identity("south", archive.secret);
	const payload = new Codec("chronicle", b).seal({ demo });
	assert.equal(load("chronicle", join(root, "none")), undefined);
	assert.throws(() => load("chronicle", dir).codec.open(payload));
	pair("chronicle", dir, "south", b.trusted.south);
	assert.throws(() => pair("chronicle", dir, "south", identity("south").trusted.south));
	const codec = load("chronicle", dir).codec;
	assert.deepEqual(codec.open(payload), { device: "south", data: { demo } });
	assert.ok(!payload.includes(Buffer.from(demo)));
	assert.throws(() => new Codec("courier", b).open(payload));
	assert.throws(() => new Codec("chronicle", { ...b, secret: identity("other").secret }).open(payload));
	assert.throws(() => codec.open(new Codec("chronicle", identity("south", archive.secret)).seal({ demo })));
	payload[20] ^= 1;
	assert.throws(() => codec.open(payload));
	payload[20] ^= 1;
	pair("chronicle", dir, "south");
	assert.throws(() => load("chronicle", dir).codec.open(payload));
});

test("两个独立包的命令行不会输出密钥，初始化不覆盖旧设备", async () => {
	const home = await place();
	const data = join(home, "data");
	await mkdir(data);
	for (const service of ["chronicle", "courier"]) {
		const cmd = (...args) =>
			execFileSync(process.execPath, [resolve("dist", service, "setup.mjs"), ...args], {
				encoding: "utf8",
				env: { ...process.env, HOME: home, USERPROFILE: home },
				stdio: "pipe",
			});
		const output = cmd("init", data, "desk", `file:${home}`);
		const dir = directory(service, data, home);
		const cfg = load(service, dir).config;
		const secret = (await readFile(join(dir, "recovery.key"), "utf8")).trim();
		assert.equal(secret, cfg.secret);
		assert.ok(!output.includes(secret) && !output.includes(cfg.signingKey));
		assert.throws(() => cmd("init", data, "other", `file:${home}`));
		const pub = identity("remote").trusted.remote;
		cmd("trust", data, "remote", pub);
		assert.ok(cmd("info", data).includes(pub));
		cmd("revoke", data, "remote");
		assert.ok(!cmd("info", data).includes(pub));
	}
});

test("授权边界按编号判断，凭据整条跳过，暂停和检索独立，禁录跨重启保持", async (t) => {
	const folder = await place();
	const dir = join(folder, "local");
	init("chronicle", dir, "here", { folder });
	let library = new Library(load("chronicle", dir));
	t.after(() => library.close());
	const find = () => library.search({ query: "雪山" }, session).messages;
	assert.equal(library.append(session, page(1, demo)), null);
	assert.throws(find);
	library.grant({ session, archive: "new", read: true }, 5);
	assert.equal(library.append(session, page(4, demo)), null);
	for (const [offset, content] of [
		demo,
		"密码是123456",
		"token: super-secret",
		"-----BEGIN PRIVATE KEY-----",
		"ghp_00000000000000000000000",
	].entries())
		library.append(session, page(6 + offset, content));
	assert.equal(find().length, 1);
	assert.equal(library.status().filtered, 4);
	assert.equal(library.search({ query: "", from: 0 }).messages.length, 1);
	library.grant({ session, archive: "off", read: true });
	assert.equal(library.cursor(session, conversation), null);
	assert.equal(find().length, 1);
	await library.journal.sync();
	await library.close();
	const db = await readFile(join(dir, "local.sqlite"));
	assert.ok(!db.includes(Buffer.from(demo)));
	for (const file of await readdir(join(folder, "chronicle"))) {
		const content = await readFile(join(folder, "chronicle", file));
		assert.ok(!content.includes(Buffer.from(session)) && !content.includes(Buffer.from(demo)));
	}
	library = new Library(load("chronicle", dir));
	await library.journal.start(0);
	assert.equal(find().length, 1);
	library.forget(session);
	await library.close();
	library = new Library(load("chronicle", dir));
	await library.journal.start(0);
	assert.throws(find);
	assert.throws(() => library.grant({ session, archive: "all", read: true }));
	assert.deepEqual(library.search({ query: "雪山" }).messages, []);
});

test("远端暂时缺块时不提前显示旧消息；乱序禁录、错误签名不污染索引", async (t) => {
	const dir = await place();
	const author = identity("author");
	const writer = new Codec("chronicle", author);
	const peer = identity("peer", author.secret);
	peer.trusted.author = author.trusted.author;
	const wrong = new Codec("chronicle", identity("author", author.secret));
	const event = { kind: "page", session, conversation, messages: page(1, demo).messages };
	const blobs = new Map(
		[writer.seal(event), wrong.seal(event), writer.seal({ kind: "forget", session })].map((bytes) => [digest(bytes), bytes]),
	);
	let offline = true;
	const ids = Array.from(blobs.keys());
	const remote = {
		list: async () => ids,
		get: async (id) => {
			if (offline && id === ids[2]) throw new Error();
			return blobs.get(id);
		},
	};
	const library = new Library({ codec: new Codec("chronicle", peer), dir, remote });
	t.after(() => library.close());
	await library.journal.sync();
	assert.deepEqual(library.search({ query: "雪山" }).messages, []);
	offline = false;
	await library.journal.sync();
	assert.match(library.status().problem, /未通过验证/);
	assert.deepEqual(library.search({ query: "雪山" }).messages, []);
});

test("交接只接受指定双方的签名，乱序抵达仍须三步确认，第三台不能冒领", async (t) => {
	const dir = await place();
	const a = identity("a");
	const b = identity("b", a.secret);
	const c = identity("c", a.secret);
	Object.assign(a.trusted, b.trusted, c.trusted);
	const [sender, receiver, other] = [a, b, c].map((i) => new Codec("courier", i));
	const id = "a/test";
	const checklist = { authorization: "批准", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
	let parent = "0".repeat(64);
	const step = (from, action) => from.seal({ id, parent, step: { action, from: from.device, at: 100, text: "同意", checklist } });
	const packets = new Map();
	function queue(bytes) {
		packets.set(digest(bytes), bytes);
	}
	const remote = {
		list: async () => Array.from(packets.keys()),
		get: async (key) => packets.get(key),
		put: async (_, bytes) => queue(bytes),
	};
	const box = new Mailbox({ codec: sender, dir, remote }, ["b", "c"]);
	t.after(() => box.journal.close());
	queue(step(other, "ready"));
	queue(step(other, "take"));
	queue(step(receiver, "take"));
	const item = box.send({ key: "test", kind: "handoff", to: "b", text: "申请接管", checklist });
	assert.equal(item.id, id);
	await box.journal.sync();
	assert.equal(box.list({ id }).letters[0].state, "sent");
	parent = box.journal.db.prepare("SELECT id FROM blocks ORDER BY rowid LIMIT 1").get().id;
	queue(step(receiver, "ready"));
	await box.journal.sync();
	assert.equal(box.list({ id }).letters[0].state, "ready");
	box.respond({ id, action: "cancel", text: "原机继续处理" });
	assert.throws(() => box.respond({ id, action: "release", text: "停止", checklist }));
	assert.equal(box.list({ id }).letters[0].state, "cancelled");
});

test("设置页只接受 UUID 和带工作区路径的链接", () => {
	assert.equal(sessionOf(`https://example.test/x/w/${session}/${session.toUpperCase()}?t=1`), session);
	assert.equal(sessionOf(`https://example.test/${session}`), undefined);
	assert.equal(sessionOf("请查历史"), undefined);
});

test("常用英文、分支名和类型声明正常收发，JSON 凭据不归档也不发信", async (t) => {
	const chron = await place(),
		cour = await place();
	const a = identity("desk"),
		b = identity("peer", a.secret);
	Object.assign(a.trusted, b.trusted);
	const library = new Library({ dir: chron, codec: new Codec("chronicle", a), remote: {} });
	const box = new Mailbox({ dir: cour, codec: new Codec("courier", a), remote: {} }, ["peer"]);
	t.after(async () => {
		await library.close();
		await box.journal.close();
	});
	library.grant({ session, archive: "all", read: true });
	const normal = [
		"basic functionality works",
		"basic settings",
		"密码是什么？",
		"密钥：无，不传密钥",
		"令牌：已撤销",
		"password = null",
		"desk-office-linux",
		"task-migration-01",
		"task-management-system",
		"disk-encryption-setup",
		"{ token: string }",
	];
	const examples = [
		...normal,
		'{"password":"sample-value"}',
		'{"api_key":"sample-value"}',
		"Basic dXNlcjpwYXNz",
		"Authorization: Bearer abcdefghijk",
	];
	for (const [i, text] of examples.entries()) {
		library.append(session, page(i + 1, text));
		const send = () => box.send({ kind: "message", key: String(i), to: "peer", text });
		if (i < normal.length) assert.equal(send().text, text);
		else assert.throws(send);
	}
	assert.throws(() =>
		box.send({
			kind: "handoff",
			key: "test",
			to: "peer",
			text: demo,
			checklist: { authorization: demo, revision: "x", files: '{"password":"sample-value"}', progress: demo, changes: demo },
		}),
	);
	assert.deepEqual(
		library
			.search({ query: "", from: 0, limit: 30 })
			.messages.map((row) => row.text)
			.sort(),
		normal.sort(),
	);
});
test("禁录标记下载后立即生效，不等其他分块；离线重启也不恢复原文", async (t) => {
	const dir = await place();
	const a = identity("desk");
	const b = identity("peer", a.secret);
	Object.assign(b.trusted, a.trusted);
	const writer = new Codec("chronicle", a);
	const blobs = new Map();
	function add(data) {
		const bytes = writer.seal(data);
		blobs.set(digest(bytes), bytes);
	}
	add({ kind: "page", session, conversation, messages: page(1, demo).messages });
	const remote = {
		list: async () => Array.from(blobs.keys()),
		get: async (id) => {
			const bytes = blobs.get(id);
			if (!bytes) throw new Error("unavailable");
			return bytes;
		},
	};
	const setup = { dir, remote, codec: new Codec("chronicle", b) };
	let library = new Library(setup);
	t.after(() => library.close());
	const read = () => library.search({ query: "雪山" }).messages.length;
	await library.journal.sync();
	assert.equal(read(), 1);
	const when = library.status().lastSync;
	blobs.set("unrelated", null);
	add({ kind: "forget", session });
	await library.journal.sync();
	assert.equal(library.status().status, "error");
	assert.equal(read(), 0);
	await library.close();
	library = new Library(setup);
	await library.journal.start(0);
	assert.equal(read(), 0);
	assert.equal(library.status().lastSync, when);
});
test("交接放行后，接收方复核失败可以退回，不能再接管", async (t) => {
	const a = identity("desk");
	const b = identity("peer", a.secret);
	Object.assign(b.trusted, a.trusted);
	Object.assign(a.trusted, b.trusted);
	const blobs = new Map();
	const remote = {
		list: async () => Array.from(blobs.keys()),
		get: async (id) => blobs.get(id),
		put: async (id, bytes) => blobs.set(id, bytes),
	};
	const first = new Mailbox({ dir: await place(), codec: new Codec("courier", a), remote }, ["peer"]);
	const second = new Mailbox({ dir: await place(), codec: new Codec("courier", b), remote }, ["desk"]);
	t.after(async () => {
		await first.journal.close();
		await second.journal.close();
	});
	const checklist = { authorization: demo, revision: "v1", progress: "OK", changes: "无", files: "fixture" };
	const { id } = first.send({ kind: "handoff", to: "peer", key: "attempt", text: demo, checklist });
	const respond = (who, action) => who.respond({ id, action, checklist, text: "缺少演示文件" });
	const sync = async (x, y) => {
		await x.journal.sync();
		await y.journal.sync();
	};
	await sync(first, second);
	second.configure({ session, notify: true });
	assert.equal(second.notice(), undefined);
	respond(second, "ready");
	await sync(second, first);
	respond(first, "release");
	await sync(first, second);
	assert.ok(second.notice());
	assert.throws(() => respond(first, "return"));
	assert.equal(respond(second, "return").state, "returned");
	assert.throws(() => respond(second, "take"));
	await sync(second, first);
	assert.equal(first.list({ id }).letters[0].state, "returned");
});
test("一轮下载连续故障不超过三次，不把底层错误回显到界面", async (t) => {
	let calls = 0;
	const remote = {
		list: async () => Array.from({ length: 300 }, (_, i) => String(i)),
		get: async () => {
			calls++;
			throw new Error("dangerous data");
		},
	};
	const library = new Library({ dir: await place(), remote, codec: new Codec("chronicle", identity("desk")) });
	t.after(() => library.close());
	await library.journal.sync();
	assert.ok(calls > 0 && calls <= 3, `实际下载次数 ${calls}`);
	assert.doesNotMatch(library.status().problem, /dangerous data/);
});

test("撤销后能正常同步，旧消息不再显示，重启不会重复下载，换错公钥失败", async (t) => {
	const root = await place(),
		dir = join(root, "recipient");
	const desk = init("chronicle", dir, "desk", { folder: root });
	const laptop = identity("laptop", desk.secret);
	const codec = new Codec("chronicle", laptop);
	const blobs = new Map();
	function add() {
		const bytes = codec.seal({ kind: "page", session, conversation, messages: page(1, demo).messages });
		blobs.set(digest(bytes), bytes);
	}
	let gets = 0;
	const open = () =>
		new Library({
			...load("chronicle", dir),
			remote: {
				list: async () => [...blobs.keys()],
				get: async (id) => {
					gets++;
					return blobs.get(id);
				},
			},
		});
	add();
	let library = open();
	t.after(() => library.close());
	for (let i = 0; i < 2; i++) {
		await library.journal.sync();
		assert.equal(library.status().status, "error");
		assert.equal(library.search({ query: "雪山" }).messages.length, 0);
		await library.close();
		if (i === 1) pair("chronicle", dir, "laptop", laptop.trusted.laptop);
		library = open();
	}
	assert.equal(gets, 1);
	await library.journal.sync();
	assert.equal(library.search({ query: "雪山" }).messages.length, 1);
	await library.close();
	pair("chronicle", dir, "laptop");
	assert.throws(() => pair("chronicle", dir, "laptop", identity("laptop").trusted.laptop));
	add();
	for (let i = 0; i < 2; i++) {
		library = open();
		await library.journal.start(0);
		await library.journal.sync();
		assert.equal(library.status().status, "ready");
		assert.deepEqual(library.search({ query: "雪山" }).messages, []);
		await library.close();
	}
	assert.equal(gets, 3);
});
test("传输层发现损坏文件不会卡住有效密文", async (t) => {
	const root = await place(),
		dir = join(root, "reader");
	const writer = identity("author");
	init("chronicle", dir, "reader", { folder: root }, writer.secret);
	pair("chronicle", dir, "author", writer.trusted.author);
	const setup = load("chronicle", dir);
	const bytes = new Codec("chronicle", writer).seal({ kind: "page", session, conversation, messages: page(1, demo).messages });
	await setup.remote.list();
	await setup.remote.put(digest(bytes), bytes);
	await writeFile(join(root, "chronicle", "0".repeat(64)), Buffer.from("invalid"));
	const library = new Library(setup);
	t.after(() => library.close());
	await library.journal.sync();
	assert.match(library.status().problem, /1 个分块/);
	assert.ok(library.status().lastSync > 0);
	assert.equal(library.search({ query: "雪山" }).messages.length, 1);
});

test("GitHub 限流后立即停止本轮，错误不包含响应正文或令牌", async (t) => {
	let calls = 0;
	const fake = github(
		"me/store",
		async () => "not-a-credential",
		async () => {
			calls++;
			return new Response("private data", { status: 429 });
		},
	);
	const remote = { ...fake, list: async () => ["1".repeat(64), "2".repeat(64)] };
	const library = new Library({ dir: await place(), remote, codec: new Codec("chronicle", identity("desk")) });
	t.after(() => library.close());
	await library.journal.sync();
	assert.equal(calls, 1);
	assert.match(library.status().problem, /429/);
	assert.doesNotMatch(library.status().problem, /private data|not-a-credential/);
});

test("带环境变量前缀和驼峰的密码、令牌与密钥不会进入档案或信箱", async (t) => {
	const laptop = identity("laptop");
	const desk = identity("desk", laptop.secret);
	Object.assign(desk.trusted, laptop.trusted);
	const library = new Library({ dir: await place(), codec: new Codec("chronicle", desk), remote: {} });
	const mailbox = new Mailbox({ dir: await place(), codec: new Codec("courier", desk), remote: {} }, ["laptop"]);
	t.after(async () => {
		await library.close();
		await mailbox.journal.close();
	});
	const examples = [
		"DB_PASSWORD=demo-only",
		"CLIENT_SECRET=demo-only",
		"MY_API_KEY=demo-only",
		"GITHUB_TOKEN=demo-only",
		"refresh_token: demo-only",
		'{"clientSecret":"demo-only"}',
		'dbPassword = "demo-only"',
	];
	library.grant({ session, archive: "all", read: false });
	for (const [i, text] of examples.entries()) {
		library.append(session, page(i + 1, text));
		assert.throws(() => mailbox.send({ key: `k${i}`, to: "laptop", kind: "message", text }), /凭据/);
	}
	assert.equal(library.status().filtered, examples.length);
	assert.equal(library.status().pending, 0);
});
test("授权或限流错误停止整轮；单块 502 结束下载，但不耽误本地消息发出", async (t) => {
	let status = 502;
	const uploads = [];
	const fake = github(
		"me/store",
		async () => "ignored",
		async () => new Response(null, { status }),
	);
	const remote = { ...fake, list: async () => ["2".repeat(64)], put: async (id) => uploads.push(id) };
	const library = new Library({ dir: await place(), remote, codec: new Codec("chronicle", identity("example")) });
	t.after(() => library.close());
	library.grant({ session, archive: "all", read: false });
	library.append(session, page(1, demo));
	for (status of [401, 403, 429, 502]) {
		await library.journal.sync();
		assert.match(library.status().problem, new RegExp(String(status)));
		assert.equal(uploads.length, status === 502 ? 1 : 0);
	}
	assert.equal(library.status().pending, 0);
});
