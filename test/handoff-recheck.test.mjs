import assert from "node:assert/strict";
import { subscribe } from "node:diagnostics_channel";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { deliver } from "../packages/courier/card-access.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { Reminders } from "../packages/courier/notice.ts";
import { registerDevice, startHomes } from "../services/homes/server.mjs";
import { listenProxy } from "./proxy-listen.mjs";
import { ctx, eventually, sessionWorker } from "./roam.mjs";

const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const S = "00000000-0000-4000-8000-000000000001";
const R = "00000000-0000-4000-8000-000000000002";
const point = (session, entry) => ({ session, conversation: "1", entry });

/** Hub 只报告无法连接。记下最近一次网络错误的原因，断言失败时一并显示。 */
let cause = "";
subscribe("undici:request:error", ({ request, error }) => {
	cause = `${request.method} ${request.path}：${error.code ?? ""} ${error.message}`;
});

/** 真实的 Homes 服务和 Hub。laptop 经转发入口连接，down 模拟断线，stripped 模拟反向代理去掉能力响应头。 */
async function world(t, target = R) {
	const base = await mkdtemp(join(tmpdir(), "h40-fixresume-"));
	const dir = join(base, "server");
	const tokens = Object.fromEntries(["desk", "laptop"].map((device) => [device, registerDevice(dir, device)]));
	let home = await startHomes({ dir, port: 0 });
	const net = { down: false, stripped: false };
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		if (request.url === "/probe") return response.end();
		if (net.down) return request.socket.destroy();
		const headers = Object.fromEntries(
			["authorization", "x-homes-checkpoint"].filter((name) => request.headers[name]).map((name) => [name, request.headers[name]]),
		);
		const body = chunks.length ? Buffer.concat(chunks) : undefined;
		const reply = await fetch(home.url + request.url, { method: request.method, headers, body });
		const sent = Object.fromEntries([...reply.headers].filter(([name]) => name.startsWith("x-homes-")));
		if (net.stripped) delete sent["x-homes-continuity"];
		response.writeHead(reply.status, sent).end(await reply.text());
	});
	server.on("upgrade", (_, socket) => {
		socket.on("error", () => {});
		socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	});
	const close = () => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	};
	const origin = await listenProxy(server);

	async function node(device, url, session) {
		const path = join(base, device);
		configureHub(path, { url, device, token: tokens[device] });
		const self = {
			device,
			inputs: [],
			cards: [],
			attempts: [],
			written: new Set(),
			async open() {
				self.hub = openHub("courier", path);
				self.box = new Mailbox(self.hub);
				self.queue = new Reminders();
				await self.box.journal.start(30_000);
				self.box.baseline();
			},
			async restart() {
				await self.hub.close();
				await self.open();
			},
			/** 同步不抛错，网络可用时须核对结果。 */
			async sync() {
				cause = "";
				await self.hub.sync();
				if (device === "laptop" && net.down) return;
				assert.ok(self.hub.live(), `${self.hub.status().problem}${cause}`);
			},
			next: (id) => self.box.handoffStatus(id, session).next,
			/**
			 * 投递一轮。place 模拟会话：返回 false 表示正忙，抛错表示投递失败，两者都不算送达。已写入的幂等键直接算送达。
			 * after 在输入写入后、信使得知结果前执行。interrupted 为真时，信使在此时中断，没有记下送达。
			 */
			async tick(place = () => true, { after, interrupted = false } = {}) {
				let stopped = false;
				self.queue.tick(
					self.box,
					self.generation++,
					async (card, current) => {
						if (!current()) return false;
						if (!card.text) {
							self.cards.push(card.ref.id);
							return true;
						}
						self.attempts.push(card.requestId);
						if (self.written.has(card.requestId)) return true;
						if (!place(card)) return false;
						self.written.add(card.requestId);
						self.inputs.push(card);
						await after?.();
						stopped = interrupted;
						return true;
					},
					() => !stopped,
				);
				await self.queue.close();
			},
			generation: 0,
			async policy(enabled) {
				const [{ peer, revision }] = self.box.handoffAccess().peers;
				self.box.handoffPolicy({ peer, revision, send: enabled, receive: enabled });
				await self.sync();
			},
			respond: (id, action, entry = 9) =>
				self.box.respond({ id, action, text: "核对完成", checklist }, session, point(session, entry)),
		};
		await self.open();
		await self.sync();
		self.box.configure({ session: "", notify: true, topics: true });
		await self.policy(true);
		return self;
	}
	const a = await node("desk", home.url, S);
	const b = await node("laptop", origin, target);
	t.after(async () => {
		await Promise.all([a, b].map((item) => item.hub.close()));
		await close();
		await home.close();
		await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	await a.sync();
	const env = {
		a,
		b,
		net,
		async cut() {
			net.down = true;
			await b.sync();
			assert.equal(b.hub.live(), false);
		},
		async heal() {
			net.down = net.stripped = false;
			await b.sync();
			assert.equal(b.hub.live(), true);
		},
		async restartServer() {
			const port = Number(new URL(home.url).port);
			await home.close();
			home = await startHomes({ dir, port });
		},
	};
	const { id, topic } = a.box.handoff({ to: "laptop", key: "auto", text: "请核对", checklist }, S, point(S, 5));
	await a.sync();
	await b.sync();
	assert.equal(b.box.autoLink(topic, target), true);
	await a.tick();
	return { ...env, id, topic };
}

/** 推进到对方已放行，且接手端的放行提醒已投递。 */
async function released(t, target) {
	const env = await world(t, target);
	const { a, b, id } = env;
	await b.tick();
	b.respond(id, "ready");
	await b.sync();
	await a.sync();
	await a.tick();
	a.respond(id, "release");
	await a.sync();
	await b.sync();
	await b.tick();
	assert.deepEqual([a.inputs.length, b.inputs.length], [1, 2]);
	assert.match(b.inputs[1].text, /已放行/);
	return env;
}

test("放行提醒已投递后断线，代理核对得到 wait；两端和服务重启后只补一次提醒", async (t) => {
	const { a, b, id, cut, heal, restartServer } = await released(t);
	await cut();
	assert.deepEqual([b.next(id), b.next(id)], ["wait", "wait"]);
	await b.tick();
	await b.restart();
	await restartServer();
	await b.tick();
	assert.equal(b.inputs.length, 2, "断线期间不提醒");
	await heal();

	// 会话忙或投递失败时保留，重启后沿用同一个幂等键。
	const tried = b.attempts.length;
	await b.tick(() => false);
	await b.tick(() => {
		throw new Error("投递失败");
	});
	await b.restart();
	await b.sync();
	await b.tick();
	for (let i = 0; i < 3; i++) await b.tick();
	assert.equal(b.inputs.length, 3);
	const keys = b.attempts.slice(tried);
	assert.equal(keys.length, 3);
	assert.equal(new Set(keys).size, 1);
	assert.ok(!b.attempts.slice(0, tried).includes(keys[0]), "幂等键不能与原放行提醒相同");
	const { ref, text, update } = b.inputs[2];
	assert.deepEqual([ref.id, update], [id, true]);
	assert.ok(text.includes(`handoff_status({id:"${id}"})`));
	assert.match(text, /连接已恢复/);

	assert.equal(b.next(id), "take");
	b.respond(id, "take");
	await b.sync();
	await a.sync();
	await b.tick();
	await b.tick();
	await a.tick();
	assert.equal(b.inputs.length, 4, "接手确认后只有接续提醒");
	assert.match(b.inputs[3].text, /请接续讨论/);
	assert.deepEqual([b.cards, a.inputs.length], [[id], 1]);
});

test("补发的提醒再次遇到断线时，恢复后再补一次；投递期间的受阻不丢", async (t) => {
	const { b, id, cut, heal, net } = await released(t);
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	// 提醒已写入会话但尚未返回时断线，代理随即核对。
	await b.tick(() => {
		net.stripped = true;
		return true;
	});
	await b.sync();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick((card) => {
		// 已送达，但在本机记下之前再次受阻。
		b.hub.live = () => false;
		assert.equal(b.next(id), "wait");
		delete b.hub.live;
		return !!card;
	});
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 5);
	assert.equal(new Set(b.inputs.map((card) => card.requestId)).size, 5);
	assert.deepEqual(b.cards, [id]);
});

