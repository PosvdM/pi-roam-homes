import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { TaskBook, taskLimits } from "../packages/courier/task-book.ts";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";

const outcomes = ["result", "question", "failed", "stopped", "refused"];
const closing = (kind) => kind === "stopped" || kind === "refused";
const day = taskLimits.lifetime;

/** 服务端规则：核对策略、角色和轮次。返回拒绝时的状态码，0 表示接受。 */
function refusal(log, { device, data }) {
	const event = (id) => log.find((x) => x.id === id);
	const latest = (from, to) => log.findLast((x) => x.data.kind === "policy" && x.device === from && x.data.to === to);
	const paired = ({ device: from, data: { to, consent, grant } }) => {
		const [mine, theirs] = [latest(from, to), latest(to, from)];
		return mine?.id === consent && mine.data.send && theirs?.id === grant && theirs.data.receive;
	};
	if (data.kind === "policy") return 0;
	if (data.kind === "dispatch") return paired({ device, data }) ? 0 : 403;
	const task = event(data.task);
	if (!task) return 403;
	const related = log.filter((x) => x.data.task === data.task);
	const requests = [task, ...related.filter((x) => x.data.kind === "followup")];
	const stopped = related.some((x) => x.data.kind === "stop");
	const ending = (request) => related.find((x) => x.data.request === request && outcomes.includes(x.data.kind));
	const sending = data.kind === "stop" || data.kind === "followup";
	if (device !== (sending ? task.device : task.data.to)) return 403;
	if (data.kind === "stop") return stopped ? 409 : 0;
	if (!closing(data.kind) && (stopped || !paired(task))) return 409;
	if (data.kind === "followup") {
		const last = ending(requests.at(-1).id);
		return requests.length < 4 && last?.id === data.after && ["result", "question"].includes(last.data.kind) ? 0 : 409;
	}
	if (data.request !== requests.at(-1).id || ending(data.request)) return 409;
	return data.kind === "running" && related.some((x) => x.data.kind === "running" && x.data.request === data.request) ? 409 : 0;
}

const off = ({ kind, send, receive }) => kind === "policy" && !send && !receive;
/** Hub 始终放行、不经 beforePush 核对的内容。 */
const always = (data) => data.kind === "stop" || closing(data.kind) || off(data);

/** 内存中的 Homes 服务端与客户端，只模拟任务账本依赖的约定。 */
function homes(t, ...names) {
	const log = [];
	const submitted = new Map();
	const state = { supported: true, refuse: () => 0, revoked: "" };
	const nodes = names.map((device) => {
		const node = { device, online: true, live: false, enabled: true, changes: 0, invalid: 0, sent: [] };
		const reset = () => {
			node.db = new DatabaseSync(":memory:");
			node.saved = new Map();
			node.through = 0;
		};
		reset();
		t.after(() => node.db.close());
		const open = () => {
			const { db } = node;
			let consume;
			let depth = 0;
			node.live = false;
			const deliver = (item) => {
				try {
					consume(structuredClone(item));
				} catch {
					node.invalid++;
				}
			};
			const hub = {
				channel: "tasks",
				db,
				device,
				devices: () => names.filter((name) => name !== state.revoked).map((name) => ({ device: name, online: true, lastSeen: 1 })),
				supportsTasks: () => state.supported,
				live: () => node.live,
				status: () => ({ device, status: "ready", pending: 0, lastSync: 1, problem: "" }),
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
					const items = [...node.saved.values()];
					for (const item of [...items.filter((x) => x.seq).sort((a, b) => a.seq - b.seq), ...items.filter((x) => !x.seq)])
						deliver(item);
				},
				publish(input, commit) {
					assert.match(input.key, /^[A-Za-z0-9_-]{1,64}$/);
					const id = `${device}/${input.key}`;
					const known = node.saved.get(id);
					if (known) {
						assert.ok(isDeepStrictEqual(known.data, input.data), "同键内容不同");
						return known;
					}
					const item = { ...structuredClone(input), id, device, seq: 0 };
					hub.atomic(() => {
						commit?.();
						consume(structuredClone(item));
					});
					node.saved.set(id, item);
					return item;
				},
				async sync() {},
				async close() {},
			};
			node.pull = () => {
				for (const item of log.filter((x) => x.seq > node.through && [x.device, x.data.to].includes(device))) {
					node.through = item.seq;
					if (node.saved.get(item.id)?.seq) continue;
					node.saved.set(item.id, item);
					deliver(item);
				}
				hub.afterPull?.();
			};
			node.push = () => {
				const policy = (x) => x.data.kind === "policy";
				const queue = [...node.saved.values()].filter((x) => !x.seq);
				for (const item of [...queue.filter(policy), ...queue.filter((x) => !policy(x))]) {
					if (!always(item.data) && !hub.beforePush(structuredClone(item))) {
						node.saved.delete(item.id);
						hub.onRejected(structuredClone(item), 0);
						continue;
					}
					node.sent.push(item.data.kind);
					// 被拒后另行提交时，不能在同一个键下更换内容。
					const known = submitted.get(item.id);
					if (known) assert.deepEqual({ ...item.data, at: known.at }, known);
					submitted.set(item.id, structuredClone(item.data));
					const status = state.refuse(item) || refusal(log, item);
					if (status) {
						node.saved.delete(item.id);
						hub.onRejected?.(structuredClone(item), status);
						continue;
					}
					item.seq = log.length * 2 + 1;
					log.push(structuredClone(item));
					deliver(item);
				}
			};
			node.deliver = deliver;
			node.book = new TaskBook(
				hub,
				() => node.changes++,
				() => node.enabled,
			);
		};
		open();
		node.sync = () => {
			if (!node.online) return;
			node.pull();
			node.push();
			node.live = true;
		};
		node.offline = () => {
			node.online = false;
			node.live = false;
		};
		node.restart = async (lost) => {
			if (lost) {
				node.db.close();
				reset();
			}
			open();
			await node.book.start();
		};
		node.peer = (name) => node.book.access(true, [name]).peers[0];
		node.allow = (peer, send, receive) => node.book.policy({ peer, send, receive, revision: node.peer(peer).revision });
		return node;
	});
	const settle = async () => {
		for (let round = 0; round < 3; round++)
			for (const node of nodes) {
				node.sync();
				await Promise.resolve();
				await Promise.resolve();
			}
	};
	return { nodes, log, state, settle };
}

