import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { checkValue } from "@earendil-works/pi-roam/v1";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { PeerPolicy, TaskAccess } from "../packages/courier/task-schema.ts";

const topical = { session: "", notify: true, topics: true };
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const message = { kind: "message", text: "演示正文" };

/** 内存中的 Homes 服务端与客户端，只模拟信使依赖的约定。真实的 Hub 和服务由端到端测试覆盖。 */
function homes(t, ...names) {
	const log = [];
	const state = { generation: "a".repeat(65), online: true, supported: false, single: true, refuse: () => 0 };
	const nodes = names.map((device) => {
		const db = new DatabaseSync(":memory:");
		const saved = new Map();
		let consume;
		let through = 0;
		let depth = 0;
		const hub = {
			channel: "courier",
			supportsContinuity: () => state.supported,
			handoffRevision: () => state.generation,
			live: () => state.online,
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
						commit?.();
						consume(structuredClone(item));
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
					if (!hub.beforePush(structuredClone(item))) {
						saved.delete(item.id);
						hub.onRejected(structuredClone(item), 0);
						continue;
					}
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
			box: new Mailbox(hub, [], () => state.single),
			async restart() {
				node.box = new Mailbox(hub, [], () => state.single);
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

for (const version of ["0.2.2", "0.3.0"])
	test(`从 ${version} 更换过会话的固定信箱升级：不补已答复的主卡，保留未提醒的来信和放行`, async (t) => {
		const {
			nodes: [a, b],
			ready,
			sync,
		} = homes(t, "desk", "laptop");
		await ready();
		const old = randomUUID();
		const session = randomUUID();
		b.box.configure({ session: old, notify: true });
		const replies = ["one", "two", "three"].map((key) => a.box.send({ ...message, to: "laptop", key }));
		const handoff = a.box.send({ ...offer, kind: "handoff" });
		await sync(a, b);
		b.box.notice().done();
		for (const { id } of replies) b.box.respond(decision(id, "reply"), old);
		b.box.respond(decision(handoff.id, "ready"), old);
		await sync(b, a);
		// 两个版本换绑时，最后一步来自本机的信都不会在新会话留下记录。0.2.2 没有主卡基线。
		if (version === "0.3.0") b.hub.db.exec("INSERT INTO card_baseline VALUES (1)");
		b.hub.db.prepare("UPDATE delivery SET session=?").run(session);
		a.box.respond(decision(handoff.id, "release"));
		const fresh = a.box.send({ ...message, to: "laptop", key: "fresh" });
		const pending = a.box.send({ ...offer, kind: "handoff", key: "pending" });
		await sync(a, b, b);
		// 本机已回应，服务端尚未确认。旧版也以本机队列中的最后一步判断是否提醒。
		b.box.respond(decision(pending.id, "ready"), session);
		await b.restart();
		b.box.baseline();
		const [notice] = b.box.arrivals();
		assert.equal(notice.session, session);
		assert.deepEqual([...notice.cards], [fresh.id]);
		assert.deepEqual(b.box.notice().changes, [`${handoff.id}:release`, `${fresh.id}:arrived`]);
		notice.done();
		assert.deepEqual(b.box.arrivals(), []);
	});

for (const version of ["0.2.2", "0.3.0"])
	test(`从 ${version} 升级：取消的旧主题不新建会话，已绑定主题不补卡，新主题仍自动投递`, async (t) => {
		const {
			nodes: [a, b],
			ready,
			sync,
		} = homes(t, "desk", "laptop");
		await ready();
		a.box.configure(topical);
		const old = a.box.send({ ...offer, kind: "handoff" }, randomUUID());
		const bound = a.box.send({ ...offer, kind: "handoff" }, randomUUID());
		await sync(a, b);
		for (const { id } of [old, bound]) a.box.respond(decision(id, "cancel"));
		await sync(a, b);
		// 两个版本开启分信时，两个范围都只记录了 cancel，未记录 arrived。0.2.2 没有主卡基线。
		const db = b.hub.db;
		if (version === "0.3.0") db.exec("INSERT INTO card_baseline VALUES (1)");
		db.exec("INSERT INTO topic_mode VALUES (1,1); INSERT INTO delivery VALUES (1,'',1)");
		const mark = db.prepare("INSERT INTO noticed VALUES (?,?)");
		for (const { id, topic } of [old, bound]) for (const scope of ["topics", topic]) mark.run(scope, `${id}:cancel`);
		b.box.autoLink(bound.topic, randomUUID());
		const fresh = a.box.send({ ...message, to: "laptop", key: "fresh" }, randomUUID());
		await sync(a, b);
		await b.restart();
		b.box.baseline();
		assert.deepEqual(b.box.arrivals(), []);
		assert.deepEqual(
			b.box.autoTopics().map((t) => t.id),
			[fresh.topic],
		);
		b.box.autoLink(fresh.topic, randomUUID());
		assert.deepEqual(b.box.notices()[0].changes, [`${fresh.id}:arrived`]);
	});

test("全新安装与升级后只建一次主卡基线，重启仍投递已答复但尚未显示的原信", async (t) => {
	for (const upgrade of [false, true]) {
		const {
			nodes: [a, b],
			ready,
			sync,
		} = homes(t, "desk", "laptop");
		await ready();
		const session = randomUUID();
		b.box.configure({ session, notify: true });
		if (upgrade) b.hub.db.exec("INSERT INTO card_baseline VALUES (1)");
		b.box.baseline();
		const { id } = a.box.send({ ...message, to: "laptop", key: "soon" });
		await sync(a, b);
		b.box.respond(decision(id, "reply"), session);
		await sync(b);
		await b.restart();
		b.box.baseline();
		assert.deepEqual([...b.box.arrivals()[0].cards], [id]);
		assert.deepEqual(b.box.notices(), []);
	}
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

const offer = { key: "auto", to: "laptop", text: "请核对进度", checklist };
const point = (session, entry = 42) => ({ session, conversation: "1", entry });
const decision = (id, action) => ({ id, action, text: "核对完成", checklist });
function policy(node, send, receive) {
	const [{ peer, revision }] = node.box.handoffAccess().peers;
	return node.box.handoffPolicy({ peer, revision, send, receive }).peers[0];
}
async function pair(t) {
	const env = homes(t, "desk", "laptop");
	await env.ready();
	env.state.supported = true;
	const [a, b] = env.nodes;
	for (const node of env.nodes) node.box.configure(topical);
	assert.equal(policy(a, true, true).canSend, false);
	assert.equal(policy(b, true, true).canReceive, false);
	await env.sync(a, b, a);
	assert.equal(a.box.handoffAccess().peers[0].canSend, true);
	assert.equal(b.box.handoffAccess().peers[0].canReceive, true);
	return { ...env, a, b, s: randomUUID(), r: randomUUID() };
}
async function offered(t) {
	const env = await pair(t);
	const { a, b, s, r, sync } = env;
	const { id, topic } = a.box.handoff(offer, s, point(s));
	assert.equal(a.box.handoff(offer, s, point(s, 50)).id, id);
	assert.equal(a.box.offered(id), true);
	assert.equal(a.box.automatic(id, s), false);
	await sync(a, b);
	assert.equal(b.box.autoLink(topic, r), true);
	return { ...env, id, topic };
}
async function released(t) {
	const env = await offered(t);
	const { a, b, s, r, id, sync } = env;
	const next = (node, session) => node.box.handoffStatus(id, session).next;
	assert.equal(next(b, r), "ready");
	assert.deepEqual(b.box.handoffStatus(id, r).source, { device: "desk", ...point(s) });
	assert.throws(() => b.box.handoffStatus(id, randomUUID()), /找不到/);
	assert.throws(() => b.box.respond(decision(id, "ready")), /授权/);
	b.box.respond(decision(id, "ready"), r);
	assert.equal(next(b, r), "wait");
	assert.equal(next(a, s), "wait");
	await sync(b, a);
	assert.equal(next(a, s), "release");
	assert.throws(() => a.box.respond(decision(id, "release"), s, { ...point(s), conversation: "2" }), /原对话/);
	a.box.respond(decision(id, "release"), s, point(s, 60));
	assert.equal(next(a, s), "wait");
	assert.equal(next(b, r), "wait");
	await sync(a, b);
	assert.equal(next(b, r), "take");
	return env;
}
test("自动交接须经双向确认，接手后才可继续或转出；卡片和普通信不携带边界", async (t) => {
	const { a, b, s, r, id, sync, log } = await released(t);
	assert.throws(() => b.box.respond(decision(id, "take"), r), /主会话/);
	assert.equal(b.box.respond(decision(id, "take"), r, point(r, 72)).state, "released");
	assert.equal(b.box.handoffStatus(id, r).next, "wait");
	const result = b.box.waitForTake(id, async () => b.box.finishTake(id, r));
	await sync(b, a);
	assert.deepEqual(b.box.pendingContinuation(r), []);
	assert.equal((await result).state, "taken");
	assert.deepEqual(b.box.pendingContinuation(r), []);
	assert.equal(a.box.handoffStatus(id, s).next, "closed");
	assert.equal(b.box.handoffStatus(id, r).next, "continue");
	assert.equal(b.box.respond(decision(id, "take"), r, point(r, 73)).state, "taken");
	assert.deepEqual(
		log.filter((x) => x.data.point).map((x) => x.data.point),
		[point(s), point(r, 72)],
	);
	assert.deepEqual(log.find((x) => x.id === id).data.permit, { consent: log[0].id, grant: log[1].id });
	assert.doesNotMatch(JSON.stringify(b.box.card(id, r)), /permit|point|conversation/);
	assert.throws(() => a.box.handoff({ ...offer, key: "twice" }, s, point(s)), /已交接/);
	const again = b.box.handoff({ ...offer, to: "desk" }, r, point(r, 90));
	assert.equal(b.box.handoffStatus(id, r).next, "closed");
	await sync(b, a);
	assert.equal(a.box.handoffStatus(again.id, s).next, "ready");
});

test("交接授权与旧信分开，须有新服务、单人实例、按任务分信和提醒，不能靠同步恢复本机授权", async (t) => {
	const {
		nodes: [a, b],
		state,
		ready,
		sync,
		log,
	} = homes(t, "desk", "laptop");
	await ready();
	assert.throws(() => policy(a, true, false), /单人/);
	a.box.configure(topical);
	assert.throws(() => policy(a, true, false), /Homes/);
	state.supported = true;
	state.single = false;
	assert.throws(() => policy(a, true, false), /单人/);
	state.single = true;
	b.box.configure(topical);
	const s = randomUUID();
	const send = () => a.box.handoff(offer, s, point(s));
	policy(a, true, false);
	policy(b, true, false);
	await sync(a, b, a);
	assert.throws(send, /授权/);
	assert.throws(() => a.box.handoffPolicy({ peer: "laptop", revision: "", send: true, receive: true }), /刷新/);
	policy(b, false, true);
	await sync(b, a);
	const { id } = a.box.send({ ...offer, kind: "handoff" }, s);
	assert.equal(a.box.handoffStatus(id, s).next, "manual");
	assert.throws(send, /幂等/);
	assert.equal(a.box.offered(id), false);
	assert.equal(a.box.handoffAccess().peers[0].canSend, true);
	a.receive({ ...log[0], id: "desk/reset", seq: 1000, data: { ...log[0].data, send: false } });
	a.receive(log[0]);
	assert.equal(a.box.handoffAccess().peers[0].canSend, false);
	a.hub.db.exec("DELETE FROM handoff_policies");
	await a.restart();
	assert.equal(a.box.handoffAccess().peers[0].send, false);
	assert.equal(a.box.handoffAccess().peers[0].canSend, false);
});

test("断线时不推进；接管确认迟到，重启后也只补一次继续提醒", async (t) => {
	const { b, r, id, state, sync } = await released(t);
	b.box.respond(decision(id, "take"), r, point(r));
	state.online = false;
	assert.equal(b.box.automatic(id, r), true);
	assert.equal(b.box.fresh(), false);
	assert.equal((await b.box.waitForTake(id, async () => b.box.finishTake(id, r))).state, "released");
	assert.deepEqual(b.box.pendingContinuation(r), []);
	await b.restart();
	state.online = true;
	await sync(b);
	await b.restart();
	assert.deepEqual(b.box.pendingContinuation(r), [id]);
	b.box.continued(id);
	await b.restart();
	assert.deepEqual(b.box.pendingContinuation(r), []);
});

test("发出前撤权阻止原信和排队接管，重新开启不复活；退回照常", async (t) => {
	const { a, s, sync, log } = await pair(t);
	const { id } = a.box.handoff(offer, s, point(s));
	policy(a, false, false);
	assert.throws(() => a.box.handoff(offer, s, point(s)), /授权/);
	policy(a, true, true);
	await a.restart();
	await sync(a);
	assert.equal(
		log.some((x) => x.id === id),
		false,
	);
	assert.deepEqual(read(a), []);
	const env = await released(t);
	const { b, r } = env;
	b.box.respond(decision(env.id, "take"), r, point(r));
	b.box.configure({ ...topical, notify: false });
	b.box.configure(topical);
	assert.equal(b.box.handoffAccess().peers[0].receive, false);
	policy(b, true, true);
	await b.restart();
	await env.sync(b, env.a);
	assert.equal(b.box.automatic(env.id, r), false);
	assert.equal(b.box.handoffStatus(env.id, r).source, undefined);
	assert.throws(() => b.box.respond(decision(env.id, "take"), r, point(r)), /授权/);
	assert.deepEqual(b.box.pendingContinuation(r), []);
	b.box.respond(decision(env.id, "return"), r);
	await env.sync(b, env.a);
	assert.equal(env.a.box.handoffStatus(env.id, env.s).letter.state, "returned");
	assert.equal(
		env.log.some((x) => x.data.action === "take"),
		false,
	);
});

test("换绑不转移交接权，换回也不恢复；允许拒绝", async (t) => {
	const { a, b, s, r, id, topic, sync } = await offered(t);
	assert.throws(() => a.box.handoff({ ...offer, key: "again" }, s, point(s)), /已有交接/);
	const other = randomUUID();
	for (const session of [other, r]) {
		b.box.link({ topic, session });
		await b.restart();
		await sync(b);
		assert.equal(b.box.automatic(id, session), false);
		assert.throws(() => b.box.respond(decision(id, "ready"), session), /授权/);
	}
	b.box.respond(decision(id, "decline"), r);
	await sync(b, a);
	assert.equal(a.box.handoffStatus(id, s).letter.state, "declined");
});

test("对方撤权并重开不能推进既有交接，发件方可取消", async (t) => {
	const { a, b, s, r, id, sync } = await offered(t);
	policy(a, false, false);
	policy(a, true, true);
	await sync(a, b);
	assert.equal(b.box.handoffAccess().peers[0].canReceive, true);
	assert.equal(b.box.automatic(id, r), false);
	assert.throws(() => b.box.respond(decision(id, "ready"), r), /授权/);
	a.box.respond(decision(id, "cancel"), s);
	await sync(a, b);
	assert.equal(b.box.handoffStatus(id, r).letter.state, "cancelled");
});

test("混合主题：自动与手动不能同时放行，未放行时撤权解除占用", async (t) => {
	const { a, b, s, r, sync } = await offered(t);
	const manual = a.box.send({ ...offer, key: "manual", kind: "handoff" }, s);
	await sync(a, b);
	b.box.respond(decision(manual.id, "ready"), r);
	await sync(b, a);
	assert.throws(() => a.box.respond(decision(manual.id, "release"), s), /放行/);
	policy(a, false, false);
	await sync(a, b);
	a.box.respond(decision(manual.id, "release"), s);
	await sync(a, b);
	policy(a, true, true);
	await sync(a, b);
	assert.throws(() => a.box.handoff({ ...offer, key: "second" }, s, point(s)), /已放行/);
	b.box.respond(decision(manual.id, "return"), r);
	await sync(b, a);
	const second = a.box.handoff({ ...offer, key: "second" }, s, point(s));
	await sync(a, b);
	assert.equal(b.box.handoffStatus(second.id, r).next, "ready");
});
test("放行后即使撤权也须等退回才可再交接", async (t) => {
	const { a, b, s, r, id, sync } = await released(t);
	policy(b, false, false);
	policy(b, true, true);
	await sync(b, a);
	assert.throws(() => a.box.handoff({ ...offer, key: "next" }, s, point(s)), /已放行/);
	assert.throws(() => b.box.respond(decision(id, "take"), r, point(r)), /授权/);
	b.box.respond(decision(id, "return"), r);
	await sync(b, a);
	a.box.handoff({ ...offer, key: "next" }, s, point(s));
});

test("更换登记版本后旧页面不能授权，任一方向都必须由双方重新设置", async (t) => {
	const { a, b, id, s, r, state, sync, log } = await offered(t);
	const [{ revision, peer }] = a.box.handoffAccess().peers;
	const original = state.generation;
	assert.equal(log[0].data.revision, original);
	assert.equal(log[1].data.revision, original);
	assert.ok(revision.length <= 256);
	assert.equal(checkValue(TaskAccess, a.box.handoffAccess()), undefined);
	assert.equal(checkValue(PeerPolicy, { revision, peer, send: true, receive: true }), undefined);
	state.generation = "b".repeat(65);
	assert.equal(a.box.automatic(id, s), false);
	assert.equal(b.box.automatic(id, r), false);
	assert.throws(() => a.box.handoffPolicy({ revision, peer, send: true, receive: false }), /刷新/);
	assert.throws(() => a.box.handoffPolicy({ revision, peer, send: false, receive: true }), /刷新/);
	assert.equal(a.box.status().pending, 0);
	assert.notEqual(a.box.handoffAccess().peers[0].revision, revision);
	assert.equal(a.box.handoffAccess().peers[0].send, false);
	assert.equal(b.box.handoffAccess().peers[0].receive, false);
	policy(a, true, true);
	await sync(a, b);
	assert.equal(a.box.handoffAccess().peers[0].canSend, false);
	assert.equal(a.box.handoffAccess().peers[0].canReceive, false);
	assert.equal(log.findLast((x) => x.data.kind === "handoffPolicy").data.revision, state.generation);
	policy(b, false, true);
	await sync(b, a);
	assert.equal(a.box.handoffAccess().peers[0].canSend, true);
	assert.equal(a.box.handoffAccess().peers[0].canReceive, false);
	assert.equal(a.box.automatic(id, s), false);
	assert.equal(b.box.automatic(id, r), false);
	assert.throws(() => a.box.handoffPolicy({ revision, peer, send: false, receive: false }), /刷新/);
});
test("登记版本变化拦截重启后待发的部分授权、原信与接管；手动信仍可发", async (t) => {
	const env = await pair(t);
	const { a, b, s, state, sync, log } = env;
	state.online = false;
	const local = policy(a, true, false);
	assert.equal(local.send, true);
	assert.equal(local.receive, false);
	await a.restart();
	assert.equal(a.box.handoffAccess().peers[0].revision, local.revision);
	state.generation = "b".repeat(65);
	assert.equal(a.box.handoffAccess().peers[0].send, false);
	state.online = true;
	await sync(a);
	assert.equal(a.box.status().pending, 1);
	await sync(a);
	assert.equal(log.length, 3);
	assert.deepEqual([log.at(-1).data.send, log.at(-1).data.receive], [false, false]);
	assert.equal(a.box.status().pending, 0);
	policy(a, true, false);
	policy(b, false, true);
	await sync(a, b, a);
	const pending = a.box.handoff(offer, s, point(s));
	const manual = a.box.send({ ...offer, key: "manual", kind: "handoff" }, s);
	state.generation = "c".repeat(65);
	await a.restart();
	await sync(a, b);
	assert.equal(
		log.some((x) => x.id === pending.id),
		false,
	);
	assert.equal(log.find((x) => x.id === manual.id).data.permit, undefined);
	assert.equal(a.box.handoffStatus(manual.id, s).next, "manual");
	const flow = await released(t);
	flow.b.box.respond(decision(flow.id, "take"), flow.r, point(flow.r));
	flow.state.generation = "b".repeat(65);
	await flow.b.restart();
	await flow.sync(flow.b);
	assert.equal(
		flow.log.some((x) => x.data.action === "take"),
		false,
	);
	assert.deepEqual(flow.b.box.pendingContinuation(flow.r), []);
	flow.b.box.respond(decision(flow.id, "return"), flow.r);
	await flow.sync(flow.b, flow.a);
	assert.equal(flow.a.box.handoffStatus(flow.id, flow.s).letter.state, "returned");
});
test("授权被拒后不恢复旧授权，本地收到服务代发的全关优先于旧事件", async (t) => {
	const { a, state, sync, log } = await pair(t);
	const local = policy(a, false, true);
	assert.equal(local.receive, true);
	state.refuse = ({ data }) => (data.kind === "handoffPolicy" ? 403 : 0);
	await sync(a);
	await a.restart();
	const view = a.box.handoffAccess().peers[0];
	assert.equal(view.send, false);
	assert.equal(view.receive, false);
	assert.notEqual(view.revision, local.revision);
	assert.throws(() => a.box.handoffPolicy({ peer: local.peer, revision: local.revision, send: false, receive: true }), /刷新/);
	state.refuse = () => 0;
	policy(a, true, true);
	await sync(a);
	const latest = log.at(-1);
	assert.equal(a.box.handoffAccess().peers[0].canSend, true);
	a.receive({
		...latest,
		id: "desk/revoked-1",
		key: "revoked-1",
		seq: 100,
		data: { kind: "handoffPolicy", to: "laptop", at: 1, send: false, receive: false },
	});
	a.receive(latest);
	assert.equal(a.box.handoffAccess().peers[0].send, false);
});
test("没有登记版本只能全关，换代前打开的页面仍可关闭同一条本机授权", async (t) => {
	const { a, state, log, sync } = await pair(t);
	const [{ peer, revision }] = a.box.handoffAccess().peers;
	state.generation = undefined;
	assert.equal(a.box.handoffAccess().peers[0].send, false);
	assert.throws(() => policy(a, true, false), /登记版本/);
	assert.throws(() => policy(a, false, true), /登记版本/);
	a.box.handoffPolicy({ peer, revision, send: false, receive: false });
	await a.restart();
	await sync(a);
	const closed = log.at(-1).data;
	assert.equal(closed.send, false);
	assert.equal(closed.receive, false);
	assert.equal("revision" in closed, false);
	state.generation = "a".repeat(65);
	assert.equal(a.box.handoffAccess().peers[0].send, false);
});

test("只关一个方向时，另一个方向须等原登记版本的策略确认后才可用", async (t) => {
	const { a, b, state, sync, log } = await pair(t);
	const partial = policy(a, false, true);
	assert.equal(partial.send, false);
	assert.equal(partial.receive, true);
	assert.equal(partial.canReceive, false);
	await sync(a, b);
	assert.equal(log.at(-1).data.revision, state.generation);
	assert.equal(a.box.handoffAccess().peers[0].canReceive, true);
	assert.equal(a.box.handoffAccess().peers[0].canSend, false);
	assert.equal(b.box.handoffAccess().peers[0].canReceive, false);
	assert.equal(b.box.handoffAccess().peers[0].canSend, true);
});
test("未取得登记版本的页面不能在后台刷新后直接开通", async (t) => {
	const {
		nodes: [a],
		state,
		ready,
	} = homes(t, "desk", "laptop");
	await ready();
	state.supported = true;
	state.generation = undefined;
	a.box.configure(topical);
	const [{ peer, revision }] = a.box.handoffAccess().peers;
	state.generation = "x".repeat(65);
	assert.throws(() => a.box.handoffPolicy({ peer, revision, send: true, receive: false }), /刷新/);
	assert.throws(() => a.box.handoffPolicy({ peer, revision: "", send: true, receive: false }), /刷新/);
	assert.equal(a.box.status().pending, 0);
	assert.equal(policy(a, true, false).send, true);
});

test("非全关策略被拒后补发一次全关；全关被拒不重复，明确的 403 不额外补发", async (t) => {
	for (const status of [409, 403]) {
		const { a, state, sync } = await pair(t);
		const seen = [];
		state.refuse = ({ data }) => {
			seen.push([data.send, data.receive]);
			return status;
		};
		policy(a, true, false);
		await sync(a, a);
		await a.restart();
		await sync(a, a);
		assert.deepEqual(
			seen,
			status === 403
				? [[true, false]]
				: [
						[true, false],
						[false, false],
					],
		);
		assert.equal(a.box.status().pending, 0);
		assert.equal(a.box.handoffAccess().peers[0].send, false);
	}
});