test("发起端核对放行时断线，恢复后补一次", async (t) => {
	const { a, b, id } = await world(t);
	await b.tick();
	b.respond(id, "ready");
	await b.sync();
	await a.sync();
	await a.tick();
	a.hub.live = () => false;
	assert.equal(a.next(id), "wait");
	await a.tick();
	delete a.hub.live;
	await a.tick();
	await a.tick();
	assert.equal(a.inputs.length, 2);
	assert.match(a.inputs[1].text, /连接已恢复/);
	assert.equal(a.next(id), "release");
});

test("断线前后代理已处理或已得到答复时不补提醒", async (t) => {
	const { a, b, id, cut, heal } = await released(t);
	// 同一轮运行中恢复后再次核对。
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	assert.equal(b.next(id), "take");
	await b.tick();
	assert.equal(b.inputs.length, 2);
	// 恢复后直接接手，没有再次核对。
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	b.respond(id, "take");
	await b.tick();
	assert.equal(b.next(id), "wait");
	// 本机步骤待确认时断线，等到的是接续提醒。
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3);
	assert.match(b.inputs[2].text, /已获服务端确认/);
	await a.sync();
	await a.tick();
	assert.equal(a.inputs.length, 1);
});

test("恢复时轮到对方、已撤权、已取消或已换绑，不补提醒", async (t) => {
	await t.test("等待对方放行", async (t) => {
		const { b, id, cut, heal } = await world(t);
		await b.tick();
		b.respond(id, "ready");
		await b.sync();
		assert.equal(b.next(id), "wait");
		await cut();
		assert.equal(b.next(id), "wait");
		await heal();
		await b.tick();
		assert.equal(b.inputs.length, 1);
	});
	await t.test("对方撤权，重新授权也不恢复", async (t) => {
		const { a, b, id, cut, heal } = await released(t);
		await cut();
		assert.equal(b.next(id), "wait");
		await a.policy(false);
		await heal();
		await b.tick();
		await a.policy(true);
		await b.sync();
		await b.tick();
		assert.equal(b.inputs.length, 2);
	});
	await t.test("断线前本机已撤权", async (t) => {
		const { b, id, cut, heal } = await released(t);
		await b.policy(false);
		await cut();
		assert.equal(b.next(id), "wait");
		assert.deepEqual(b.hub.db.prepare("SELECT letter FROM handoff_rechecks WHERE pending=1").all(), []);
		await heal();
		await b.tick();
		assert.equal(b.inputs.length, 2);
	});
	await t.test("对方取消时只有取消提醒", async (t) => {
		const { a, b, id, cut, heal } = await world(t);
		await b.tick();
		await cut();
		assert.equal(b.next(id), "wait");
		a.respond(id, "cancel");
		await a.sync();
		await heal();
		await b.tick();
		await b.tick();
		assert.equal(b.inputs.length, 2);
		assert.match(b.inputs[1].text, /不要自动交接/);
	});
	await t.test("主题转交其他会话", async (t) => {
		const { b, id, topic, cut, heal } = await released(t);
		await cut();
		assert.equal(b.next(id), "wait");
		b.box.link({ topic, session: "00000000-0000-4000-8000-000000000003" });
		await heal();
		await b.tick();
		assert.equal(b.inputs.length, 2);
	});
	await t.test("关闭提醒后重新开启", async (t) => {
		const { b, id, cut, heal } = await released(t);
		await cut();
		assert.equal(b.next(id), "wait");
		b.box.configure({ session: "", notify: false, topics: true });
		b.box.configure({ session: "", notify: true, topics: true });
		await heal();
		await b.tick();
		await b.policy(true);
		await b.tick();
		assert.equal(b.inputs.length, 2);
	});
});