/** desk 可以向 laptop 派发。 */
async function ready(t) {
	const net = homes(t, "desk", "laptop");
	const [a, b] = net.nodes;
	await Promise.all([a.book.start(), b.book.start()]);
	await net.settle();
	a.allow("laptop", true, false);
	b.allow("desk", false, true);
	await net.settle();
	const session = randomUUID();
	const spawn = (key = "k", extra = {}) =>
		a.book.spawn(session, { key, to: "laptop", title: "演示任务", text: "整理示例数据", ...extra });
	const begin = (id, worker = randomUUID()) => {
		const item = b.book.work().find((x) => x.id === id);
		assert.ok(b.book.bind(id, worker));
		assert.ok(b.book.valid(id, item.request));
		b.book.report(id, item.request, "running", "");
		return { ...item, session: worker };
	};
	return { ...net, a, b, session, spawn, begin };
}
const kinds = (node) => node.book.notices().map(({ kind }) => kind);

test("默认关闭；双方都开启并经服务端确认后才能派发，旧版本号和不支持的服务不能启用", async (t) => {
	const {
		nodes: [a, b],
		state,
		settle,
	} = homes(t, "desk", "laptop");
	await Promise.all([a.book.start(), b.book.start()]);
	const closed = { peer: "laptop", send: false, receive: false, revision: "", canSend: false, canReceive: false };
	assert.deepEqual(a.book.access(true, ["laptop"]), { supported: true, enabled: true, peers: [closed] });
	const session = randomUUID();
	const task = { key: "k", to: "laptop", title: "演示", text: "正文" };
	assert.throws(() => a.book.spawn(session, task), /尚未同时允许/);

	state.supported = false;
	assert.throws(() => a.allow("laptop", true, false), /不支持/);
	assert.equal(a.book.access(true, ["laptop"]).supported, false);
	state.supported = true;

	a.allow("laptop", true, false);
	const { revision } = a.peer("laptop");
	assert.match(revision, /^desk\//);
	assert.throws(() => a.book.policy({ peer: "laptop", send: false, receive: false, revision: "" }), /请刷新/);
	a.allow("laptop", true, false);
	assert.equal(a.peer("laptop").revision, revision, "设置未变时不产生新策略");
	b.allow("desk", true, true);
	assert.equal(b.peer("desk").canReceive, false);
	await settle();
	assert.deepEqual([a.peer("laptop").canSend, a.peer("laptop").canReceive], [true, false]);
	assert.deepEqual([b.peer("desk").canSend, b.peer("desk").canReceive], [false, true]);
	assert.equal(a.book.access(false, ["laptop"]).peers[0].canSend, false);
	a.allow("laptop", false, false);
	assert.equal(a.peer("laptop").canSend, false);
	a.allow("laptop", true, false);
	assert.equal(a.peer("laptop").canSend, false, "启用须先经服务端确认");
	assert.throws(() => a.book.spawn(session, task), /尚未同时允许/);
	await settle();
	assert.equal(a.book.spawn(session, task).state, "queued");
});

test("派发、执行、提问、追问和结果依次进行，只通知发起会话，最多四轮", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const { id } = spawn();
	assert.deepEqual(b.book.work(), []);
	await settle();
	assert.equal(a.book.card(session, id).state, "sent");
	const first = begin(id);
	assert.deepEqual([first.text, first.cancel, first.from], ["整理示例数据", false, "desk"]);
	await settle();
	assert.equal(a.book.card(session, id).state, "running");
	assert.deepEqual(kinds(a), []);

	let request = first.request;
	for (let round = 1; round <= taskLimits.rounds; round++) {
		if (round > 1) b.book.report(id, request, "running", "");
		const kind = round % 2 ? "question" : "result";
		b.book.report(id, request, kind, `第 ${round} 轮`);
		b.book.report(id, request, kind, `第 ${round} 轮`);
		assert.throws(() => b.book.report(id, request, kind, "改写"), /不能改写/);
		await settle();
		const [notice, ...rest] = a.book.notices();
		assert.deepEqual([notice.session, notice.kind, notice.request, rest.length], [session, kind, request, 0]);
		assert.equal(JSON.stringify(notice).includes("轮"), false, "通知不含正文");
		a.book.noticed(notice.event);
		assert.deepEqual(a.book.notices(), []);
		const input = { key: `f${round}`, id, after: notice.event, text: `追问 ${round}` };
		if (round === taskLimits.rounds) {
			assert.throws(() => a.book.followup(session, input), /最多 4 轮/);
			break;
		}
		assert.throws(() => a.book.followup(session, { ...input, after: id }), /更新的进展/);
		a.book.followup(session, input);
		assert.equal(a.book.followup(session, input).state, "queued");
		assert.throws(() => a.book.followup(session, { ...input, text: "换内容" }), /另一次追问/);
		assert.throws(() => a.book.followup(session, { ...input, key: "other" }), /尚未返回/);
		await settle();
		b.live = false;
		assert.deepEqual(b.book.work(), [], "已有专用会话也不能在断线时开始新一轮");
		b.live = true;
		const [item] = b.book.work();
		assert.deepEqual([item.id, item.session, item.text], [id, first.session, `追问 ${round}`]);
		request = item.request;
	}
	assert.deepEqual(b.book.notices(), []);
	const sides = [a.book.card(session, id), b.book.card(first.session, id)];
	assert.deepEqual(sides[0], sides[1]);
	assert.equal(sides[0].events.length, 12);
	assert.equal(log.length, 14);
	await a.restart();
	await b.restart();
	assert.deepEqual(a.book.notices(), []);
	assert.deepEqual(a.book.card(session, id), sides[0]);
	assert.equal(b.book.isWorker(first.session), true);
});

