import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { eventually, startHomesServer } from "./homes-roam.mjs";
import { listenProxy } from "./proxy-listen.mjs";

const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const stopped = /自动交接已停止/;

/** 转发到真实服务。hold 返回 "block" 时不转发，"late" 时先回复 503，由 release 补交，"lose" 时转发后丢弃响应。 */
async function gateway(t, target) {
	const late = [];
	const gate = {
		hold: () => undefined,
		posts: [],
		async release() {
			for (const send of late.splice(0)) assert.equal((await send()).status, 200);
		},
	};
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		if (request.url === "/probe") return response.end();
		const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
		const data = body && JSON.parse(body).data;
		const names = ["authorization", "x-homes-checkpoint"].filter((name) => request.headers[name]);
		const headers = Object.fromEntries(names.map((name) => [name, request.headers[name]]));
		const send = () => fetch(target() + request.url, { method: request.method, headers, body });
		const mode = data && gate.hold(data);
		if (mode === "late") late.push(send);
		if (mode === "late" || mode === "block") return response.writeHead(503).end();
		if (data) gate.posts.push(data.action ?? data.kind);
		const reply = await send();
		const text = await reply.text();
		if (mode === "lose") return request.socket.destroy();
		const kept = [...reply.headers].filter(([name]) => name.startsWith("x-homes-"));
		response.writeHead(reply.status, Object.fromEntries(kept));
		response.end(text);
	});
	server.on("upgrade", (_, socket) => {
		socket.on("error", () => {});
		socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	});
	gate.url = await listenProxy(server);
	t.after(() => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	});
	return gate;
}

/** 两台设备已互相授权自动交接。personal 可替换为任意查询结果，默认会话仅自己使用。 */
async function connect(t) {
	const homes = await startHomesServer(t, { manageCleanup: false });
	const nodes = [];
	t.after(async () => {
		for (const node of nodes) await node.box.journal.close();
		await homes.cleanup();
	});
	for (const device of ["desk", "laptop"]) {
		const gate = await gateway(t, () => homes.url);
		const dir = join(homes.root, device);
		configureHub(dir, { url: gate.url, device, token: homes.register(device) });
		const session = randomUUID();
		const node = {
			device,
			gate,
			session,
			point: { session, conversation: "1", entry: 7 },
			single: true,
			personal: async () => true,
			queried: [],
			async open() {
				const personal = (id) => {
					node.queried.push(id);
					return node.personal(id);
				};
				node.hub = openHub("courier", dir);
				node.box = new Mailbox(node.hub, [], () => node.single, personal);
				await node.box.journal.start(0);
			},
			async restart() {
				await node.box.journal.close();
				await node.open();
			},
			/** 完成一轮同步，不因服务暂时拒绝而失败，也不清除提示。 */
			async sync() {
				await node.hub.sync();
			},
			state: (id) => node.box.list({ id }).letters[0]?.state,
			act: (id, action) => node.box.respond({ id, action, text: "已核对", checklist }, session, node.point),
			status: () => node.box.status(),
		};
		nodes.push(node);
		await node.open();
		node.box.configure({ session: "", notify: true, topics: true });
	}
	const [a, b] = nodes;
	for (const [node, peer] of [
		[a, "laptop"],
		[b, "desk"],
	]) {
		await node.sync();
		const { revision } = await eventually(async () => {
			await node.sync();
			return node.box.handoffAccess().peers.find((row) => row.peer === peer && row.revision.length > 65);
		});
		node.box.handoffPolicy({ peer, send: true, receive: true, revision });
		await node.sync();
	}
	await a.sync();
	const send = (key = "one") =>
		a.box.handoff({ key, to: "laptop", title: "虚构任务", text: "请接着讨论", checklist }, a.session, a.point);
	/** 依次执行到 action 之前，返回原信和接下来操作的设备。 */
	const reach = async (action) => {
		const { id, topic } = send();
		if (action === "handoff") return { id, node: a };
		await a.sync();
		await b.sync();
		b.box.autoLink(topic, b.session);
		await a.sync();
		for (const [step, node, other] of [
			["ready", b, a],
			["release", a, b],
			["take", b, a],
		]) {
			if (step === action) return { id, topic, node };
			node.act(id, step);
			await node.sync();
			await other.sync();
		}
		return { id, topic, node: b };
	};
	const steps = (id) =>
		homes
			.snapshot()
			.courier.filter(({ data }) => data.letter === id && data.action !== "received")
			.map(({ data }) => data.action);
	const arrived = (id) => homes.snapshot().courier.some((item) => item.id === id);
	return { a, b, homes, send, reach, steps, arrived };
}