test("已得知下一步但提交时断线，步骤不入队，恢复后只补一次提醒，重启不重复", async (t) => {
	const { a, b, id, cut, heal, restartServer } = await released(t);
	assert.equal(b.next(id), "take");
	await cut();
	for (let i = 0; i < 2; i++) assert.throws(() => b.respond(id, "take"), /连接暂时中断，此步骤未提交/);
	assert.equal(b.box.status().pending, 0);
	assert.deepEqual(b.box.pendingContinuation(R), []);
	await b.restart();
	await restartServer();
	await b.tick();
	assert.equal(b.inputs.length, 2);
	await heal();
	await b.tick();
	await b.restart();
	await b.sync();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3);
	assert.match(b.inputs[2].text, /连接已恢复/);
	assert.equal(b.next(id), "take");
	b.respond(id, "take");
	await b.sync();
	await a.sync();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 4);
	assert.match(b.inputs[3].text, /已获服务端确认/);
	assert.deepEqual(b.cards, [id]);
});

test("就绪和放行在提交时受阻同样补一次；同一轮运行中重新提交成功则不补", async (t) => {
	const { a, b, id, net, heal } = await world(t);
	await b.tick();
	net.stripped = true;
	await b.sync();
	assert.ok(b.hub.live() && !b.hub.supportsContinuity());
	assert.throws(() => b.respond(id, "ready"), /连接暂时中断/);
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 2);
	b.respond(id, "ready");
	await b.sync();
	await a.sync();
	await a.tick();
	a.hub.live = () => false;
	assert.throws(() => a.respond(id, "release"), /连接暂时中断/);
	delete a.hub.live;
	a.respond(id, "release");
	await a.tick();
	await a.sync();
	await a.tick();
	assert.equal(a.inputs.length, 1);
});