test("不同会话的同名同键任务互不混淆，其他会话不能查看、追问、停止或共用专用会话", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const other = randomUUID();
	const input = { key: "k", to: "laptop", title: "演示任务", text: "整理示例数据" };
	const first = spawn();
	const second = a.book.spawn(other, input);
	assert.notEqual(first.id, second.id);
	assert.equal(spawn().id, first.id);
	assert.throws(() => spawn("k", { text: "换内容" }), /幂等键/);
	await settle();
	const [w1, w2] = [begin(first.id), begin(second.id)];
	assert.equal(b.book.bind(first.id, w1.session), true);
	assert.equal(b.book.bind(first.id, randomUUID()), false);
	b.book.report(second.id, w2.request, "result", "第二项");
	await settle();
	assert.deepEqual(
		a.book.notices().map((x) => [x.session, x.id]),
		[[other, second.id]],
	);
	assert.deepEqual(
		a.book.list(session, {}).tasks.map((x) => x.id),
		[first.id],
	);
	assert.deepEqual(a.book.list(session, { id: second.id }).tasks, []);
	assert.equal(a.book.card(session, second.id), null);
	assert.equal(b.book.card(w1.session, second.id), null);
	assert.throws(() => a.book.stop(session, { id: second.id }), /找不到/);
	const after = a.book.notices()[0].event;
	assert.throws(() => a.book.followup(session, { key: "f", id: second.id, after, text: "追问" }), /找不到/);
	assert.throws(() => b.book.spawn(w1.session, { ...input, to: "desk" }), /不能派发/);

	const third = spawn("third");
	await settle();
	assert.equal(b.book.bind(third.id, w1.session), false);
	assert.equal(b.book.bind(third.id, "not-a-session"), false);
	a.allow("laptop", true, true);
	b.allow("desk", true, true);
	await settle();
	const mine = randomUUID();
	b.book.spawn(mine, { ...input, to: "desk" });
	const fourth = spawn("fourth");
	await settle();
	assert.equal(b.book.bind(fourth.id, mine), false, "发起过任务的会话不能用于执行");
});

test("缓存不是最新时不启动任务；断线和重启不影响已开始的任务", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const running = spawn("running");
	await settle();
	const { request, session: worker } = begin(running.id);
	const waiting = spawn("waiting");
	await settle();
	b.offline();
	assert.deepEqual(
		b.book.work().map((x) => x.id),
		[running.id],
	);
	assert.equal(b.book.bind(waiting.id, randomUUID()), false);
	assert.equal(b.book.valid(running.id, request), true);
	await b.restart();
	assert.deepEqual(
		b.book.work().map((x) => x.id),
		[running.id],
	);
	a.book.stop(session, { id: running.id });
	b.online = true;
	await settle();
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.session, x.cancel]),
		[
			[running.id, worker, true],
			[waiting.id, undefined, false],
		],
	);
	const book = new TaskBook(
		{ db: new DatabaseSync(":memory:"), device: "x", start: async () => {}, close: async () => {} },
		() => {},
		() => true,
	);
	await book.start();
	assert.deepEqual(book.work(), []);
	assert.equal(book.access(true, []).supported, false);
	await book.close();
});

test("停止未启动的任务不建会话；停止执行中的任务只回报固定说明", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const early = spawn("early");
	a.book.stop(session, { id: early.id });
	assert.equal(a.book.stop(session, { id: early.id }).state, "stopping");
	await settle();
	assert.equal(log.length, 2, "尚未送达的派发直接取消，不发送派发和停止请求");
	assert.deepEqual(kinds(a), ["stopped"]);
	await a.restart();
	assert.deepEqual(
		a.book.card(session, early.id).events.map((x) => x.kind),
		["dispatch", "stopped"],
	);
	assert.equal(spawn("early").state, "stopped");

	const sent = spawn("sent");
	a.sync();
	a.book.stop(session, { id: sent.id });
	await settle();
	assert.deepEqual(b.book.work(), []);
	assert.equal(a.book.card(session, sent.id).state, "stopped");

	const late = spawn("late");
	await settle();
	const { request } = begin(late.id);
	await settle();
	a.book.stop(session, { id: late.id });
	await settle();
	assert.equal(b.book.valid(late.id, request), false);
	assert.equal(b.book.work()[0].cancel, true);
	b.book.report(late.id, request, "result", "不应送达");
	b.book.report(late.id, request, "stopped", "已停止");
	assert.deepEqual(b.book.work(), []);
	await settle();
	const view = a.book.card(session, late.id);
	assert.equal(view.state, "stopped");
	assert.equal(JSON.stringify(view).includes("不应送达"), false);
	assert.deepEqual(kinds(a), ["stopped", "stopped", "stopped"]);
});

test("结果与停止同时发生时，以服务端顺序为准；结果被拒后另行收尾", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const { id } = spawn();
	await settle();
	const { request } = begin(id);
	await settle();
	a.book.stop(session, { id });
	a.sync();
	b.book.report(id, request, "result", "迟到的结果");
	b.pull();
	assert.deepEqual(b.book.work(), []);
	await settle();
	assert.equal(a.book.card(session, id).state, "stopped");
	assert.deepEqual(
		log.filter((x) => x.data.request === request).map((x) => x.data.kind),
		["running", "stopped"],
	);

	const done = spawn("done");
	await settle();
	const item = begin(done.id);
	b.book.report(done.id, item.request, "result", "完成");
	await settle();
	assert.equal(a.book.stop(session, { id: done.id }).state, "result");
	const after = a.book.card(session, done.id).events.find((x) => x.kind === "result").id;
	assert.throws(() => a.book.followup(session, { key: "f", id: done.id, after, text: "追问" }), /已经结束/);
	await settle();
	assert.deepEqual(b.book.work(), []);
});

