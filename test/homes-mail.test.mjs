import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Mailbox } from "../packages/courier/mailbox.ts";

const topical = { session: "", notify: true, topics: true };
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const message = { kind: "message", text: "演示正文" };

/** 内存中的 Homes 服务端与客户端，只模拟信使依赖的约定。真实的 Hub 和服务由端到端测试覆盖。 */
function homes(t, ...names) {
	const log = [];
	const state = { online: true, refuse: () => 0 };
	const nodes = names.map((device) => {
		const db = new DatabaseSync(":memory:");
		const saved = new Map();
		let consume;
		let through = 0;
		let depth = 0;
		const hub = {
			channel: "courier",
			db,
			device,
			devices: () => [device, ...names.filter((n) => n !== device)].map((n) => ({ device: n, online: state.online, lastSeen: 1 })),
			status: () => ({
				device,
				status: "ready",
				pending: [...saved.values()].filter((x) => !x.seq).length,
				lastSync: 1,
				problem: "",
			}),
			atomic(fn) {
				const level = depth++;
				db.exec(level ? `SAVEPOINT s${level}` : "BEGIN IMMEDIATE");
				try {
					fn();
					db.exec(level ? `RELEASE s${level}` : "COMMIT");
				} catch (error) {
					db.exec(level ? `ROLLBACK TO s${level}; RELEASE s${level}` : "ROLLBACK");
					throw error;
				} finally {
					depth--;
				}
			},
			async start(run) {
				consume = run;
				for (const item of saved.values()) run(structuredClone(item));
			},
			publish(input, commit) {
				assert.match(input.key, /^[A-Za-z0-9_-]{1,64}$/);
				assert.deepEqual(Object.keys(input).sort(), ["data", "key"]);
				const id = `${device}/${input.key}`;
				const known = saved.get(id);
				if (known) {
					assert.ok(isDeepStrictEqual(known.data, input.data), "同键内容不同");
					return known;
				}
				const item = { ...structuredClone(input), id, device, seq: 0 };
				try {
					hub.atomic(() => {
						consume(structuredClone(item));
						commit?.();
					});
				} catch (error) {
					hub.onRejected?.(structuredClone(item), 0);
					throw error;
				}
				saved.set(id, item);
				return item;
			},
			async sync() {
				if (!state.online) return;
				for (const item of [...saved.values()].filter((x) => !x.seq)) {
					const status = state.refuse(item);
					if (status) {
						saved.delete(item.id);
						hub.onRejected?.(structuredClone(item), status);
					} else if (!log.some(({ id }) => id === item.id)) log.push({ ...structuredClone(item), seq: log.length * 2 + 1 });
				}
				for (const item of log.filter((x) => x.seq > through && (x.device === device || x.data.to === device))) {
					saved.set(item.id, item);
					consume(structuredClone(item));
					through = item.seq;
				}
				hub.afterPull?.();
			},
			async close() {},
		};
		t.after(() => db.close());
		const node = {
			hub,
			box: new Mailbox(hub),
			async restart() {
				node.box = new Mailbox(hub);
				await node.box.journal.start(0);
			},
			receive(item) {
				try {
					consume(item);
				} catch {
					node.invalid++;
				}
			},
			invalid: 0,
		};
		return node;
	});
	const sync = async (...list) => {
		for (const node of list) await node.box.journal.sync();
	};
	return { nodes, log, state, sync, ready: () => Promise.all(nodes.map((n) => n.box.journal.start(0))) };
}
const read = (node, session) => node.box.list({}, session).letters;

