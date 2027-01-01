import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { Codec, digest, identity } from "../packages/core/device.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";

const dirs = [];
after(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});
const topical = { session: "", notify: true, topics: true };
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const message = { kind: "message", text: "演示正文" };

/** 建几台互相信任的设备，共用一个内存远端。 */
async function devices(t, ...names) {
	const secret = identity("seed").secret;
	const ids = names.map((name) => identity(name, secret));
	const trusted = Object.assign({}, ...ids.map((i) => i.trusted));
	const blobs = new Map();
	const hidden = new Set();
	const remote = {
		list: async () => [...blobs.keys()].filter((id) => !hidden.has(id)),
		get: async (id) => blobs.get(id),
		put: async (id, bytes) => blobs.set(id, bytes),
	};
	const nodes = [];
	for (const id of ids) {
		const dir = await mkdtemp(join(tmpdir(), "cedar-mail-"));
		dirs.push(dir);
		const codec = new Codec("courier", { ...id, trusted });
		const open = () => new Mailbox({ dir, codec, remote }, names);
		const node = {
			box: open(),
			codec,
			dir,
			async restart() {
				await node.box.journal.close();
				node.box = open();
				await node.box.journal.start(0);
			},
			async sync() {
				// 每轮先收后发。再发一轮，把自动回执也送出。
				await node.box.journal.sync();
				assert.equal(node.box.status().problem, "");
			},
			inject(data) {
				const bytes = codec.seal(data);
				blobs.set(digest(bytes), bytes);
				return digest(bytes);
			},
		};
		t.after(() => node.box.journal.close());
		nodes.push(node);
	}
	return { nodes, blobs, hidden };
}
const read = (node, session) => node.box.list({}, session).letters;

test("各主题独立收发，同一幂等键互不冲突，回信、多轮交接和重启沿用原绑定", async (t) => {
	const {
		nodes: [a, b],
	} = await devices(t, "desk", "laptop");
	a.box.configure(topical);
	b.box.configure(topical);
	const [s1, s2, other, r1, r2] = Array.from({ length: 5 }, () => randomUUID());
	assert.deepEqual(read(a, s1), []);
	assert.throws(() => a.box.authorize(""));
	assert.throws(() => a.box.send({ ...message, key: "k", to: "laptop" }), /任务会话/);
	const first = a.box.send({ ...message, key: "k", to: "laptop", title: " 同名\n任务 " }, s1);
	const second = a.box.send({ ...message, key: "k", to: "laptop", title: "同名 任务" }, s2);
	assert.equal(first.title, "同名 任务");
	assert.notEqual(first.topic, second.topic);
	assert.notEqual(first.id, second.id);
	assert.match(first.topic, /^desk\/[a-f0-9-]{36}$/);
	assert.equal(a.box.send({ ...message, key: "k", to: "laptop", title: "改名" }, s1).id, first.id);
	assert.throws(() => a.box.send({ ...message, key: "k", to: "laptop", text: "换内容" }, s1), /幂等键/);
	assert.equal(a.box.topics().length, 2);
	assert.deepEqual(a.box.notices(), []);
	await a.sync();
	await b.sync();

	assert.deepEqual(
		b.box.autoTopics().map((x) => x.id),
		[first.topic, second.topic],
	);
	assert.deepEqual(b.box.notices(), []);
	assert.equal(b.box.autoLink(first.topic, r1), true);
	assert.equal(b.box.autoLink(first.topic, other), false);
	assert.throws(() => b.box.autoLink(second.topic, r1), /其他主题/);
	assert.equal(b.box.autoLink(second.topic, r2), true);
	assert.deepEqual(b.box.autoTopics(), []);
	assert.deepEqual(
		read(b, r1).map((x) => x.id),
		[first.id],
	);
	assert.deepEqual(read(b, other), []);
	assert.deepEqual(b.box.list({ id: second.id }, r1).letters, []);
	assert.throws(() => b.box.respond({ id: second.id, action: "reply", text: "越权" }, r1), /找不到/);
	const notices = b.box.notices();
	assert.deepEqual(
		notices.map((n) => n.session),
		[r1, r2],
	);
	for (const n of notices) n.done();
	assert.deepEqual(b.box.notices(), []);
	b.box.respond({ id: first.id, action: "reply", text: "收到" }, r1);
	await b.sync();
	await a.sync();
	assert.deepEqual(
		a.box.notices().map((n) => n.session),
		[s1],
	);
	a.box.notices()[0].done();

	await b.restart();
	await a.restart();
	assert.deepEqual([a.box.notices(), b.box.notices(), b.box.autoTopics()], [[], [], []]);
	assert.equal(a.box.route.topics, true);
	const handoff = b.box.send({ kind: "handoff", key: "k", to: "desk", text: "请接手", checklist, title: "忽略" }, r1);
	assert.equal(handoff.topic, first.topic);
	assert.equal(handoff.title, "同名 任务");
	const act = async (node, session, action) => {
		node.box.respond({ id: handoff.id, action, text: "确认", checklist }, session);
		await node.sync();
	};
	await b.sync();
	await a.sync();
	assert.deepEqual(
		a.box.notices().map((n) => n.session),
		[s1],
	);
	await act(a, s1, "ready");
	await b.sync();
	await act(b, r1, "release");
	await a.sync();
	await act(a, s1, "take");
	assert.equal(a.box.list({ id: handoff.id }, s1).letters[0].state, "taken");
	assert.equal(read(a, s1).length, 2);
	assert.equal(read(a, s2).length, 1);
});