test("断线时停用立即生效；重新启用后旧任务不恢复，新任务可以派发", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const [active, waiting] = [spawn("active"), spawn("waiting")];
	await settle();
	const { request } = begin(active.id);
	await settle();
	b.offline();
	b.allow("desk", false, false);
	assert.equal(b.book.valid(active.id, request), false);
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.cancel]),
		[[active.id, true]],
	);
	await b.restart();
	assert.equal(b.peer("desk").canReceive, false);
	b.allow("desk", false, true);
	b.online = true;
	await settle();
	assert.equal(b.peer("desk").canReceive, true);
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.cancel]),
		[[active.id, true]],
	);
	b.book.report(active.id, request, "stopped", "");
	await settle();
	assert.equal(a.book.card(session, active.id).state, "stopped");
	assert.equal(a.book.card(session, waiting.id).state, "refused");
	const fresh = spawn("fresh");
	await settle();
	assert.deepEqual(
		b.book.work().map((x) => x.id),
		[fresh.id],
	);
	a.allow("laptop", false, false);
	await settle();
	assert.deepEqual(b.book.work(), []);
	assert.equal(a.book.card(session, fresh.id).state, "refused");
});

test("停用请求被服务端拒绝时，本机仍然保持停用", async (t) => {
	const { b, spawn, settle, state, log } = await ready(t);
	spawn();
	await settle();
	state.refuse = ({ data }) => (data.kind === "policy" ? 403 : 0);
	b.book.suspend();
	await settle();
	b.book.suspend();
	const pending = [...b.saved.values()].filter((x) => x.data.kind === "policy" && !x.seq);
	assert.deepEqual(pending, [], "不重复提交停用请求");
	assert.equal(b.peer("desk").canReceive, false);
	assert.deepEqual(b.book.work(), []);
	await b.restart();
	await settle();
	assert.equal(b.peer("desk").canReceive, false);
	state.refuse = () => 0;
	b.book.suspend();
	await settle();
	assert.ok(off(log.at(-1).data), "下次运行时重新提交停用请求");
});

test("suspend 关闭全部授权并停止通知，重新启用后不补发", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const done = spawn("done");
	await settle();
	const item = begin(done.id);
	b.book.report(done.id, item.request, "result", "完成");
	const active = spawn("active");
	await settle();
	begin(active.id);
	await settle();
	assert.deepEqual(kinds(a), ["result"]);
	a.offline();
	a.book.suspend();
	a.book.suspend();
	assert.deepEqual(a.book.notices(), []);
	assert.throws(() => spawn("next"), /尚未同时允许/);
	await a.restart();
	assert.equal(a.peer("laptop").send, false);
	a.online = true;
	await settle();
	assert.equal(log.filter((x) => x.device === "desk" && x.data.kind === "policy").length, 2);
	const [cancelled] = b.book.work();
	assert.deepEqual([cancelled.id, cancelled.cancel], [active.id, true]);
	b.book.report(active.id, cancelled.request, "stopped", "已停止");
	a.allow("laptop", true, false);
	await settle();
	assert.deepEqual(a.book.notices(), []);
	assert.equal(a.book.card(session, done.id).state, "result");
	spawn("again");
	await settle();
	assert.equal(b.book.work().length, 1);
});

test("重建缓存后，网络事件不能恢复授权、会话绑定或重新执行", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const [active, waiting] = [spawn("active"), spawn("waiting")];
	await settle();
	const { session: worker } = begin(active.id);
	await settle();
	await a.restart(true);
	a.sync();
	assert.equal(a.book.card(session, active.id), null);
	assert.deepEqual(a.book.list(session, {}).tasks, []);
	assert.deepEqual(a.book.notices(), []);
	assert.throws(() => spawn("active"), /找不到/);
	assert.deepEqual([a.peer("laptop").send, a.peer("laptop").revision], [false, ""]);

	await b.restart(true);
	b.sync();
	assert.deepEqual(b.book.work(), []);
	assert.equal(b.peer("desk").canReceive, false);
	assert.equal(b.book.isWorker(worker), false);
	assert.equal(b.book.bind(waiting.id, randomUUID()), false);
	b.allow("desk", false, true);
	a.allow("laptop", true, false);
	await settle();
	assert.deepEqual(b.book.work(), []);
});

test("恢复旧缓存后，已执行过的任务不在新会话中重新执行", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const { id } = spawn();
	await settle();
	begin(id);
	await settle();
	b.db.exec("DELETE FROM task_workers");
	assert.deepEqual(b.book.work(), []);
	await settle();
	assert.equal(a.book.card(session, id).state, "refused");
});

test("到期的任务不启动；发起方记为过期后，迟到的结果不改变状态", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
	const { a, b, session, spawn, begin, settle } = await ready(t);
	const [active, waiting] = [spawn("active"), spawn("waiting")];
	await settle();
	const { request, expires } = begin(active.id);
	assert.equal(expires, Date.now() + day);
	await settle();
	b.offline();
	t.mock.timers.setTime(expires - 1);
	assert.equal(b.book.valid(active.id, request), true);
	t.mock.timers.setTime(expires);
	assert.equal(b.book.valid(active.id, request), false);
	assert.equal(b.book.work()[0].cancel, true);
	b.book.report(active.id, request, "result", "迟到的结果");
	a.offline();
	assert.deepEqual(a.book.notices(), [], "断线时不判定过期");
	a.online = true;
	a.sync();
	assert.deepEqual(kinds(a), ["expired", "expired"]);
	for (const { event } of a.book.notices()) a.book.noticed(event);
	b.online = true;
	await settle();
	assert.deepEqual(b.book.work(), []);
	await a.restart();
	await settle();
	const view = a.book.card(session, active.id);
	assert.deepEqual([view.state, view.events.at(-1).text], ["expired", "迟到的结果"]);
	assert.equal(a.book.card(session, waiting.id).state, "expired");
	assert.deepEqual(a.book.notices(), []);
	assert.throws(
		() => a.book.followup(session, { key: "f", id: active.id, after: view.events.at(-1).id, text: "追问" }),
		/已经结束/,
	);
});

test("对方时钟超前过多时拒绝执行", async (t) => {
	const start = Date.UTC(2030, 0, 1);
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const { a, b, session, spawn, settle } = await ready(t);
	t.mock.timers.setTime(start + taskLimits.skew + 1);
	const { id } = spawn();
	t.mock.timers.setTime(start);
	await settle();
	assert.deepEqual(b.book.work(), []);
	await settle();
	assert.equal(a.book.card(session, id).state, "refused");
});