const passed = { handoff: [], ready: [], release: ["ready"], take: ["ready", "release"] };

for (const action of ["handoff", "ready", "release", "take"])
	for (const single of [true, false])
		test(`待发的 ${action} 在${single ? "会话共享" : "其他成员加入"}后停止上传，不影响普通信，重启和停止共享后都不恢复`, async (t) => {
			const { a, b, send, reach, steps, arrived } = await connect(t);
			const { id, node } = await reach(action);
			node.gate.hold = () => "block";
			if (action !== "handoff") node.act(id, action);
			await node.sync();
			assert.equal(node.status().pending, 1);
			node.gate.hold = () => undefined;
			node.gate.posts.length = 0;

			node.personal = async () => false;
			node.single = single;
			const to = node === a ? "laptop" : "desk";
			const { id: plain } = node.box.send({ key: "plain", kind: "message", to, title: "另一任务", text: "普通信" }, randomUUID());
			await node.sync();
			assert.deepEqual(node.gate.posts, ["message"]);
			assert.ok(arrived(plain));
			assert.equal(arrived(id), action !== "handoff");
			assert.deepEqual(steps(id), passed[action]);
			assert.ok(node.queried.every((session) => session === node.session));
			const { pending, status, problem } = node.status();
			assert.deepEqual([pending, status], [0, "error"]);
			assert.match(problem, stopped);

			node.personal = async () => true;
			node.single = true;
			await node.restart();
			await node.sync();
			assert.match(node.status().problem, stopped);
			assert.deepEqual(steps(id), passed[action]);
			if (action === "handoff") {
				assert.equal(node.state(id), undefined);
				assert.throws(() => send(), /换用新的幂等键/);
				const again = send("two");
				await node.sync();
				assert.ok(arrived(again.id));
			} else {
				assert.equal(node.box.automatic(id, node.session), false);
				assert.throws(() => node.act(id, action), /授权已失效/);
				const closing = { ready: "decline", release: "cancel", take: "return" }[action];
				node.act(id, closing);
				await node.sync();
				assert.deepEqual(steps(id), [...passed[action], closing]);
				assert.equal(node.status().problem, "", "交接结束后不再提示");
				await (node === a ? b : a).sync();
				assert.equal(a.state(id), b.state(id));
			}
		});

for (const action of ["handoff", "ready", "release", "take"])
	test(`暂时无法确认会话权限时保留待发的 ${action}，恢复后只提交一次`, async (t) => {
		const { reach, steps, arrived } = await connect(t);
		const { id, node } = await reach(action);
		node.personal = async () => {
			throw new Error("暂时无法读取");
		};
		if (action !== "handoff") node.act(id, action);
		node.box.send(
			{ key: "plain", kind: "message", to: node.device === "desk" ? "laptop" : "desk", title: "另一任务", text: "普通信" },
			randomUUID(),
		);
		await node.sync();
		await node.restart();
		await node.sync();
		assert.equal(node.status().pending, 1);
		assert.match(node.status().problem, /仍保留在本机/);
		assert.doesNotMatch(node.status().problem, stopped);
		assert.deepEqual(steps(id), passed[action]);
		node.personal = async () => true;
		await node.sync();
		assert.deepEqual([node.status().pending, node.status().problem], [0, ""]);
		assert.equal(arrived(id), true);
		if (action !== "handoff") assert.deepEqual(steps(id), [...passed[action], action]);
	});