test("断线时，待确认、未轮到、参数错误或无权的提交不登记", async (t) => {
	const none = (node) => assert.deepEqual(node.hub.db.prepare("SELECT letter FROM handoff_rechecks WHERE pending=1").all(), []);
	const { a, b, id, topic, cut, heal } = await released(t);
	const submit = (node, action, session, at, extra = {}) =>
		node.box.respond({ id, action, text: "核对完成", checklist, ...extra }, session, at);
	await cut();
	assert.throws(() => submit(b, "ready", R, point(R, 9)), /不能推进/);
	assert.throws(() => submit(b, "take", R), /主会话/);
	assert.throws(() => submit(b, "take", R, point(S, 9)), /主会话/);
	assert.throws(() => submit(b, "take", R, point(R, 9), { checklist: undefined }));
	assert.throws(() => submit(b, "take", "00000000-0000-4000-8000-000000000009", point(R, 9)), /找不到/);
	assert.throws(() => submit(b, "take", undefined, point(R, 9)), /不能推进/);
	none(b);
	await heal();
	submit(b, "take", R, point(R, 9));
	await cut();
	assert.throws(() => submit(b, "take", R, point(R, 9)), /不能推进/);
	none(b);
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3, "待确认的接手只有接续提醒");

	// 手动交接不受连接影响，也不登记。
	const manual = a.box.send({ to: "laptop", key: "plain", kind: "handoff", text: "手动", checklist }, S);
	assert.equal(manual.topic, topic);
	await a.sync();
	await b.sync();
	await cut();
	b.respond(manual.id, "ready");
	none(b);
});