test("派发或追问被服务端拒绝时通知失败，重启后仍可查看，不会重新派发", async (t) => {
	const { a, b, session, spawn, begin, settle } = await ready(t);
	b.allow("desk", false, false);
	b.sync();
	const { id } = spawn();
	a.push();
	assert.deepEqual(kinds(a), ["failed"]);
	await a.restart();
	const view = a.book.card(session, id);
	assert.deepEqual([view.state, view.events.map((x) => x.kind)], ["failed", ["dispatch", "failed"]]);
	assert.equal(spawn().state, "failed");
	a.book.noticed(a.book.notices()[0].event);
	assert.equal(a.book.stop(session, { id }).state, "failed");

	b.allow("desk", false, true);
	await settle();
	const next = spawn("next");
	await settle();
	const { request } = begin(next.id);
	b.book.report(next.id, request, "question", "选哪一项？");
	await settle();
	b.allow("desk", false, false);
	b.sync();
	const after = a.book.notices()[0].event;
	a.book.followup(session, { key: "f", id: next.id, after, text: "第一项" });
	a.push();
	await settle();
	assert.equal(a.book.card(session, next.id).state, "failed");
	assert.deepEqual(kinds(a), ["failed"]);
	assert.deepEqual(b.book.work(), []);
});

test("过长、为空和疑似含凭据的内容不发送，也不截断", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const secret = "token=abcdef123456";
	for (const extra of [{ text: secret }, { title: secret }, { text: " " }, { title: " " }, { title: "长".repeat(81) }])
		assert.throws(() => spawn("bad", extra));
	assert.throws(() => spawn("bad", { text: "长".repeat(taskLimits.text + 1) }), /不能超过/);
	assert.throws(() => spawn(secret));
	const states = {};
	for (const [name, text] of Object.entries({ long: "长".repeat(taskLimits.text + 1), empty: " ", secret })) {
		const { id } = spawn(name);
		await settle();
		const { request } = begin(id);
		b.book.report(id, request, "result", text);
		b.book.report(id, request, "result", text);
		await settle();
		states[name] = a.book.card(session, id).state;
	}
	assert.deepEqual(states, { long: "failed", empty: "failed", secret: "refused" });
	assert.equal(JSON.stringify(log).includes("abcdef123456"), false);
	const { id } = spawn("fits", { text: "长".repeat(taskLimits.text) });
	await settle();
	const { request } = begin(id);
	b.book.report(id, request, "stopped", "长".repeat(taskLimits.reason + 1));
	await settle();
	assert.equal(a.book.card(session, id).events.at(-1).text, "任务已终止。");
});

test("列表按总量截取，按编号查询始终完整；同时派出的任务数有上限", async (t) => {
	const { a, session, spawn, settle } = await ready(t);
	const text = "长".repeat(taskLimits.text);
	const ids = Array.from({ length: taskLimits.outgoing }, (_, i) => spawn(`k${i}`, { text }).id);
	assert.throws(() => spawn("more"), /最多同时派出/);
	await settle();
	const { tasks } = a.book.list(session, {});
	assert.ok(tasks.length > 1 && tasks.length < ids.length);
	assert.ok(Buffer.byteLength(JSON.stringify(tasks)) <= taskLimits.listBytes);
	assert.equal(tasks[0].id, ids.at(-1));
	assert.equal(a.book.list(session, { id: ids[0] }).tasks[0].events[0].text, text);
});

test("伪造角色、旧策略和格式错误的事件不进入执行队列", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const { id } = spawn();
	await settle();
	const [consent, grant] = log.filter((x) => x.data.kind === "policy").map((x) => x.id);
	const at = Date.now();
	const dispatch = { to: "laptop", at, kind: "dispatch", consent, grant, title: "演示", text: "正文", expires: at + day };
	let seq = 1000;
	const forge = (data, device = "desk") => {
		const key = randomUUID();
		b.deliver({ id: `${device}/${key}`, key, device, seq: seq++, data });
	};
	forge({ ...dispatch, expires: at + day + 1 });
	forge({ ...dispatch, grant: consent });
	forge({ ...dispatch, tools: ["bash"] });
	forge(dispatch, "phone");
	forge({ to: "laptop", at, kind: "result", task: id, request: id, text: "伪造" });
	forge({ to: "laptop", at, kind: "stop", task: id }, "phone");
	forge({ to: "laptop", at, kind: "message", text: "普通信件" });
	assert.equal(b.invalid, 4);
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.cancel]),
		[[id, false]],
	);

	begin(id);
	await settle();
	const report = (device) => {
		const key = randomUUID();
		const data = { to: "desk", at, kind: "result", task: id, request: id, text: "不应显示" };
		a.deliver({ id: `${device}/${key}`, key, device, seq: seq++, data });
	};
	report("phone");
	assert.equal(a.book.card(session, id).state, "running", "其他设备不能代为回报");
	a.book.stop(session, { id });
	a.push();
	report("laptop");
	assert.equal(a.book.card(session, id).state, "stopping", "停止后不接受执行内容");
	assert.deepEqual(a.book.notices(), []);
});

test("变化在事务结束后合并通知，关闭后不再通知", async (t) => {
	const { a, spawn, settle } = await ready(t);
	const before = a.changes;
	spawn("one");
	spawn("two");
	assert.equal(a.changes, before);
	await Promise.resolve();
	assert.equal(a.changes, before + 1);
	await settle();
	const last = a.changes;
	spawn("three");
	await a.book.close();
	await Promise.resolve();
	assert.equal(a.changes, last);
});