test("Homes 默认关闭；同名任务分开收发，自动回执只发一次，重启沿用绑定", async (t) => {
	const {
		nodes: [a, b],
		log,
		sync,
		ready,
	} = homes(t, "desk", "laptop");
	await ready();
	const [s1, s2, r1, r2] = Array.from({ length: 4 }, () => randomUUID());
	assert.deepEqual(a.box.route, { session: "", notify: false, topics: false });
	assert.throws(() => a.box.send({ ...message, key: "k", to: "laptop" }, s1));
	const info = a.box.status();
	assert.deepEqual([info.transport, info.peers, info.devices.map((x) => x.device)], ["homes", ["laptop"], ["desk", "laptop"]]);
	a.box.configure(topical);
	b.box.configure(topical);
	const first = a.box.send({ ...message, key: "k", to: "laptop", title: "同名" }, s1);
	const second = a.box.send({ ...message, key: "k", to: "laptop", title: "同名" }, s2);
	assert.notEqual(first.topic, second.topic);
	assert.match(first.id, /^desk\/[a-f0-9]{64}$/);
	assert.equal(a.box.send({ ...message, key: "k", to: "laptop" }, s1).id, first.id);
	assert.throws(() => a.box.send({ ...message, key: "k", to: "laptop", text: "换内容" }, s1), /幂等键/);
	await sync(a, b);
	assert.deepEqual(
		b.box.autoTopics().map((x) => x.id),
		[first.topic, second.topic],
	);
	assert.equal(b.box.autoLink(first.topic, r1), true);
	assert.equal(b.box.autoLink(first.topic, r2), false);
	b.box.autoLink(second.topic, r2);
	assert.deepEqual(
		read(b, r1).map((x) => x.id),
		[first.id],
	);
	assert.deepEqual(read(b, randomUUID()), []);
	assert.deepEqual(b.box.list({ id: second.id }, r1).letters, []);
	assert.throws(() => b.box.respond({ id: second.id, action: "reply", text: "越权" }, r1), /找不到/);
	assert.deepEqual(
		b.box.notices().map((n) => n.session),
		[r1, r2],
	);
	for (const n of b.box.notices()) n.done();
	await sync(b, b, a, b);
	const receipts = log.filter((x) => x.data.action === "received");
	assert.deepEqual(
		receipts.map((x) => [x.device, x.data.letter, x.data.parent, x.data.to]).sort(),
		[
			["laptop", first.id, first.id, "desk"],
			["laptop", second.id, second.id, "desk"],
		].sort(),
	);
	assert.equal(read(a, s1)[0].state, "received");
	assert.deepEqual(a.box.notices(), []);

	await b.restart();
	await sync(b);
	assert.deepEqual([b.box.notices(), b.box.autoTopics()], [[], []]);
	assert.equal(log.filter((x) => x.data.action === "received").length, 2);
	b.box.respond({ id: first.id, action: "reply", text: "收到" }, r1);
	await sync(b, a);
	assert.deepEqual(
		a.box.notices().map((n) => n.session),
		[s1],
	);
	assert.equal(read(a, s1)[0].state, "replied");
	assert.equal(read(a, s2)[0].state, "received");
	const back = b.box.send({ ...message, key: "k", to: "desk" }, r1);
	assert.equal(back.topic, first.topic);
	const target = randomUUID();
	b.box.link({ topic: first.topic, session: target });
	assert.deepEqual([read(b, r1).length, read(b, target).length], [0, 2]);
});