test("查询期间撤回授权或换绑主题，即使查询通过也不上传，新会话不沿用结果", async (t) => {
	for (const change of [
		({ node, peer }) => {
			const { revision } = node.box.handoffAccess().peers.find((row) => row.peer === peer);
			node.box.handoffPolicy({ peer, send: false, receive: false, revision });
		},
		({ node, topic }) => node.box.link({ topic, session: randomUUID() }),
		({ node }) => node.box.configure({ session: "", notify: false, topics: true }),
	]) {
		const { reach, steps } = await connect(t);
		const { id, topic, node } = await reach("release");
		node.personal = async () => {
			await new Promise((done) => setTimeout(done, 20));
			change({ node, topic, peer: "laptop" });
			return true;
		};
		node.act(id, "release");
		await node.sync();
		assert.deepEqual(steps(id), ["ready"]);
		assert.equal(node.status().pending, 0);
		assert.deepEqual(new Set(node.queried), new Set([node.session]));
	}
});

test("查询通过后才有成员加入，也停止交接，成员离开后不恢复", async (t) => {
	for (const action of ["handoff", "release"]) {
		const { reach, steps, arrived } = await connect(t);
		const { id, node } = await reach(action);
		node.personal = async () => {
			node.single = false;
			return true;
		};
		if (action === "release") node.act(id, action);
		await node.sync();
		assert.equal(node.status().pending, 0);
		assert.match(node.status().problem, stopped);
		node.single = true;
		node.personal = async () => true;
		await node.sync();
		assert.equal(node.box.automatic(id, node.session), false);
		assert.equal(arrived(id), action === "release");
		assert.deepEqual(steps(id), passed[action]);
	}
});

test("其他成员加入时暂时查不到会话权限，仍保留待发步骤，确认后停止", async (t) => {
	const { reach, steps } = await connect(t);
	const { id, node } = await reach("take");
	node.personal = async () => {
		throw new Error("暂时无法读取");
	};
	node.act(id, "take");
	node.single = false;
	await node.sync();
	await node.restart();
	await node.sync();
	assert.equal(node.status().pending, 1);
	assert.doesNotMatch(node.status().problem, stopped);
	node.personal = async () => false;
	await node.sync();
	assert.equal(node.status().pending, 0);
	assert.match(node.status().problem, stopped);
	assert.deepEqual(steps(id), ["ready", "release"]);
});

test("待发期间换绑主题后，原交接停用，不查询也不提交给新会话，换回后仍不恢复", async (t) => {
	const { reach, steps } = await connect(t);
	const { id, topic, node } = await reach("take");
	node.gate.hold = () => "block";
	node.act(id, "take");
	await node.sync();
	node.gate.hold = () => undefined;
	node.queried.length = 0;
	node.box.link({ topic, session: randomUUID() });
	await node.restart();
	await node.sync();
	assert.deepEqual([node.status().pending, node.queried], [0, []]);
	node.box.link({ topic, session: node.session });
	await node.sync();
	assert.equal(node.box.automatic(id, node.session), false);
	assert.deepEqual(steps(id), ["ready", "release"]);
});

test("查询较久使拉取结果过期时，先重新拉取再核对", async (t) => {
	const { reach, steps } = await connect(t);
	const { id, node } = await reach("release");
	const clock = Date.now;
	let shift = 0;
	t.mock.method(Date, "now", () => clock() + shift);
	node.queried.length = 0;
	node.personal = async () => {
		if (!shift) shift = 120_000;
		return true;
	};
	node.act(id, "release");
	await node.sync();
	assert.equal(node.queried.length, 2);
	assert.deepEqual(steps(id), ["ready", "release"]);
});