test("断线期间过期、停用或撤权的派发和追问不发送旧正文", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const asked = spawn("asked");
	await settle();
	const { request } = begin(asked.id);
	b.book.report(asked.id, request, "question", "选哪一项？");
	await settle();
	const [{ event }] = a.book.notices();
	a.book.noticed(event);

	a.offline();
	const { id, state } = spawn("expired");
	assert.equal(state, "queued");
	a.book.followup(session, { key: "f", id: asked.id, after: event, text: "不应送达" });
	t.mock.timers.tick(day);
	a.online = true;
	await settle();
	assert.equal(a.book.card(session, id).state, "expired");
	assert.equal(a.book.card(session, asked.id).state, "expired");
	assert.deepEqual(kinds(a), ["expired", "expired"]);
	for (const notice of a.book.notices()) a.book.noticed(notice.event);

	const cancelled = spawn("cancelled");
	a.book.stop(session, { id: cancelled.id });
	t.mock.timers.tick(day);
	assert.deepEqual(a.book.notices(), []);
	await settle();
	assert.deepEqual(kinds(a), ["stopped"]);
	a.book.noticed(a.book.notices()[0].event);

	const revoked = spawn("revoked");
	b.allow("desk", false, false);
	b.sync();
	await settle();
	assert.equal(a.book.card(session, revoked.id).state, "failed");
	assert.match(a.book.card(session, revoked.id).events.at(-1).text, /请求未发送/);
	assert.deepEqual(kinds(a), ["failed"]);
	b.allow("desk", false, true);
	await settle();

	const disabled = spawn("disabled");
	a.enabled = false;
	assert.throws(() => spawn("next"), /请先/);
	assert.deepEqual(a.book.notices(), []);
	await a.restart();
	await settle();
	a.enabled = true;
	await settle();
	assert.equal(a.book.card(session, disabled.id).state, "failed");
	assert.deepEqual(a.sent, ["policy", "dispatch"]);
	assert.equal(JSON.stringify(log).includes("不应送达"), false);
	await a.restart();
	assert.equal(a.book.card(session, disabled.id).events[0].text, "整理示例数据", "未送达的内容仍可在本机查看");
});

test("追问送达前停止任务时，不发送追问，保留上一轮结果", async (t) => {
	const { a, b, session, spawn, begin, settle, log, state } = await ready(t);
	const { id } = spawn();
	await settle();
	const { request } = begin(id);
	b.book.report(id, request, "result", "完成");
	await settle();
	const [{ event }] = a.book.notices();
	a.book.noticed(event);
	a.book.followup(session, { key: "f", id, after: event, text: "不应送达" });
	a.book.stop(session, { id });
	// 停止请求未被接受时，撤回的追问也不显示为失败。
	state.refuse = ({ data }) => (data.kind === "stop" ? 409 : 0);
	a.push();
	assert.equal(a.book.card(session, id).state, "result");
	assert.deepEqual(a.book.notices(), []);
	state.refuse = () => 0;
	a.book.stop(session, { id });
	await settle();
	assert.equal(a.book.card(session, id).state, "result");
	assert.equal(log.at(-1).data.kind, "stop");
	assert.equal(JSON.stringify(log).includes("不应送达"), false);
	assert.deepEqual(a.book.notices(), []);
	assert.deepEqual(b.book.work(), []);
});

test("取消时派发其实已经送达的，确认后补发一次停止请求", async (t) => {
	const { a, b, session, spawn, settle, log, state } = await ready(t);
	for (const withdrawn of [false, true]) {
		const { id } = spawn(`k${withdrawn}`);
		const item = structuredClone(a.saved.get(id));
		a.book.stop(session, { id });
		if (withdrawn) {
			a.sync();
			assert.equal(a.book.card(session, id).state, "stopped");
		}
		// 服务端已收下请求，但客户端没有收到回执。
		log.push({ ...item, seq: log.length * 2 + 1 });
		a.pull();
		assert.equal(a.book.card(session, id).state, "stopping");
		await settle();
		await settle();
		assert.deepEqual(b.book.work(), []);
		assert.equal(a.book.card(session, id).state, "stopped");
		assert.equal(log.filter((x) => x.data.kind === "stop" && x.data.task === id).length, 1);
	}

	const { id } = spawn("refused");
	log.push({ ...structuredClone(a.saved.get(id)), seq: log.length * 2 + 1 });
	a.book.stop(session, { id });
	b.offline();
	state.refuse = ({ data }) => (data.kind === "stop" ? 409 : 0);
	a.sent = [];
	for (let i = 0; i < 5; i++) await settle();
	assert.deepEqual(a.sent, ["stop"], "停止请求被拒后不反复提交");
});

test("停用、停止或撤权后，待发的执行报告不送出，改为一次收尾", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const cases = {
		disabled: () => {
			b.enabled = false;
		},
		stopped: (id) => {
			a.book.stop(session, { id });
			a.sync();
		},
		revoked: () => {
			a.allow("laptop", false, false);
			a.sync();
		},
	};
	for (const [name, change] of Object.entries(cases)) {
		const { id } = spawn(name);
		await settle();
		const { request } = begin(id);
		b.offline();
		b.book.report(id, request, "result", "不应送达");
		change(id);
		b.sent = [];
		b.online = true;
		await settle();
		b.enabled = true;
		await settle();
		assert.deepEqual(b.sent, ["stopped"], name);
		assert.equal(a.book.card(session, id).state, "stopped");
		assert.deepEqual(b.book.work(), []);
	}
	assert.equal(JSON.stringify(log).includes("不应送达"), false);
});

test("开始执行的报告在送出前撤回后，不重新启动这一轮", async (t) => {
	const { b, spawn, begin, settle } = await ready(t);
	const { id } = spawn();
	await settle();
	const { session: worker } = begin(id);
	b.enabled = false;
	b.push();
	b.enabled = true;
	assert.deepEqual(
		b.book.work().map((x) => [x.session, x.cancel]),
		[[worker, true]],
	);

	// 撤回 running 之后恢复启用，已排队的结果也不能送出。
	const next = spawn("next");
	await settle();
	begin(next.id);
	b.book.report(next.id, next.id, "result", "不应送达");
	let checks = 0;
	Object.defineProperty(b, "enabled", { get: () => checks++ > 0 });
	b.sent = [];
	b.push();
	assert.deepEqual(b.sent, []);
});