test("会话卡片：关闭提醒时仍列出新进展，旧信不补发，只有当前绑定的会话可读", async (t) => {
	const {
		nodes: [a, b],
		sync,
		ready,
	} = homes(t, "desk", "laptop");
	await ready();
	const [s1, r1, r2] = [randomUUID(), randomUUID(), randomUUID()];
	a.box.configure({ ...topical, notify: false });
	b.box.configure({ ...topical, notify: false });
	const old = a.box.send({ ...message, key: "old", to: "laptop" }, s1);
	await sync(a, b);
	b.box.autoLink(old.topic, r1);
	// 升级前积累的信件只记为基线，此后到达的才显示。
	b.box.baseline();
	assert.deepEqual(b.box.arrivals(), []);
	const fresh = ["z", "a"].map((key) => a.box.send({ ...message, key, to: "laptop" }, s1).id);
	await sync(a, b);
	b.box.baseline();
	assert.deepEqual(b.box.notices(), []);
	const [arrival] = b.box.arrivals();
	assert.deepEqual([arrival.session, arrival.letters], [r1, fresh]);
	arrival.done();
	await b.restart();
	assert.deepEqual(b.box.arrivals(), []);

	const see = (session, id = fresh[0]) => b.box.card(id, session)?.text;
	assert.deepEqual([see(r1), see(r2), see("不是会话"), see(r1, "desk/none")], [message.text, undefined, undefined, undefined]);
	b.box.link({ topic: old.topic, session: r2 });
	assert.deepEqual([see(r1), see(r2)], [undefined, message.text]);
	assert.deepEqual(b.box.arrivals(), []);
	// 主题信不向固定会话显示，固定会话更换后原会话也不能再读普通信。
	b.box.configure({ session: r1, notify: false });
	assert.deepEqual([see(r1), see(r2)], [undefined, undefined]);
	a.box.configure({ session: s1, notify: false });
	const plain = a.box.send({ ...message, key: "plain", to: "laptop" }, s1).id;
	await sync(a, b);
	assert.deepEqual(
		b.box.arrivals().map(({ session, letters }) => [session, letters]),
		[[r1, [plain]]],
	);
	assert.equal(see(r1, plain), message.text);
	b.box.configure({ session: r2, notify: false });
	assert.deepEqual([see(r1, plain), see(r2, plain), b.box.arrivals()], [undefined, message.text, []]);
});

test("Homes 交接步骤经服务端确认才生效，步骤引用原信和前一步", async (t) => {
	const {
		nodes: [a, b],
		log,
		state,
		sync,
		ready,
	} = homes(t, "desk", "laptop");
	await ready();
	const [s1, r1] = [randomUUID(), randomUUID()];
	a.box.configure({ session: s1, notify: false });
	b.box.configure({ session: r1, notify: false });
	const { id } = a.box.send({ kind: "handoff", key: "demo-01", to: "laptop", text: "请接手", checklist, title: "忽略" }, s1);
	assert.equal(id, "desk/demo-01");
	await sync(a, b, b, a);
	assert.deepEqual([log[0].data.topic, log[0].data.title], [undefined, undefined]);
	const act = (node, action, session) => node.box.respond({ id, action, text: "确认", checklist }, session).state;
	const view = (node) => node.box.list({ id }).letters[0];
	assert.throws(() => act(a, "release", s1));
	assert.throws(() => act(b, "take", r1));
	assert.throws(() => act(b, "ready", randomUUID()), /无权/);
	assert.equal(act(b, "ready", r1), "received");
	await sync(b, a);
	assert.equal(view(b).state, "ready");
	state.online = false;
	assert.equal(act(a, "release", s1), "ready");
	assert.equal(act(a, "release", s1), "ready");
	assert.equal(a.box.status().pending, 1);
	assert.throws(() => act(a, "cancel", s1), /不允许/);
	await a.restart();
	assert.equal(view(a).state, "ready");
	state.online = true;
	await sync(a, b);
	assert.equal(view(b).state, "released");
	assert.equal(act(b, "take", r1), "released");
	assert.ok(!view(b).steps.some((x) => x.action === "take"));
	assert.throws(() => act(b, "return", r1), /不允许/);
	await sync(b, a);
	assert.deepEqual([view(a).state, view(b).state, act(b, "take", r1)], ["taken", "taken", "taken"]);
	const steps = Object.fromEntries(log.filter((x) => x.data.kind === "step").map((x) => [x.data.action, x]));
	assert.deepEqual(
		["received", "ready", "release", "take"].map((action) => steps[action].data.parent),
		[id, id, steps.ready.id, steps.release.id],
	);
	assert.equal(new Set(log.map((x) => x.id)).size, 5);
});