test("切换模式不串线、不唤醒旧信，关闭期间收到的主题只能手动绑定", async (t) => {
	const {
		nodes: [a, b],
	} = await devices(t, "desk", "laptop");
	const [legacy, s1, r1, r2] = Array.from({ length: 4 }, () => randomUUID());
	assert.deepEqual(b.box.route, { session: "", notify: false, topics: false });
	b.box.configure({ session: legacy, notify: true });
	const old = a.box.send({ ...message, key: "old", to: "laptop", title: "不进入旧格式" });
	assert.equal(old.title, undefined);
	a.box.configure(topical);
	const first = a.box.send({ ...message, key: "one", to: "laptop" }, s1);
	assert.ok(first.title);
	assert.deepEqual(read(a, s1).length, 1);
	await a.sync();
	await b.sync();
	assert.deepEqual(
		read(b, legacy).map((x) => x.id),
		[old.id],
	);
	assert.equal(read(b).length, 2);
	assert.deepEqual(b.box.list({ id: first.id }, legacy).letters, []);
	assert.throws(() => b.box.respond({ id: first.id, action: "reply", text: "越权" }, legacy));
	assert.deepEqual(b.box.notice().changes, [`${old.id}:arrived`]);
	assert.deepEqual(b.box.autoTopics(), []);
	assert.throws(() => b.box.link({ topic: first.topic, session: r1 }), /启用/);
	assert.equal(b.box.autoLink(first.topic, r1), false);

	assert.throws(() => b.box.configure({ ...topical, session: legacy }));
	b.box.configure(topical);
	assert.equal(b.box.notice(), undefined);
	assert.deepEqual([b.box.notices(), b.box.autoTopics(), read(b, legacy)], [[], [], []]);
	assert.equal(b.box.topics()[0].session, "");
	b.box.link({ topic: first.topic, session: r1 });
	assert.deepEqual(b.box.notices(), []);
	assert.equal(read(b, r1).length, 1);

	const next = a.box.send({ ...message, key: "two", to: "laptop" }, s1);
	await a.sync();
	await b.sync();
	assert.deepEqual(b.box.notices()[0].changes, [`${next.id}:arrived`]);
	assert.throws(() => b.box.link({ topic: "desk/none", session: r2 }), /找不到/);
	assert.equal(b.box.link({ topic: first.topic, session: r2 }).topics[0].session, r2);
	assert.deepEqual(b.box.notices(), []);
	assert.deepEqual(read(b, r1), []);
	assert.equal(read(b, r2).length, 2);

	b.box.configure({ session: legacy, notify: true });
	assert.deepEqual([b.box.notice(), read(b, legacy).length], [undefined, 1]);
	assert.throws(() => b.box.list({}, r2));
	const third = a.box.send({ ...message, key: "k", to: "laptop" }, randomUUID());
	a.box.send({ ...message, key: "three", to: "laptop" }, s1);
	await a.sync();
	await b.sync();
	assert.deepEqual(b.box.notices(), []);
	b.box.configure(topical);
	await b.restart();
	assert.deepEqual([b.box.notices(), b.box.autoTopics()], [[], []]);
	assert.equal(read(b, r2).length, 3);
	const session = a.box.topics().find((x) => x.id === third.topic).session;
	const fresh = a.box.send({ ...message, key: "fresh", to: "laptop" }, session);
	b.box.configure({ ...topical, notify: false });
	await a.sync();
	await b.sync();
	assert.deepEqual(b.box.notices(), []);
	assert.deepEqual(
		b.box.autoTopics().map((x) => x.id),
		[third.topic],
	);
	b.box.configure(topical);
	assert.equal(b.box.autoTopics().length, 1);
	assert.equal(b.box.autoLink(third.topic, r1), true);
	assert.deepEqual(b.box.notices(), []);
	assert.deepEqual(
		read(b, r1)
			.map((x) => x.id)
			.sort(),
		[third.id, fresh.id].sort(),
	);
});