test("执行状态区分待确认和已确认，每轮重新计算；断线不改变已确认的状态", async (t) => {
	const { a, b, session, spawn, begin, settle, log } = await ready(t);
	const flags = () => b.book.work().map((x) => [x.started, x.confirmed, x.fresh, x.cancel]);
	const { id } = spawn();
	await settle();
	assert.deepEqual(flags(), [[false, false, true, false]]);
	const { session: worker } = begin(id);
	assert.deepEqual(flags(), [[true, false, true, false]]);
	b.offline();
	await b.restart();
	assert.deepEqual(flags(), [[true, false, false, false]], "断线重启后仍在等待确认");

	// 服务端已接受报告，但回执丢失。下次拉取时确认，不重复提交。
	const pending = [...b.saved.values()].find((x) => x.data.kind === "running");
	log.push({ ...structuredClone(pending), seq: log.length * 2 + 1 });
	b.online = true;
	b.sent = [];
	await settle();
	assert.deepEqual(b.sent, []);
	assert.deepEqual(flags(), [[true, true, true, false]]);
	b.offline();
	await b.restart();
	assert.deepEqual(flags(), [[true, true, false, false]]);
	assert.equal(b.book.valid(id, id), true);

	b.online = true;
	await settle();
	b.book.report(id, id, "question", "选哪一项？");
	await settle();
	const [{ event }] = a.book.notices();
	a.book.followup(session, { key: "f", id, after: event, text: "第一项" });
	await settle();
	assert.deepEqual(flags(), [[false, false, true, false]], "上一轮的确认不用于新一轮");
	begin(id, worker);
	await settle();
	assert.deepEqual(flags(), [[true, true, true, false]]);
	b.enabled = false;
	assert.deepEqual(flags(), [[true, true, true, true]]);
	b.book.suspend();
	b.enabled = true;
	assert.deepEqual(flags(), [[true, true, true, true]], "重新启用后，旧授权仍然无效");
});

test("等待确认期间被拒、停用或撤权的一轮不会变为已确认", async (t) => {
	const { a, b, spawn, begin, settle, state } = await ready(t);
	const cases = {
		refused: () => {
			state.refuse = ({ data }) => (data.kind === "running" ? 403 : 0);
		},
		revoked: () => {
			a.allow("laptop", false, false);
			a.push();
		},
		disabled: () => {
			b.enabled = false;
			b.book.suspend();
		},
	};
	for (const [name, change] of Object.entries(cases)) {
		const { id } = spawn(name);
		await settle();
		begin(id);
		change();
		b.sync();
		const [item, ...rest] = b.book.work();
		assert.deepEqual([item.id, item.confirmed, item.cancel, rest.length], [id, false, true, 0], name);
		assert.equal(b.book.valid(id, id), false);
		b.book.report(id, id, "stopped", "已停止");
		assert.deepEqual(b.book.work(), [], "收尾后不再等待确认");
		state.refuse = () => 0;
		b.enabled = true;
		a.allow("laptop", true, false);
		b.allow("desk", false, true);
		await settle();
	}
});

test("发起设备被撤销后不启动旧派发；服务端拒绝开始执行的报告后必须停止", async (t) => {
	const { a, b, session, spawn, begin, settle, state } = await ready(t);
	const first = spawn("first");
	await settle();
	const { session: worker } = begin(first.id);
	const queued = spawn("queued");
	a.sync();
	a.offline();
	state.revoked = "desk";
	state.refuse = ({ data }) => (data.kind === "running" ? 403 : 0);
	b.pull();
	assert.equal(b.book.bind(queued.id, randomUUID()), false);
	await settle();
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.session, x.cancel]),
		[[first.id, worker, true]],
	);

	state.revoked = "";
	a.online = true;
	await settle();
	assert.equal(a.book.card(session, queued.id).state, "refused");
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.cancel]),
		[[first.id, true]],
		"设备恢复后，被拒的一轮也不继续",
	);
	assert.equal(b.book.valid(first.id, first.id), false);
});

test("已开始的任务过期后仍可送出结果，从未开始的不送出", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 0, 1) });
	const { b, spawn, begin, settle } = await ready(t);
	const [started, silent, pending, early] = ["started", "silent", "pending", "early"].map((key) => spawn(key));
	await settle();
	begin(started.id);
	await settle();
	b.book.report(started.id, started.id, "result", "完成");
	assert.ok(b.book.bind(silent.id, randomUUID()));
	b.book.report(silent.id, silent.id, "result", "完成");
	begin(pending.id);
	begin(early.id);
	t.mock.timers.tick(day);
	b.book.report(early.id, early.id, "result", "未经确认的结果");
	b.sent = [];
	b.push();
	assert.deepEqual(b.sent, ["result", "stopped"]);
	const item = b.book.work().find((x) => x.id === pending.id);
	assert.deepEqual([item.started, item.confirmed, item.cancel], [false, false, true], "确认前过期的不再启动");
});

test("停用后重启时，不发送待确认的开启策略，并关闭服务端此前的有效授权", async (t) => {
	const { a, b, session, spawn, settle, log } = await ready(t);
	a.offline();
	a.allow("laptop", true, true);
	a.enabled = false;
	assert.throws(() => a.book.policy({ ...a.peer("laptop"), peer: "other", revision: "" }), /请先/);
	await a.restart();
	a.online = true;
	a.sent = [];
	a.sync();
	assert.deepEqual(a.sent, []);
	assert.equal(a.peer("laptop").send, false);
	for (let i = 0; i < 3; i++) {
		a.book.suspend();
		await settle();
	}
	assert.deepEqual(a.sent, ["policy"]);
	assert.ok(off(log.at(-1).data));
	assert.equal(b.peer("desk").canReceive, false);

	a.enabled = true;
	await settle();
	assert.equal(a.peer("laptop").canSend, false);
	a.allow("laptop", true, false);
	a.allow("laptop", false, false);
	a.allow("laptop", true, false);
	a.sent = [];
	await settle();
	assert.deepEqual(a.sent, ["policy", "policy"], "只发送停用和最后一次开启");
	assert.equal(a.peer("laptop").canSend, true);
	assert.equal(a.book.card(session, spawn().id).state, "queued");
});