test("放行须在原对话提交，已撤权的步骤在断线时也不登记", async (t) => {
	const { a, b, id } = await world(t);
	await b.tick();
	b.respond(id, "ready");
	await b.sync();
	await a.sync();
	const rows = () => a.hub.db.prepare("SELECT letter FROM handoff_rechecks WHERE pending=1").all();
	const release = (at) => a.box.respond({ id, action: "release", text: "核对完成", checklist }, S, at);
	a.hub.live = () => false;
	assert.throws(() => release({ ...point(S, 9), conversation: "2" }), /原对话/);
	assert.throws(() => release(point(S, 1)), /原对话/);
	assert.deepEqual(rows(), []);
	delete a.hub.live;
	await a.policy(false);
	a.hub.live = () => false;
	assert.throws(() => release(point(S, 9)), /授权已失效/);
	assert.deepEqual(rows(), []);
	delete a.hub.live;
});

test("没有代理核对时不补提醒；原提醒尚未投递时只投递原提醒", async (t) => {
	const { a, b, id, cut, heal } = await world(t);
	const manual = a.box.send({ to: "laptop", key: "plain", kind: "message", text: "传话" }, S);
	await a.sync();
	await b.sync();
	await b.tick((card) => card.ref.id !== id);
	assert.equal(b.inputs.length, 0);
	await cut();
	assert.equal(b.next(id), "wait", "会话正忙时代理自行核对");
	await b.tick();
	assert.deepEqual(
		b.inputs.map((card) => card.ref.id),
		[manual.id],
	);
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 2);
	assert.match(b.inputs[1].text, /已授权的接续请求/);
	// 未核对过的断线，以及信箱自己的投递判断，都不登记。
	await cut();
	await b.tick();
	await b.restart();
	await heal();
	await b.tick();
	assert.equal(b.inputs.length, 2);
	assert.deepEqual(b.hub.db.prepare("SELECT letter FROM handoff_rechecks WHERE pending=1").all(), []);
});

test("接手已确认：与接续提醒只投一次，接续提醒之后断线仍补一次，已得知可接续则不补", async (t) => {
	const { b, id, net, cut, heal } = await released(t);
	b.respond(id, "take");
	await b.sync();
	// 接续提醒尚未投递时受阻，两者合并。
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3);
	assert.match(b.inputs[2].text, /已获服务端确认/);
	// 被唤醒后核对时暂缺能力响应头，不能答复为已结束。
	net.stripped = true;
	await b.sync();
	assert.ok(b.hub.live() && !b.hub.supportsContinuity());
	assert.equal(b.next(id), "wait");
	await b.tick();
	assert.equal(b.inputs.length, 3);
	await heal();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 4);
	assert.match(b.inputs[3].text, /连接已恢复/);
	assert.equal(b.next(id), "continue");
	// 已在接续讨论，之后断线时查看状态不再触发提醒，重启后也一样。
	await b.restart();
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick();
	assert.equal(b.inputs.length, 4);
	assert.deepEqual(b.cards, [id]);
});

/** 接手步骤已入队，等待确认超时后才由服务端确认。 */
async function takenLate(t, target = R) {
	const env = await released(t, target);
	const { b, id, cut, heal } = env;
	b.respond(id, "take");
	await cut();
	const letter = await b.box.waitForTake(id, async () => b.box.finishTake(id, target));
	assert.equal(letter.state, "released");
	await heal();
	assert.equal(b.box.card(id, target).state, "taken");
	return env;
}

test("接手确认迟到：代理未再核对时只补一次接续提醒，信箱内部的判断不消耗提醒", async (t) => {
	const { b, id } = await takenLate(t);
	for (let i = 0; i < 3; i++) {
		assert.deepEqual(b.box.pendingContinuation(R), [id]);
		await b.tick(() => false);
	}
	await b.restart();
	await b.sync();
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3);
	assert.match(b.inputs[2].text, /已获服务端确认/);
});

test("接手确认迟到：代理已核对到可以接续后不再提醒，重启和再次断线后也不补", async (t) => {
	const { b, id, cut, heal } = await takenLate(t);
	assert.deepEqual(b.box.pendingContinuation(R), [id]);
	assert.equal(b.next(id), "continue");
	assert.deepEqual(b.box.pendingContinuation(R), []);
	await b.tick();
	await b.restart();
	await b.sync();
	await b.tick();
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick();
	assert.equal(b.inputs.length, 2);
});