test("放行已到达但响应丢失时，会话共享后仍以服务端确认为准", async (t) => {
	const { b, reach, steps } = await connect(t);
	const { id, node } = await reach("release");
	node.gate.hold = ({ action }) => (action === "release" ? "lose" : undefined);
	node.act(id, "release");
	await node.sync();
	assert.deepEqual([node.status().pending, node.state(id)], [1, "ready"]);
	assert.deepEqual(steps(id), ["ready", "release"]);
	node.personal = async () => false;
	await node.sync();
	assert.deepEqual([node.status().pending, node.state(id), node.status().problem], [0, "released", ""]);
	assert.throws(() => node.act(id, "cancel"), /不允许/);
	await b.sync();
	assert.equal(b.state(id), "released");
	assert.deepEqual(steps(id), ["ready", "release"]);
});

test("停止后，先前的提交才到达服务端：按服务端显示进展，不自动接续，仍有提示", async (t) => {
	const { a, b, reach, steps } = await connect(t);
	const { id, node } = await reach("take");
	node.gate.hold = ({ action }) => (action === "take" ? "late" : undefined);
	node.act(id, "take");
	await node.sync();
	node.personal = async () => false;
	await node.sync();
	assert.equal(node.state(id), "released");
	assert.match(node.status().problem, stopped);

	await node.gate.release();
	node.personal = async () => true;
	await node.sync();
	await a.sync();
	assert.deepEqual([a.state(id), b.state(id)], ["taken", "taken"]);
	assert.deepEqual(steps(id), ["ready", "release", "take"]);
	assert.deepEqual(b.box.pendingContinuation(b.session), []);
	assert.notEqual(b.box.handoffStatus(id, b.session).next, "continue");
	assert.match(b.status().problem, stopped);
	await b.box.journal.sync();
	assert.equal(b.status().problem, "", "所有者手动同步后清除提示");
	assert.equal(b.box.automatic(id, b.session), false);
});

test("只有自动交接的信件和推进步骤需要查询，撤权、普通信、手动交接、取消和退回照常提交", async (t) => {
	const { a, b, reach, steps, arrived } = await connect(t);
	const { id } = await reach("take");
	const refuse = async () => {
		throw new Error("不应查询");
	};
	a.personal = refuse;
	b.personal = refuse;
	a.queried.length = b.queried.length = 0;
	b.act(id, "return");
	await b.sync();
	assert.deepEqual(steps(id), ["ready", "release", "return"]);

	const sender = randomUUID();
	const manual = a.box.send({ key: "m", kind: "handoff", to: "laptop", title: "手动", text: "请接手", checklist }, sender);
	await a.sync();
	assert.ok(arrived(manual.id));
	await b.sync();
	const receiver = randomUUID();
	b.box.autoLink(manual.topic, receiver);
	const move = (node, session, action) => node.box.respond({ id: manual.id, action, text: "已核对", checklist }, session);
	for (const [node, other, session, action] of [
		[b, a, receiver, "ready"],
		[a, b, sender, "release"],
		[b, a, receiver, "take"],
	]) {
		move(node, session, action);
		await node.sync();
		await other.sync();
	}
	assert.deepEqual(steps(manual.id), ["ready", "release", "take"]);
	const { revision } = a.box.handoffAccess().peers[0];
	a.box.handoffPolicy({ peer: "laptop", send: false, receive: false, revision });
	await a.sync();
	assert.equal(a.status().pending, 0);
	assert.deepEqual([a.queried, b.queried], [[], []]);
});

test("查询没有返回时，关闭信箱不等待，待发步骤在重启后提交", async (t) => {
	const { reach, steps } = await connect(t);
	const { id, node } = await reach("release");
	node.queried.length = 0;
	node.personal = () => new Promise(() => {});
	node.act(id, "release");
	void node.hub.sync();
	await eventually(() => node.queried.length);
	const started = Date.now();
	node.personal = async () => true;
	await node.restart();
	assert.ok(Date.now() - started < 2000);
	await node.sync();
	assert.deepEqual(steps(id), ["ready", "release"]);
});