test("不能冒用他人发起的主题；受邀设备可以续发，来源晚到时先不投递", async (t) => {
	const {
		nodes: [a, b, c],
		blobs,
		hidden,
	} = await devices(t, "desk", "laptop", "tablet");
	for (const node of [a, b, c]) node.box.configure(topical);
	const [s1, r1, r2, r3] = Array.from({ length: 4 }, () => randomUUID());
	const first = a.box.send({ ...message, key: "one", to: "laptop", title: "接力" }, s1);
	await a.sync();
	const root = [...blobs.keys()][0];
	const letter = { ...message, key: "fake", to: "desk" };
	const unknown = `desk/${randomUUID()}`;
	c.inject({ at: 1, letter, topic: first.topic, title: "接力" });
	c.inject({ at: 1, letter: { ...letter, key: "via" }, topic: first.topic, title: "接力", via: root });
	c.inject({ at: 1, letter, topic: unknown, title: "接力" });
	c.inject({ at: 1, letter: { ...letter, to: "laptop" }, topic: unknown, title: "接力" });
	await a.sync();
	assert.equal(read(a, s1).length, 1);
	assert.equal(read(a).length, 4);
	assert.ok(read(a).every((x) => x.state === "sent"));
	assert.deepEqual([a.box.notices(), a.box.autoTopics(), a.box.topics().length], [[], [], 1]);
	const forged = read(a).find((x) => x.from === "tablet");
	assert.throws(() => a.box.respond({ id: forged.id, action: "reply", text: "误回" }), /来源/);

	await b.sync();
	assert.deepEqual(
		b.box.autoTopics().map((x) => x.id),
		[first.topic],
	);
	b.box.autoLink(first.topic, r1);
	b.box.send({ ...message, key: "relay", to: "tablet" }, r1);
	await b.sync();
	hidden.add(root);
	await c.sync();
	assert.deepEqual([c.box.topics(), c.box.autoTopics()], [[], []]);
	assert.equal(read(c).find((x) => x.from === "laptop").state, "sent");
	hidden.clear();
	await c.sync();
	assert.equal(c.box.autoTopics()[0].id, first.topic);
	c.box.autoLink(first.topic, r2);
	const back = c.box.send({ ...message, key: "back", to: "desk" }, r2);
	await c.sync();
	await a.sync();
	assert.deepEqual(
		a.box.notices().map((n) => [n.session, n.changes]),
		[[s1, [`${back.id}:arrived`]]],
	);
	// 事后受邀不会使此前伪造的信生效。
	assert.equal(read(a, s1).length, 2);
	await a.restart();
	assert.equal(read(a, s1).length, 2);
	const own = c.box.send({ ...message, key: "back", to: "laptop", title: "平板发起" }, r3);
	await c.sync();
	await b.sync();
	assert.equal(b.box.autoTopics()[0].id, own.topic);
});

test("主题名过滤凭据；0.1.1 的数据库和信件格式原样可用", async (t) => {
	const {
		nodes: [a, b],
		blobs,
	} = await devices(t, "desk", "laptop");
	const session = randomUUID();
	const id = a.inject({ at: 1, content: { ...message, key: "old", to: "laptop" } });
	await b.box.journal.close();
	const db = new DatabaseSync(join(b.dir, "local.sqlite"));
	db.exec("DROP TABLE topics; DROP TABLE topic_mode;");
	db.prepare("INSERT INTO delivery VALUES (1,?,1)").run(session);
	db.prepare("INSERT INTO noticed VALUES (?,'desk/old:arrived')").run(session);
	db.close();
	await b.restart();
	await b.sync();
	assert.deepEqual(b.box.route, { session, notify: true, topics: false });
	assert.equal(read(b, session)[0].id, "desk/old");
	assert.equal(b.box.notice(), undefined);

	b.box.send({ ...message, key: "new", to: "desk", title: "新名字" }, session);
	await b.sync();
	const sent = [...blobs.values()].map((x) => a.codec.open(x)).find((x) => x.data.content?.key === "new");
	assert.deepEqual(Object.keys(sent.data).sort(), ["at", "content"]);
	assert.deepEqual(Object.keys(sent.data.content).sort(), ["key", "kind", "text", "to"]);
	assert.ok(blobs.has(id));
	a.box.configure(topical);
	for (const title of ["token: demo-only", "密码\n是demo-only", " \n "])
		assert.throws(() => a.box.send({ ...message, key: "x", to: "laptop", title }, randomUUID()), /主题名/);
	assert.deepEqual(a.box.topics(), []);
	assert.equal(a.box.status().pending, 0);
});