test("得知可以接续的登记与取消提醒同时生效，写入失败时仍保留提醒", async (t) => {
	const { b, id } = await takenLate(t);
	const { db } = b.hub;
	db.exec("CREATE TRIGGER fail BEFORE DELETE ON handoff_continuations BEGIN SELECT RAISE(ABORT,'磁盘错误'); END");
	assert.throws(() => b.next(id), /磁盘错误/);
	assert.deepEqual(db.prepare("SELECT letter FROM handoff_rechecks WHERE next='resumed'").all(), []);
	db.exec("DROP TRIGGER fail");
	await b.tick();
	await b.tick();
	assert.equal(b.inputs.length, 3);
	assert.match(b.inputs[2].text, /已获服务端确认/);
});

for (const interrupted of [false, true])
	test(`接续提醒写入后断线，代理核对受阻，恢复后以新幂等键补一次${interrupted ? "；写入后信使中断并重启" : ""}`, async (t) => {
		const { b, id, cut, heal } = await takenLate(t);
		await b.tick(undefined, { after: cut, interrupted });
		assert.equal(b.inputs.length, 3);
		if (interrupted) await b.restart();
		assert.equal(b.next(id), "wait");
		await b.restart();
		await heal();
		assert.deepEqual(b.box.pendingContinuation(R), [], "原接续提醒已被取代");
		// 补发写入后再次中断，重试沿用同一个幂等键。
		await b.tick(undefined, { interrupted });
		await b.restart();
		await b.sync();
		for (let i = 0; i < 3; i++) await b.tick();
		assert.equal(b.inputs.length, 4);
		assert.match(b.inputs[3].text, /连接已恢复.*请接续讨论/);
		assert.equal(new Set(b.inputs.map((card) => card.requestId)).size, 4);
		assert.equal(b.next(id), "continue");
		await b.restart();
		await b.sync();
		await b.tick();
		assert.equal(b.inputs.length, 4);
		assert.deepEqual(b.cards, [id]);
	});

test("接续提醒写入后断线，代理没有核对或恢复后才核对时，不再提醒", async (t) => {
	for (const checked of [false, true])
		for (const interrupted of [false, true])
			await t.test(`${checked ? "已核对" : "未核对"}，${interrupted ? "未记下送达" : "已记下送达"}`, async (t) => {
				const { b, id, cut, heal } = await takenLate(t);
				await b.tick(undefined, { after: cut, interrupted });
				await b.restart();
				await heal();
				if (checked) assert.equal(b.next(id), "continue");
				await b.tick();
				await b.tick();
				assert.equal(b.inputs.length, 3);
			});
});

test("来信和放行提醒写入后未记下送达：核对受阻则补一次，核对成功或未核对则不补", async (t) => {
	for (const step of ["ready", "take"])
		for (const outcome of ["受阻", "受阻后成功", "成功", "未核对"])
			await t.test(`${step}，${outcome}`, async (t) => {
				const { a, b, id, cut, heal } = await world(t);
				if (step === "take") {
					await b.tick();
					b.respond(id, "ready");
					await b.sync();
					await a.sync();
					a.respond(id, "release");
					await a.sync();
					await b.sync();
				}
				await b.tick(undefined, { interrupted: true });
				const before = b.inputs.length;
				if (outcome.startsWith("受阻")) {
					await cut();
					assert.equal(b.next(id), "wait");
				}
				await b.restart();
				await heal();
				if (outcome.endsWith("成功")) assert.equal(b.next(id), step);
				for (let i = 0; i < 3; i++) await b.tick();
				assert.equal(b.inputs.length, before + (outcome === "受阻" ? 1 : 0));
				assert.deepEqual(b.cards, [id]);
			});
});