/** 本机回环地址上的 Homes 服务和两台设备，使用真实的 Hub 和数据库。 */
async function loopback(t) {
	const root = fileURLToPath(new URL("../.tmp", import.meta.url));
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(join(root, "task-book-"));
	const server = join(dir, "server");
	mkdirSync(server);
	const tokens = ["desk", "laptop"].map((name) => [name, registerDevice(server, name)]);
	let home = await startHomes({ dir: server, port: 0 });
	const { url } = home;
	const open = async (node) => {
		node.hub = openHub("tasks", join(dir, node.name));
		node.book = new TaskBook(
			node.hub,
			() => {},
			() => node.enabled,
		);
		await node.book.start();
	};
	const nodes = [];
	for (const [name, token] of tokens) {
		mkdirSync(join(dir, name));
		configureHub(join(dir, name), { url, device: name, token });
		const node = { name, enabled: true, sync: () => node.hub.sync() };
		node.restart = async () => {
			await node.book.close();
			await open(node);
		};
		node.allow = (peer, send, receive) => {
			const { revision } = node.book.access(true, [peer]).peers[0];
			node.book.policy({ peer, send, receive, revision });
		};
		await open(node);
		nodes.push(node);
	}
	t.after(async () => {
		for (const node of nodes) await node.book.close();
		await home.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const [a, b] = nodes;
	const settle = async () => {
		for (let round = 0; round < 4; round++) for (const node of nodes) await node.sync();
	};
	const until = async (ready) => {
		for (let i = 0; i < 100; i++) {
			if (ready()) return;
			await delay(20);
			await settle();
		}
		assert.fail(`等待超时：${ready}`);
	};
	await settle();
	a.allow("laptop", true, false);
	b.allow("desk", false, true);
	await settle();
	const session = randomUUID();
	return {
		a,
		b,
		settle,
		until,
		revoke: (name) => revokeDevice(server, name),
		log: () => readSnapshot(server).tasks ?? [],
		async down() {
			await home.close();
			await settle();
			assert.deepEqual([a.hub.live(), b.hub.live()], [false, false]);
		},
		async up() {
			home = await startHomes({ dir: server, port: Number(new URL(url).port) });
			await until(() => a.hub.live() && b.hub.live());
			await settle();
		},
		spawn: (key, text = "整理示例数据") => a.book.spawn(session, { key, to: "laptop", title: "演示任务", text }),
		stop: (id) => a.book.stop(session, { id }),
		state: (id) => a.book.card(session, id).state,
		begin(id) {
			const item = b.book.work().find((x) => x.id === id);
			assert.ok(b.book.bind(id, item.session ?? randomUUID()));
			b.book.report(id, item.request, "running", "");
			return item.request;
		},
	};
}

test("真实 Hub：断网期间取消、停用和撤权后，重新连接时不发送排队的旧正文", async (t) => {
	const { a, b, settle, until, log, down, up, spawn, stop, state, begin } = await loopback(t);
	const secret = "不应送达";

	await down();
	const cancelled = spawn("cancelled", secret);
	stop(cancelled.id);
	assert.equal(state(cancelled.id), "stopping");
	await up();
	await until(() => state(cancelled.id) === "stopped");
	assert.equal(log().length, 2);

	const active = spawn("active");
	await settle();
	const request = begin(active.id);
	const flags = () => b.book.work().map((x) => [x.started, x.confirmed, x.fresh, x.cancel]);
	assert.deepEqual(flags(), [[true, false, true, false]]);
	await settle();
	assert.deepEqual(flags(), [[true, true, true, false]]);
	await down();
	assert.deepEqual(flags(), [[true, true, false, false]]);
	b.book.report(active.id, request, "result", secret);
	b.enabled = false;
	await b.restart();
	await up();
	await until(() => state(active.id) === "stopped");
	b.book.suspend();
	await settle();
	assert.equal(a.book.access(true, ["laptop"]).peers[0].canSend, false);

	b.enabled = true;
	b.allow("desk", false, true);
	await settle();
	await down();
	const queued = spawn("queued", secret);
	a.allow("laptop", true, true);
	a.enabled = false;
	await a.restart();
	const before = log().length;
	await up();
	assert.equal(log().length, before, "停用检查前也不发送派发和开启策略");
	a.book.suspend();
	await settle();
	assert.deepEqual([log().length, log().at(-1).data.send], [before + 1, false]);
	assert.equal(b.book.access(true, ["desk"]).peers[0].canReceive, false);
	a.enabled = true;
	await a.restart();
	for (let i = 0; i < 3; i++) await settle();
	assert.equal(state(queued.id), "failed");
	assert.deepEqual(b.book.work(), []);
	assert.equal(log().length, before + 1);
	assert.equal(JSON.stringify(log()).includes(secret), false);
	for (const { hub } of [a, b]) assert.deepEqual([hub.status().pending, hub.status().problem], [0, ""]);
});

test("真实 Hub：发起设备的令牌撤销后，不启动待收的旧派发，已开始的须停止", async (t) => {
	const { a, b, until, revoke, log, spawn, begin } = await loopback(t);
	const active = spawn("active");
	await until(() => b.book.work().length === 1);
	const waiting = spawn("waiting");
	await a.sync();
	revoke("desk");
	// 对端在本机同步之后才被撤销，由服务端拒绝开始执行的报告。
	const request = begin(active.id);
	await until(() => b.book.work().some((x) => x.cancel));
	assert.deepEqual(
		b.book.work().map((x) => [x.id, x.confirmed, x.cancel]),
		[[active.id, false, true]],
	);
	assert.equal(b.book.valid(waiting.id, waiting.id), false);
	assert.equal(b.book.bind(waiting.id, randomUUID()), false);
	b.book.report(active.id, request, "stopped", "已停止");
	await b.sync();
	assert.deepEqual(b.book.work(), []);
	assert.equal(log().filter((x) => x.data.kind === "running").length, 0);
});