test("Homes 永久拒绝的记录撤回后不影响其他任务，抢先生效的取消使就绪作废", async (t) => {
	const {
		nodes: [a, b],
		log,
		state,
		sync,
		ready,
	} = homes(t, "desk", "laptop");
	await ready();
	a.box.configure(topical);
	b.box.configure(topical);
	const [s1, s2, r1] = Array.from({ length: 3 }, () => randomUUID());
	const bad = a.box.send({ ...message, key: "bad", to: "laptop" }, s1);
	const good = a.box.send({ kind: "handoff", key: "good", to: "laptop", text: "请接手", checklist }, s2);
	state.refuse = (item) => (item.id === bad.id || item.data.action === "received" ? 403 : 0);
	await sync(a, b);
	assert.deepEqual(read(a, s1), []);
	assert.equal(read(a, s2).length, 1);
	let attempts = 0;
	// 回执被拒一次后不再自动重复提交，也不影响处理原信。
	state.refuse = (item) => (item.data.action === "received" ? 409 : 0);
	await sync(b);
	await b.restart();
	state.refuse = (item) => {
		if (item.data.action === "received") attempts++;
		return 0;
	};
	await sync(b, b);
	assert.equal(attempts, 0);
	const again = a.box.send({ ...message, key: "bad", to: "laptop", text: "改后重发" }, s1);
	assert.equal(again.id, bad.id);
	assert.equal(again.topic, bad.topic);

	b.box.autoLink(good.topic, r1);
	const act = (node, action, session) => node.box.respond({ id: good.id, action, text: "确认", checklist }, session).state;
	act(b, "ready", r1);
	act(a, "cancel", s2);
	await sync(a);
	state.refuse = (item) => (item.data.action === "ready" ? 409 : 0);
	await sync(b, b, a);
	assert.equal(read(b, r1)[0].state, "cancelled");
	assert.equal(b.box.status().pending, 0);
	assert.throws(() => act(b, "ready", r1), /不允许/);
	assert.ok(!log.some((x) => x.data.action === "ready"));
	assert.equal(read(b).length, 2);
});

test("Homes 忽略格式异常或与本机无关的记录，入队失败不留下主题和信件", async (t) => {
	const {
		nodes: [a, b],
		sync,
		ready,
	} = homes(t, "desk", "laptop", "tablet");
	await ready();
	a.box.configure(topical);
	const base = { at: 1, to: "desk", ...message };
	const topic = `laptop/${randomUUID()}`;
	const cases = [
		{ ...base, to: "tablet" },
		{ ...base, topic },
		{ ...base, topic: "bad", title: "演示" },
		{ ...base, text: "token: demo-only" },
		{ ...base, kind: "handoff" },
		{ ...base, extra: true },
	];
	for (const [i, data] of cases.entries()) a.receive({ key: `bad${i}`, id: `laptop/bad${i}`, device: "laptop", seq: i + 1, data });
	assert.deepEqual([read(a), a.box.topics()], [[], []]);
	assert.equal(a.invalid, cases.length);
	a.receive({ key: "ok", id: "laptop/ok", device: "laptop", seq: 20, data: { ...base, topic, title: "演示" } });
	const step = { kind: "step", at: 2, to: "desk", text: "冒充", letter: "laptop/ok", parent: "laptop/ok", action: "decline" };
	a.receive({ key: "s", id: "tablet/s", device: "tablet", seq: 21, data: step });
	assert.equal(read(a)[0].state, "sent");
	await sync(a);
	assert.equal(a.box.topics()[0].id, topic);

	const publish = a.hub.publish;
	a.hub.publish = (input, commit) =>
		publish(input, () => {
			commit?.();
			throw new Error("磁盘已满");
		});
	const session = randomUUID();
	assert.throws(() => a.box.send({ ...message, key: "k", to: "laptop" }, session), /磁盘/);
	a.hub.publish = publish;
	assert.equal(a.box.topics().length, 1);
	assert.equal(read(a).length, 1);
	const fixed = "a".repeat(64);
	b.box.configure({ session, notify: false });
	assert.notEqual(b.box.send({ ...message, key: fixed, to: "desk" }, session).id, `laptop/${fixed}`);
});