test("积压的主卡片超过一轮时，核对受阻的交接先显示主卡片，再提醒一次", async (t) => {
	const { a, b, id, cut, heal } = await world(t);
	const plain = Array.from({ length: 20 }, (_, n) => a.box.send({ to: "laptop", key: `p${n}`, kind: "message", text: "传话" }, S));
	await a.sync();
	await b.sync();
	for (const letter of plain) b.box.respond({ id: letter.id, action: "reply", text: "已答" }, R);
	await b.sync();
	// 交接信排在最后，首轮只显示其他信的卡片。
	const items = b.box.journal.items.bind(b.box.journal);
	b.box.journal.items = () => items().toSorted((x, y) => Number(x.letter.id === id) - Number(y.letter.id === id));
	await cut();
	assert.equal(b.next(id), "wait");
	await heal();
	await b.tick();
	assert.deepEqual([b.cards.length, b.cards.includes(id), b.inputs.length], [20, false, 0]);
	for (let i = 0; i < 3; i++) await b.tick();
	assert.deepEqual([b.cards.length, b.cards.at(-1), b.inputs.length], [21, id, 1]);
	assert.match(b.inputs[0].text, /连接已恢复.*已授权的接续请求/);
});

test("真实会话：接续提醒写入后断线，恢复后模型再运行一次；已写入的提醒重试时不重复运行", async (t) => {
	const plugin = resolve(process.env.HOMES_PACKED_DIR ?? "dist", "courier");
	const server = await testServer(
		{ plugins: [plugin, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [] },
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		assert.deepEqual(server.errors, []);
	});
	const { session, entries, ask } = await sessionWorker({ server }, ["就绪", "核对受阻", "已接续", "不应再运行"]);
	await ask("等待交接");
	const answers = async () => (await entries()).filter(({ kind }) => kind === "pi.assistant").length;
	const { b, id, cut, heal } = await takenLate(t, session);
	const results = [];
	/** 只有写入提醒使用真实会话。中断时不记下送达。 */
	const tick = async ({ after, interrupted = false } = {}) => {
		let stopped = false;
		b.queue.tick(
			b.box,
			b.generation++,
			async (card, valid) => {
				const placed = await deliver(server.host, card, valid, ctx);
				if (card.text) results.push([card.requestId, placed]);
				if (placed) await after?.();
				stopped = interrupted;
				return placed;
			},
			() => !stopped,
		);
		await b.queue.close();
	};
	/** 会话写完回答后可能仍在收尾，此时按正忙处理，由下一轮重试。 */
	const delivered = async (options) => {
		const before = results.length;
		await eventually(
			async () => {
				await tick(options);
				return results.slice(before).some(([, placed]) => placed);
			},
			(placed) => placed,
		);
	};
	await delivered({ after: cut, interrupted: true });
	await eventually(answers, (n) => n === 2);
	assert.equal(b.next(id), "wait");
	await b.restart();
	await heal();
	await delivered({ interrupted: true });
	await eventually(answers, (n) => n === 3);
	// 补发已写入但未记下，重启后重试同一个幂等键，由会话去重。
	await b.restart();
	await b.sync();
	await delivered();
	await tick();
	const keys = results.filter(([, placed]) => placed).map(([key]) => key);
	assert.equal(keys.length, 3);
	assert.equal(keys[1], keys[2]);
	assert.notEqual(keys[0], keys[1]);
	assert.equal(b.next(id), "continue");
	await tick();
	assert.equal(await answers(), 3);
});

test("定时投递不写数据库，只有代理核对和送达才改变登记", async (t) => {
	const { b, id, cut, heal } = await released(t);
	const writes = () => b.hub.db.prepare("SELECT total_changes() AS n").get().n;
	const quiet = async (place) => {
		const before = writes();
		for (let i = 0; i < 5; i++) await b.tick(place);
		assert.equal(writes(), before);
	};
	await quiet();
	await cut();
	assert.equal(b.next(id), "wait");
	await quiet();
	await heal();
	await quiet(() => false);
	await b.tick();
	assert.equal(b.inputs.length, 3);
	await quiet();
});
