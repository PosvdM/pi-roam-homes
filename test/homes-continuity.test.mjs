import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { Reminders } from "../packages/courier/notice.ts";
import { activateRetention } from "../services/homes/activate.mjs";
import { parseBackupState, renderBackup } from "../services/homes/backup.mjs";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = Date.UTC(2026, 0, 2, 3, 4, 5);
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const idOf = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const point = (number, entry = 7) => ({ session: idOf(number), conversation: "main", entry });
const topicOf = (number, device = "desk") => `${device}/${idOf(number)}`;
const page = (session, extra = {}) => ({
	kind: "page",
	session: idOf(session),
	conversation: "main",
	messages: [{ entry: 1, at, role: "user", text: "虚构消息" }],
	...extra,
});
const policyOf = (to, send, receive, revision) => ({
	kind: "handoffPolicy",
	at,
	to,
	send,
	receive,
	...(revision ? { revision } : {}),
});

async function until(check, message = "等待超时") {
	for (let i = 0; i < 600; i++) {
		if (await check()) return;
		await delay(10);
	}
	assert.fail(message);
}

/** 启动真实的 Homes 服务，并按设备提供协议客户端。关闭资源后再删除目录，Windows 不能删除打开中的数据库。 */
async function setup(t, { devices = ["desk", "laptop"], retention = false } = {}) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const base = mkdtempSync(join(root, ".tmp", "continuity-"));
	const closing = [];
	t.after(async () => {
		for (const close of closing.reverse()) await close();
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const dir = join(base, "server");
	const tokens = Object.fromEntries(devices.map((device) => [device, registerDevice(dir, device)]));
	if (retention) activateRetention({ dir, empty: true });
	const home = await startHomes({ dir, port: 0 });
	closing.push(() => home.close());

	async function call(device, path, { method = "GET", checkpoint = "0", body } = {}) {
		const response = await fetch(home.url + path, {
			method,
			headers: { authorization: `Bearer ${tokens[device]}`, "x-homes-checkpoint": checkpoint },
			body: body && JSON.stringify(body),
		});
		return { status: response.status, headers: response.headers, body: await response.json() };
	}
	const post = (device, channel, data, key = randomUUID()) =>
		call(device, homesPaths[channel], { method: "POST", body: { key, data } });
	async function accept(...args) {
		const { status, body } = await post(...args);
		assert.equal(status, 200, JSON.stringify(body));
		return body.id;
	}
	/** 两台设备之间授权时使用的登记版本，由 from 查询。 */
	async function revision(from, to) {
		const list = (await call(from, homesPaths.devices)).body;
		return [from, to]
			.sort()
			.map((name) => list.find(({ device }) => device === name)?.registration)
			.join(".");
	}
	const policy = async (from, to, send, receive) => accept(from, "courier", policyOf(to, send, receive, await revision(from, to)));
	/** 双向开启，返回 from 发给 to 时使用的授权。 */
	async function allow(from, to) {
		return { consent: await policy(from, to, true, true), grant: await policy(to, from, true, true) };
	}
	const letter = (to, topic, extra = {}) => ({
		kind: "handoff",
		at,
		to,
		text: "虚构交接",
		checklist,
		topic,
		title: "虚构任务",
		...extra,
	});
	const step = (from, to, id, action, parent = id, extra = {}) =>
		post(from, "courier", {
			kind: "step",
			at,
			to,
			letter: id,
			parent,
			action,
			text: "演示",
			...(["ready", "release", "take"].includes(action) ? { checklist } : {}),
			...extra,
		});
	/** 依次执行步骤，返回最后一步的编号。 */
	async function advance(from, to, id, ...actions) {
		let parent = id;
		for (const action of actions) {
			const sender = action === "release" || action === "cancel";
			const extra = action === "take" ? { point: point(2, 9) } : {};
			const { status, body } = await step(sender ? from : to, sender ? to : from, id, action, parent, extra);
			assert.equal(status, 200, `${action} ${JSON.stringify(body)}`);
			parent = body.id;
		}
		return parent;
	}
	const pull = async (device, channel, query) => {
		const { status, body } = await call(device, `${homesPaths[channel]}?${query}`);
		assert.equal(status, 200, JSON.stringify(body));
		return body;
	};
	return { base, dir, home, tokens, closing, call, post, accept, revision, policy, allow, letter, step, advance, pull };
}

test("交接授权和对话位置缺失、多余或格式错误时拒绝", async (t) => {
	const { post, allow, letter, step, accept, call } = await setup(t);
	const permit = await allow("desk", "laptop");
	const topic = topicOf(1);
	const refuse = async (data, device = "desk") => {
		const { status, body, headers } = await post(device, "courier", data);
		assert.deepEqual([status, body.error], [400, "invalid"], JSON.stringify(data));
		assert.equal(headers.get("x-homes-continuity"), "1");
	};
	const full = { permit, point: point(1) };
	await refuse(letter("laptop", topic, { permit }));
	await refuse(letter("laptop", topic, { point: point(1) }));
	await refuse({ kind: "message", at, to: "laptop", text: "虚构", topic, title: "虚构", ...full });
	await refuse({ kind: "handoff", at, to: "laptop", text: "虚构", checklist, ...full });
	for (const bad of [
		{ permit: { ...permit, device: "desk" } },
		{ permit: { consent: permit.consent } },
		{ permit: { consent: "DESK", grant: permit.grant } },
		{ point: { ...point(1), device: "desk" } },
		{ point: { ...point(1), session: "main" } },
		{ point: point(1, 0) },
		{ point: point(1, 1.5) },
		{ point: { ...point(1), conversation: "" } },
	])
		await refuse(letter("laptop", topic, { ...full, ...bad }));
	for (const bad of [{ send: 1 }, { extra: true }, { to: "desk" }, { text: "多余" }])
		await refuse({ ...policyOf("laptop", true, true), ...bad });
	assert.equal((await post("desk", "courier", policyOf("phone", true, false))).status, 403);

	// 只有自动信的 take 带对话位置，其他步骤和手动信都不能带。
	const manual = await accept("desk", "courier", letter("laptop", topicOf(2)));
	const pointed = { point: point(2) };
	assert.equal((await step("laptop", "desk", manual, "ready", manual, pointed)).status, 400);
	const ready = (await step("laptop", "desk", manual, "ready")).body.id;
	const release = (await step("desk", "laptop", manual, "release", ready)).body.id;
	assert.equal((await step("laptop", "desk", manual, "take", release, pointed)).status, 400);
	assert.equal((await step("laptop", "desk", manual, "take", release)).status, 200);

	for (const parent of [{ conversation: "main", entry: 1 }, { conversation: "old", entry: -1 }, { conversation: "old" }, null])
		assert.equal((await post("desk", "chronicle", page(1, { parent }))).status, 400);
	assert.equal((await post("desk", "chronicle", page(1, { parent: { conversation: "old", entry: 0 } }))).status, 200);
	assert.equal((await call("desk", homesPaths.devices)).headers.get("x-homes-continuity"), "1");
});

test("只有双方最新的开启策略才能授权，撤权或更换后自动交接不能推进", async (t) => {
	const { post, policy, allow, letter, step, advance, accept } = await setup(t, { devices: ["desk", "laptop", "phone"] });
	const permit = await allow("desk", "laptop");
	const send = (use, number, key, to = "laptop") =>
		post("desk", "courier", letter(to, topicOf(number), { permit: use, point: point(1) }), key);
	await allow("desk", "phone");
	for (const forged of [
		{ consent: permit.grant, grant: permit.consent },
		{ consent: permit.consent, grant: "laptop/unknown" },
	])
		assert.equal((await send(forged, 1)).status, 403);
	assert.equal((await send(permit, 1, undefined, "phone")).status, 403, "授权只对指定的一对设备有效");

	const first = await send(permit, 1, "first");
	assert.equal(first.status, 200);
	const id = first.body.id;
	await advance("desk", "laptop", id, "ready");
	assert.equal((await step("laptop", "desk", id, "ready")).status, 409, "步骤不能重复");
	// 更换为同样内容的策略也会使原授权失效。
	await policy("desk", "laptop", true, false);
	assert.equal((await send(permit, 2)).status, 403);
	assert.equal((await send(permit, 1, "first")).status, 200, "幂等重试返回原回执");
	assert.equal((await step("desk", "laptop", id, "cancel")).status, 200, "撤权后仍可取消");

	let grant = permit.grant;
	for (const [number, before] of [
		[3, []],
		[4, ["ready"]],
		[5, ["ready", "release"]],
	]) {
		const use = { consent: await policy("desk", "laptop", true, false), grant };
		const auto = (await send(use, number)).body.id;
		const parent = await advance("desk", "laptop", auto, ...before);
		await policy("laptop", "desk", true, false);
		const from = before.length === 1 ? ["desk", "laptop"] : ["laptop", "desk"];
		const action = ["ready", "release", "take"][before.length];
		const extra = action === "take" ? { point: point(2) } : {};
		assert.equal((await step(...from, auto, action, parent, extra)).status, 403, action);
		// 重新开启不能复活旧信。
		grant = await policy("laptop", "desk", true, true);
		assert.equal((await step(...from, auto, action, parent, extra)).status, 403, action);
		const exit = { 0: ["laptop", "desk", "decline"], 1: ["desk", "laptop", "cancel"], 2: ["laptop", "desk", "return"] }[
			before.length
		];
		assert.equal((await step(exit[0], exit[1], auto, exit[2], before.length === 2 ? parent : auto)).status, 200, exit[2]);
	}

	// 接手必须带位置。
	const auto = (await send({ consent: await policy("desk", "laptop", true, false), grant }, 6)).body.id;
	const release = await advance("desk", "laptop", auto, "ready", "release");
	assert.equal((await step("laptop", "desk", auto, "take", release)).status, 400);
	assert.equal((await step("laptop", "desk", auto, "take", release, { point: point(2) })).status, 200);
	// 未授权时手动交接照常。
	await policy("desk", "laptop", false, false);
	await advance("desk", "laptop", await accept("desk", "courier", letter("laptop", topicOf(7))), "ready", "release");
});

test("同一主题只能有一台设备接手，接手方可以继续转出", async (t) => {
	const world = await setup(t, { devices: ["desk", "laptop", "phone"] });
	const { post, policy, allow, letter, step, advance, accept } = world;
	const permits = {
		laptop: await allow("desk", "laptop"),
		phone: await allow("desk", "phone"),
		onward: await allow("laptop", "phone"),
	};
	const auto = (from, to, number, permit) => post(from, "courier", letter(to, topicOf(number), { permit, point: point(1) }));
	const first = (await auto("desk", "laptop", 1, permits.laptop)).body.id;
	assert.equal((await auto("desk", "phone", 1, permits.phone)).status, 409, "进行中不能并行发起");
	assert.equal((await auto("desk", "phone", 2, permits.phone)).status, 200, "其他主题不受影响");
	// 自动交接进行中，手动信可以发出和就绪，但不能放行。
	const manual = await accept("desk", "courier", letter("phone", topicOf(1)));
	const ready = await advance("desk", "phone", manual, "ready");
	assert.equal((await step("desk", "phone", manual, "release", ready)).status, 409);
	await advance("desk", "laptop", first, "ready", "release", "take");
	assert.equal((await step("desk", "phone", manual, "release", ready)).status, 409, "已转出的设备不能再放行");
	assert.equal((await auto("desk", "phone", 1, permits.phone)).status, 409, "已转出的设备不能再次转出");
	const onward = (await auto("laptop", "phone", 1, permits.onward)).body.id;
	await advance("laptop", "phone", onward, "ready", "release", "take");
	assert.equal((await auto("laptop", "phone", 1, permits.onward)).status, 409);

	// 已放行的手动交接占用主题。
	const held = await accept("desk", "courier", letter("phone", topicOf(3)));
	const released = await advance("desk", "phone", held, "ready", "release");
	assert.equal((await auto("desk", "laptop", 3, permits.laptop)).status, 409);
	assert.equal((await step("phone", "desk", held, "take", released)).status, 200);

	// 已放行的自动交接在退回前一直占用主题，撤权也不例外。
	const stuck = (await auto("desk", "laptop", 4, permits.laptop)).body.id;
	const parent = await advance("desk", "laptop", stuck, "ready", "release");
	const consent = await policy("desk", "laptop", true, true);
	const other = await accept("desk", "courier", letter("phone", topicOf(4)));
	const otherReady = await advance("desk", "phone", other, "ready");
	assert.equal((await step("desk", "phone", other, "release", otherReady)).status, 409);
	assert.equal((await auto("desk", "phone", 4, permits.phone)).status, 409);
	assert.equal((await step("laptop", "desk", stuck, "return", parent)).status, 200);
	assert.equal((await step("desk", "phone", other, "release", otherReady)).status, 200);

	// 未放行的自动交接失效后不再占用。
	const idle = { consent, grant: permits.laptop.grant };
	assert.equal((await auto("desk", "laptop", 5, idle)).status, 200);
	await policy("desk", "laptop", true, true);
	assert.equal((await auto("desk", "phone", 5, permits.phone)).status, 200);

	// 从未使用自动交接的主题保留原有规则。
	for (const to of ["laptop", "phone"])
		await advance("desk", to, await accept("desk", "courier", letter(to, topicOf(6))), "ready", "release");
});

test("设备撤销后重新登记不继承授权，双方都能看到已关闭的策略", async (t) => {
	const world = await setup(t);
	const { dir, tokens, post, allow, letter, pull } = world;
	const permit = await allow("desk", "laptop");
	const send = (use, number) => post("desk", "courier", letter("laptop", topicOf(number), { permit: use, point: point(1) }));
	assert.equal((await send(permit, 1)).status, 200);
	const query = (sql, ...args) => {
		const db = new DatabaseSync(join(dir, "homes-server.sqlite"));
		try {
			return db.prepare(sql).all(...args);
		} finally {
			db.close();
		}
	};
	revokeDevice(dir, "laptop");
	revokeDevice(dir, "laptop");
	tokens.laptop = registerDevice(dir, "laptop");
	for (const device of ["desk", "laptop"]) {
		const { items } = await pull(device, "courier", "after=0&continuity=0");
		const closed = items.filter(({ key }) => key.startsWith("revoked-"));
		assert.deepEqual(closed.map((item) => [item.device, item.data.to, item.data.send, item.data.receive]).sort(), [
			["desk", "laptop", false, false],
			["laptop", "desk", false, false],
		]);
	}
	assert.equal((await send(permit, 2)).status, 403);

	// 旧版程序撤销和登记时不会补写关闭记录，此时靠登记版本识别。
	const fresh = await allow("desk", "laptop");
	assert.equal((await send(fresh, 3)).status, 200);
	query("UPDATE devices SET token='other' WHERE name='laptop'");
	assert.equal((await send(fresh, 4)).status, 403);
	const text = JSON.stringify(readSnapshot(dir));
	for (const { token } of query("SELECT token FROM devices")) assert.ok(!text.includes(token));
});

test("未声明支持的请求收不到策略、自动信及其步骤，普通信和手动交接不受影响", async (t) => {
	const { allow, letter, advance, accept, pull, call } = await setup(t);
	const permit = await allow("desk", "laptop");
	const plain = await accept("desk", "courier", { kind: "message", at, to: "laptop", text: '正文含有 "permit" 字样' });
	const manual = await accept("desk", "courier", letter("laptop", topicOf(1)));
	const ready = await advance("desk", "laptop", manual, "ready");
	const auto = await accept("desk", "courier", letter("laptop", topicOf(2), { permit, point: point(1) }));
	await advance("desk", "laptop", auto, "ready", "release", "take");
	for (const device of ["desk", "laptop"]) {
		const old = await pull(device, "courier", "after=0");
		assert.deepEqual(
			old.items.map(({ id }) => id),
			[plain, manual, ready],
		);
		const full = await pull(device, "courier", "after=0&continuity=0");
		assert.equal(full.items.length, 9);
		assert.equal(full.through, old.through);
	}
	const old = await pull("desk", "chronicle", "after=0");
	assert.equal("links" in old, false);
	for (const path of [
		`${homesPaths.courier}?after=0&continuity=1`,
		`${homesPaths.courier}?continuity=0`,
		`${homesPaths.courier}?after=0&continuity=`,
		`${homesPaths.tasks}?after=0&continuity=0`,
	])
		assert.equal((await call("desk", path)).status, 400, path);
});

test("接续关系只提供给交接双方，未确认和已禁录的不返回，接手时通知编年史", async (t) => {
	const { home, tokens, call, allow, letter, step, advance, accept, pull, closing } = await setup(t, {
		devices: ["desk", "laptop", "phone"],
	});
	const permit = await allow("desk", "laptop");
	const auto = (number, session) => accept("desk", "courier", letter("laptop", topicOf(number), { permit, point: point(session) }));
	const links = async (device, query = "after=0&continuity=0") => (await pull(device, "chronicle", query)).links;
	const id = await auto(1, 1);
	const release = await advance("desk", "laptop", id, "ready", "release");
	for (const device of ["desk", "laptop", "phone"]) assert.deepEqual(await links(device), [], "尚未接手");

	const wakes = { laptop: 0, desk: 0, phone: 0 };
	for (const device of Object.keys(wakes)) {
		const socket = new WebSocket(`${home.url.replace("http", "ws")}${homesPaths.watch}`);
		closing.push(() => socket.terminate());
		socket.on("open", () => socket.send(JSON.stringify({ channel: "chronicle", token: tokens[device] })));
		socket.on("message", () => wakes[device]++);
	}
	await until(() => Object.values(wakes).every((count) => count === 1));
	assert.equal((await step("laptop", "desk", id, "take", release, { point: point(2, 9) })).status, 200);
	await until(() => wakes.desk === 2 && wakes.laptop === 2);
	assert.equal(wakes.phone, 1, "不通知第三方");

	const link = { id, at, from: { device: "desk", ...point(1) }, to: { device: "laptop", ...point(2, 9) } };
	assert.deepEqual(await links("desk"), [link]);
	assert.deepEqual(await links("laptop"), [link]);
	assert.deepEqual(await links("phone"), []);
	const { through, anchor } = await pull("desk", "chronicle", "after=0");
	const later = async () =>
		(await call("desk", `${homesPaths.chronicle}?after=${through}&continuity=${through}`, { checkpoint: `${through}:${anchor}` }))
			.body;
	assert.equal("links" in (await later()), false, "没有变化时省略");

	const second = await auto(2, 3);
	await advance("desk", "laptop", second, "ready", "release", "take");
	assert.deepEqual(
		(await later()).links.map((item) => item.id),
		[id, second],
	);
	await accept("desk", "chronicle", { kind: "forget", session: idOf(1) });
	assert.deepEqual(
		(await later()).links.map((item) => item.id),
		[second],
	);
	await accept("laptop", "chronicle", { kind: "forget", session: idOf(2) });
	assert.deepEqual(await links("desk"), []);
});

test("接续关系较多时只返回最近的部分", async (t) => {
	const { dir, pull } = await setup(t);
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"));
	const insert = db.prepare(
		"INSERT INTO updates(anchor,channel,device,key,kind,data,recipient,letter,action) VALUES ('','courier',?,?,?,?,?,?,?)",
	);
	db.exec("BEGIN");
	for (let i = 1; i <= 700; i++) {
		const original = { kind: "handoff", permit: { consent: "desk/a", grant: "laptop/b" }, point: point(i) };
		insert.run("desk", `l${i}`, "handoff", JSON.stringify(original), "laptop", null, null);
		insert.run("laptop", `t${i}`, "step", JSON.stringify({ kind: "step", at, point: point(i) }), "desk", `desk/l${i}`, "take");
	}
	db.exec("COMMIT");
	db.close();
	const { links } = await pull("desk", "chronicle", "after=0&continuity=0");
	assert.deepEqual([links.length, links[0].id, links.at(-1).id], [500, "desk/l201", "desk/l700"]);
	assert.ok(JSON.stringify(links).length <= 256 * 1024);
});

const modern = ({ kind, permit, point, parent }) => kind === "handoffPolicy" || permit || point || (kind === "page" && parent);
/** 转发到真实服务。legacy 为真时按 0.3.0 的规则响应：不声明支持，拒绝新参数和新字段。为 "posts" 时只对提交这样处理，模拟中途换回旧版。stripped 模拟反向代理去掉能力响应头。 */
async function gateway(world) {
	const state = { legacy: false, posts: [], gets: [], drop: undefined };
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		if (state.down) return request.socket.destroy();
		const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
		const data = body && JSON.parse(body).data;
		const checkpoint = request.headers["x-homes-checkpoint"];
		const headers = { authorization: request.headers.authorization, ...(checkpoint ? { "x-homes-checkpoint": checkpoint } : {}) };
		if (data) state.posts.push(data);
		else state.gets.push(request.url);
		if ((state.legacy === true && request.url.includes("continuity")) || (state.legacy && data && modern(data))) {
			response.writeHead(400, { "x-homes-protocol": "1", "x-homes-checkpoint": checkpoint });
			return response.end('{"error":"invalid"}');
		}
		const reply = await fetch(world.home.url + request.url, { method: request.method, headers, body });
		const text = await reply.text();
		if (data && state.drop?.(data)) return request.socket.destroy();
		const kept = ["x-homes-protocol", "x-homes-checkpoint", "x-homes-tasks", "x-homes-continuity"].filter((name) =>
			reply.headers.has(name),
		);
		const sent = Object.fromEntries(kept.map((name) => [name, reply.headers.get(name)]));
		if (state.legacy === true || state.stripped) delete sent["x-homes-continuity"];
		response.writeHead(reply.status, sent);
		response.end(text);
	});
	server.on("upgrade", (_, socket) => {
		socket.on("error", () => {});
		socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	state.url = `http://127.0.0.1:${server.address().port}`;
	world.closing.push(() => {
		server.closeAllConnections();
		return new Promise((done) => server.close(done));
	});
	return state;
}
/** 每个通道使用独立目录。同一目录再次打开相当于重启。 */
async function open(world, url, device, channel, { start = true, before } = {}) {
	const dir = join(world.base, `${device}-${channel}`);
	configureHub(dir, { url, device, token: world.tokens[device] });
	const hub = openHub(channel, dir);
	world.closing.push(() => hub.close());
	const seen = [];
	const rejected = [];
	hub.onRejected = (item, status) => rejected.push([item.key, status]);
	if (before) hub.beforePush = before;
	if (start) {
		await hub.start((item) => seen.push(item));
		await hub.sync();
	}
	return { hub, seen, rejected };
}

test("客户端先上传策略，拉取后才核对并上传信件，撤权不受拦截影响", async (t) => {
	const world = await setup(t);
	const grant = await world.policy("laptop", "desk", false, true);
	const front = await gateway(world);
	const order = [];
	let verdict = () => true;
	const { hub, rejected } = await open(world, front.url, "desk", "courier", {
		before: (item) => {
			order.push(`check ${item.key}`);
			return verdict(item);
		},
	});
	assert.ok(hub.live() && hub.supportsContinuity());
	assert.equal(hub.continuations, undefined);
	const revision = hub.handoffRevision("laptop");
	assert.equal(revision, await world.revision("desk", "laptop"));
	const peer = await open(world, front.url, "laptop", "courier");
	assert.equal(peer.hub.handoffRevision("desk"), revision, "双方同值");
	for (const name of ["desk", "phone"]) assert.equal(hub.handoffRevision(name), undefined);
	await peer.hub.close();
	assert.equal(peer.hub.handoffRevision("desk"), undefined);
	const message = { kind: "message", at, to: "laptop", text: "普通信" };
	const publish = (items) =>
		hub.atomic(() => {
			for (const [key, data] of items) hub.publish({ key, data });
		});

	front.posts.length = front.gets.length = 0;
	publish([
		["m1", message],
		["p1", policyOf("laptop", true, false, revision)],
		["p2", policyOf("laptop", false, false)],
		["p3", policyOf("laptop", true, true, revision)],
	]);
	await hub.sync();
	assert.deepEqual(
		front.posts.map((data) => [data.kind, data.send, data.receive]),
		[
			["handoffPolicy", false, false],
			["handoffPolicy", true, true],
			["message", undefined, undefined],
		],
		"较早的开启策略不上传，全关策略保留",
	);
	assert.deepEqual(rejected.splice(0), [["p1", 0]]);
	assert.equal(order.at(-1), "check m1");

	const auto = world.letter("laptop", topicOf(1), { permit: { consent: "desk/p3", grant }, point: point(1) });
	front.posts.length = order.length = 0;
	// 拦截发生在同一轮拉取之后，此时已收到对端的撤权。
	await world.policy("laptop", "desk", false, false);
	verdict = ({ data }) => {
		const closed = hub.db
			.prepare("SELECT data FROM hub_updates WHERE device='laptop' AND kind='handoffPolicy' ORDER BY seq DESC")
			.get();
		if (data.permit) return JSON.parse(closed.data).receive;
		if (data.kind === "handoffPolicy") return false;
		return true;
	};
	publish([
		["a1", auto],
		["p4", policyOf("laptop", false, false)],
		["p5", policyOf("laptop", true, true, revision)],
		["m2", message],
	]);
	await hub.sync();
	assert.deepEqual(rejected, [
		["p5", 0],
		["a1", 0],
	]);
	assert.deepEqual(
		front.posts.map(({ kind }) => kind),
		["handoffPolicy", "message"],
	);
	assert.deepEqual(order.slice(0, 2), ["check p4", "check p5"]);
	assert.equal(hub.status().pending, 0);
	assert.equal(hub.status().problem, "");
});

test("服务不支持时保留自动交接且不阻塞普通信，恢复后补发，并补拉期间错过的内容", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	front.legacy = true;
	const permit = await world.allow("desk", "laptop");
	const first = await world.accept("laptop", "courier", { kind: "message", at, to: "desk", text: "旧信" });
	const { hub, seen, rejected } = await open(world, front.url, "desk", "courier");
	// 这段经历与 0.3.0 客户端相同：游标已越过策略，但没有收到。
	assert.deepEqual(
		seen.map(({ id }) => id),
		[first],
	);
	assert.equal(hub.supportsContinuity(), false);
	const auto = hub.publish({ key: "a1", data: world.letter("laptop", topicOf(1), { permit, point: point(1) }) });
	const cancel = { kind: "step", at, to: "laptop", letter: auto.id, parent: auto.id, action: "cancel", text: "取消" };
	hub.publish({ key: "c1", data: cancel });
	hub.publish({ key: "m1", data: { kind: "message", at, to: "laptop", text: "普通信" } });
	await hub.sync();
	assert.equal(hub.status().pending, 2);
	assert.match(hub.status().problem, /不支持自动交接/);
	assert.deepEqual(
		front.posts.map(({ kind }) => kind),
		["message"],
	);

	// devices 仍声明支持、随后却由旧版服务答复时，也不丢弃。
	front.legacy = "posts";
	await hub.sync();
	assert.ok(front.posts.some(({ permit }) => permit));
	assert.equal(hub.status().pending, 2);
	assert.deepEqual(rejected, []);

	front.legacy = false;
	await hub.sync();
	assert.ok(hub.live() && hub.supportsContinuity());
	assert.equal(hub.status().pending, 0);
	assert.equal(hub.status().problem, "");
	const arrived = seen.filter(({ seq }) => seq > 0).map(({ id }) => id);
	assert.ok(arrived.includes(permit.consent) && arrived.includes(permit.grant));
	assert.equal(arrived.filter((id) => id === first).length, 1, "补拉不重复送达");
	const { items } = await world.pull("laptop", "courier", "after=0&continuity=0");
	assert.deepEqual(
		items.slice(-2).map(({ key }) => key),
		["a1", "c1"],
	);

	// 换回 0.3.0 客户端后它只推进 hub_state。再次升级时从自己的位置补拉。
	await hub.close();
	const late = await world.policy("laptop", "desk", false, false);
	const { through, anchor } = await world.pull("desk", "courier", "after=0");
	const db = new DatabaseSync(join(world.base, "desk-courier", "homes.sqlite"));
	db.prepare("UPDATE hub_state SET through=?,mark=?,anchor=?").run(through, through, anchor);
	db.close();
	const again = await open(world, front.url, "desk", "courier");
	assert.ok(again.seen.some(({ id }) => id === late));
});

test("父对话位置不被接受时仍保留正文，升级前后重试不冲突", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	const { hub, rejected } = await open(world, front.url, "desk", "chronicle");
	const parent = { conversation: "old", entry: 0 };
	const branch = (entry) =>
		page(1, { conversation: "branch", parent, messages: [{ entry, at, role: "user", text: `分支 ${entry}` }] });
	hub.publish({ key: "b1", data: branch(1) });
	await hub.sync();
	// 已声明支持，但提交由旧版服务答复。
	front.legacy = "posts";
	hub.publish({ key: "b2", data: branch(2) });
	await hub.sync();
	assert.equal(hub.status().pending, 0);
	// 从一开始就不支持，且回执丢失。
	front.legacy = true;
	front.drop = ({ messages }) => messages[0].entry === 3;
	front.posts.length = 0;
	hub.publish({ key: "b3", data: branch(3) });
	await hub.sync();
	assert.equal(hub.status().pending, 1);
	assert.deepEqual(
		front.posts.map((data) => data.parent),
		[undefined],
	);
	front.drop = undefined;
	front.legacy = false;
	// 服务端已保存不带 parent 的版本，带 parent 重试返回同一条回执。
	const retry = await world.post("desk", "chronicle", branch(2), "b2");
	assert.equal(retry.status, 200);
	assert.equal((await world.post("desk", "chronicle", { ...branch(2), conversation: "else" }, "b2")).status, 409);
	assert.equal((await world.post("desk", "chronicle", branch(1), "b1")).status, 200);
	assert.equal(
		(await world.post("desk", "chronicle", { ...branch(1), parent: { conversation: "old", entry: 5 } }, "b1")).status,
		409,
	);
	await hub.sync();
	assert.equal(hub.status().pending, 0);
	assert.deepEqual(rejected, []);
	const { items } = await world.pull("laptop", "chronicle", "after=0");
	assert.deepEqual(
		items.map(({ key, data }) => [key, data.parent, data.messages[0].text]),
		[
			["b1", parent, "分支 1"],
			["b2", undefined, "分支 2"],
			["b3", undefined, "分支 3"],
		],
	);
});

test("接续关系随编年史同步，离线和重启后可用，本机禁录立即生效", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	const permit = await world.allow("desk", "laptop");
	const complete = async (number) => {
		const data = world.letter("laptop", topicOf(number), { permit, point: point(number) });
		const id = await world.accept("desk", "courier", data);
		await world.advance("desk", "laptop", id, "ready", "release", "take");
		return id;
	};
	const ids = (hub) => hub.continuations().map(({ id }) => id);
	const first = await complete(1);
	const one = await open(world, front.url, "desk", "chronicle");
	assert.deepEqual(ids(one.hub), [first]);
	const second = await complete(3);
	await one.hub.sync();
	assert.deepEqual(ids(one.hub), [first, second]);
	await one.hub.sync();
	assert.deepEqual(ids(one.hub), [first, second], "省略表示没有变化");
	await one.hub.close();
	assert.deepEqual(one.hub.continuations(), []);

	const offline = await open(world, front.url, "desk", "chronicle", { start: false });
	assert.deepEqual(ids(offline.hub), [first, second]);
	await offline.hub.start(() => {});
	offline.hub.publish({ key: "f1", data: { kind: "forget", session: idOf(1) } });
	assert.deepEqual(ids(offline.hub), [second]);
	await offline.hub.sync();
	assert.deepEqual(ids(offline.hub), [second]);

	// 0.3.0 客户端推进过游标后，重新取得完整结果。
	await offline.hub.close();
	const third = await complete(4);
	const { through, anchor } = await world.pull("desk", "chronicle", "after=0");
	const db = new DatabaseSync(join(world.base, "desk-chronicle", "homes.sqlite"));
	db.prepare("UPDATE hub_state SET through=?,mark=?,anchor=?").run(through, through, anchor);
	db.close();
	const again = await open(world, front.url, "desk", "chronicle");
	assert.deepEqual(ids(again.hub), [second, third]);
});

for (const retention of [false, true])
	test(`备份不导出策略、授权和对话位置（${retention ? "v3" : "v2"}）`, async (t) => {
		const world = await setup(t, { retention });
		const { dir, accept, letter, allow, advance } = world;
		const source = "aaaaaaaa-0000-4000-8000-00000000000a";
		const target = "bbbbbbbb-0000-4000-8000-00000000000b";
		const secret = [source, target, "parent-marker", "point-marker", "handoffPolicy", "permit"];
		await accept("desk", "chronicle", page(5, { parent: { conversation: "parent-marker", entry: 3 } }));
		if (retention) await accept("desk", "retention", { kind: "permanent", session: idOf(5) }, `p-${idOf(5)}`);
		const permit = await allow("desk", "laptop");
		const versions = (await world.revision("desk", "laptop")).split(".");
		const where = (session) => ({ session, conversation: "point-marker", entry: 987654321012345 });
		const id = await accept("desk", "courier", letter("laptop", topicOf(1), { permit, point: where(source) }));
		const release = await advance("desk", "laptop", id, "ready", "release");
		assert.equal((await world.step("laptop", "desk", id, "take", release, { point: where(target) })).status, 200);
		revokeDevice(dir, "laptop");

		const snapshot = JSON.parse(JSON.stringify(readSnapshot(dir)));
		assert.equal(snapshot.courier.filter(({ data }) => data.kind === "handoffPolicy").length, 4);
		const files = renderBackup(snapshot);
		const text = [...files].flat().join("\n");
		for (const word of [...secret, permit.consent, permit.grant, "revoked-", "987654321012345", ...versions])
			assert.ok(!text.includes(word), word);
		for (const word of ["虚构交接", "虚构消息", "交接接手"]) assert.ok(text.includes(word), word);
		const { kind, state } = parseBackupState(files.get("README.md"));
		const last = Math.max(...snapshot.courier.map(({ seq }) => seq));
		assert.deepEqual([kind, state.v, state.maxSeq], ["valid", retention ? 2 : 1, last], "策略仍计入历史校验");
		if (retention) {
			const broken = { ...snapshot, courier: snapshot.courier.filter(({ data }) => data.kind !== "handoffPolicy") };
			assert.throws(() => renderBackup(broken), { code: "INVALID_RETENTION" });
		}
	});

/** 直接读写服务端数据库，模拟旧版程序。 */
function database(dir, fn) {
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"));
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

test("离线提交的授权只对当时登记的设备有效，同名设备重新登记后不能获得", async (t) => {
	for (const replaced of ["laptop", "desk"]) {
		const world = await setup(t);
		const front = await gateway(world);
		const first = await open(world, front.url, "desk", "courier");
		const revision = first.hub.handoffRevision("laptop");
		await first.hub.close();

		// 离线启动，未联网时仍可作出授权决定。
		front.down = true;
		const offline = await open(world, front.url, "desk", "courier");
		assert.equal(offline.hub.handoffRevision("laptop"), revision);
		offline.hub.publish({ key: "on", data: policyOf("laptop", true, true, revision) });
		offline.hub.publish({ key: "m1", data: { kind: "message", at, to: "laptop", text: "普通信" } });
		await offline.hub.close();

		revokeDevice(world.dir, replaced);
		world.tokens[replaced] = registerDevice(world.dir, replaced);
		front.down = false;
		const again = await open(world, front.url, "desk", "courier");
		assert.deepEqual(
			again.seen.filter(({ seq }) => seq === 0).map(({ key, data }) => [key, data.revision]),
			[
				["on", revision],
				["m1", undefined],
			],
			"重启后按原版本重放",
		);
		assert.deepEqual(again.rejected, [["on", 403]]);
		assert.equal(again.hub.status().pending, 0, "不阻塞普通信");
		const { items } = await world.pull("laptop", "courier", "after=0&continuity=0");
		assert.deepEqual(
			items.map(({ key }) => key),
			["m1"],
		);

		// 旧设置界面带着原版本提交时不入队，重新确认后可以授权。
		const fresh = again.hub.handoffRevision("laptop");
		assert.notEqual(fresh, revision);
		for (const stale of [revision, undefined, fresh.split(".").reverse().join(".")])
			assert.throws(() => again.hub.publish({ key: "stale", data: policyOf("laptop", true, false, stale) }), /重新确认/);
		assert.equal(again.hub.status().pending, 0);
		again.hub.publish({ key: "off", data: policyOf("laptop", false, false) });
		again.hub.publish({ key: "renewed", data: policyOf("laptop", true, true, fresh) });
		await again.hub.sync();
		assert.equal(again.hub.status().pending, 0);
		const grant = await world.policy("laptop", "desk", true, true);
		const permit = { consent: "desk/renewed", grant };
		await world.accept("desk", "courier", world.letter("laptop", topicOf(1), { permit, point: point(1) }));
	}
});

test("版本不符的部分撤权被拒时关闭原授权，全关策略始终接受", async (t) => {
	const { policy, post, pull, revision, dir, tokens } = await setup(t);
	const current = async () => {
		const { items } = await pull("desk", "courier", "after=0&continuity=0");
		const { key, data } = items.filter((item) => item.device === "desk").at(-1);
		return [key.startsWith("revoked-"), data.send, data.receive];
	};
	const old = await revision("desk", "laptop");
	for (const missing of [undefined, `${"0".repeat(32)}.${"1".repeat(32)}`]) {
		await policy("desk", "laptop", true, true);
		const { status, body } = await post("desk", "courier", policyOf("laptop", false, true, missing));
		assert.deepEqual([status, body.error], [403, "forbidden"]);
		assert.deepEqual(await current(), [true, false, false]);
	}
	for (const bad of ["", "x", 1, null])
		assert.equal((await post("desk", "courier", { ...policyOf("laptop", true, true), revision: bad })).status, 400);

	await policy("desk", "laptop", true, true);
	revokeDevice(dir, "laptop");
	assert.equal((await post("desk", "courier", policyOf("laptop", false, false, old))).status, 200, "对端撤销后仍可全关");
	tokens.laptop = registerDevice(dir, "laptop");
	assert.equal((await post("desk", "courier", policyOf("laptop", false, true, old))).status, 403);
	assert.deepEqual(await current(), [false, false, false]);
	assert.equal((await post("desk", "courier", policyOf("laptop", false, false))).status, 200);
	await policy("desk", "laptop", true, false);
	assert.deepEqual(await current(), [false, true, false]);
});

test("既有设备只初始化一次登记版本，旧版程序重新登记后也会更换", async (t) => {
	const world = await setup(t, { retention: true });
	const { dir, call, revision, allow, pull, post, letter } = world;
	// 还原为 0.3.0 留下的数据库。
	const before = await revision("desk", "laptop");
	database(dir, (db) => db.exec("DROP TRIGGER registration_added; DROP TRIGGER registration_changed; DROP TABLE registrations;"));
	const other = await startHomes({ dir, port: 0 });
	await other.close();
	const upgraded = await revision("desk", "laptop");
	assert.match(upgraded, /^[a-f0-9]{32}\.[a-f0-9]{32}$/);
	assert.notEqual(upgraded, before);
	await (await startHomes({ dir, port: 0 })).close();
	assert.equal(await revision("desk", "laptop"), upgraded, "再次启动不变");
	assert.equal(
		database(dir, (db) => db.prepare("PRAGMA user_version").get().user_version),
		3,
	);

	const permit = await allow("desk", "laptop");
	const token = database(dir, (db) => {
		const { token } = db.prepare("SELECT token FROM devices WHERE name='laptop'").get();
		// 0.3.0 撤销和登记时执行的语句。
		db.exec("UPDATE devices SET token=NULL WHERE name='laptop'");
		db.prepare("INSERT OR REPLACE INTO devices VALUES (?,?,0)").run("laptop", token);
		return token;
	});
	assert.notEqual(await revision("desk", "laptop"), upgraded);
	assert.equal((await post("desk", "courier", letter("laptop", topicOf(1), { permit, point: point(1) }))).status, 403);
	// 新版服务启动时补写关闭记录，客户端据此显示实际状态。
	await (await startHomes({ dir, port: 0 })).close();
	const { items } = await pull("desk", "courier", "after=0&continuity=0");
	assert.equal(items.filter(({ key }) => key.startsWith("revoked-")).length, 2);
	const listed = JSON.stringify((await call("desk", homesPaths.devices)).body);
	assert.ok(!listed.includes(token));
});

/** 与信使相同的核对方式：服务不支持或信件数据不是最新时，无法确认授权，返回 false。 */
function guarded(hub, checked) {
	hub.beforePush = ({ key, data }) => {
		checked.push(key);
		const automatic = data.kind === "handoffPolicy" || data.permit || data.point;
		if (!automatic) return true;
		return hub.supportsContinuity() && (data.kind === "handoffPolicy" || hub.live());
	};
}

for (const reason of ["缺少能力响应头", "旧版服务"])
	test(`${reason}时不核对也不丢弃部分撤权、自动信和步骤，重启恢复后补发`, async (t) => {
		const world = await setup(t);
		const front = await gateway(world);
		const grant = await world.policy("laptop", "desk", true, true);
		const inbound = await world.policy("desk", "laptop", true, true);
		const incoming = await world.accept(
			"laptop",
			"courier",
			world.letter("desk", topicOf(1, "laptop"), { permit: { consent: grant, grant: inbound }, point: point(1) }),
		);
		const checked = [];
		const rejected = [];
		const launch = async () => {
			const opened = await open(world, front.url, "desk", "courier", { start: false });
			guarded(opened.hub, checked);
			opened.hub.onRejected = ({ key }, status) => rejected.push([key, status]);
			await opened.hub.start(() => {});
			await opened.hub.sync();
			return opened.hub;
		};
		let hub = await launch();
		front.down = true;
		const auto = world.letter("laptop", topicOf(2), { permit: { consent: inbound, grant }, point: point(2) });
		hub.publish({ key: "a1", data: auto });
		const common = { kind: "step", at, to: "laptop", text: "演示" };
		hub.publish({ key: "s1", data: { ...common, letter: incoming, parent: incoming, action: "ready", checklist } });
		hub.publish({ key: "c1", data: { ...common, letter: "desk/a1", parent: "desk/a1", action: "cancel" } });
		hub.publish({ key: "m1", data: { kind: "message", at, to: "laptop", text: "普通信" } });
		await hub.sync();
		await hub.close();

		// 重启后的首次同步就遇到能力缺失。
		front.down = false;
		if (reason === "旧版服务") front.legacy = true;
		else front.stripped = true;
		checked.length = front.posts.length = 0;
		hub = await launch();
		assert.deepEqual(checked, ["m1"], "只核对普通信");
		assert.deepEqual(
			front.posts.map(({ kind }) => kind),
			["message"],
		);
		assert.equal(hub.status().pending, 3);
		assert.match(hub.status().problem, /不支持自动交接/);

		await hub.close();
		front.legacy = front.stripped = false;
		hub = await launch();
		assert.deepEqual(rejected, []);
		assert.equal(hub.status().pending, 0);
		assert.equal(hub.status().problem, "");
		const { items } = await world.pull("desk", "courier", "after=0&continuity=0");
		assert.deepEqual(
			items.slice(-3).map(({ key }) => key),
			["a1", "s1", "c1"],
		);

		// 部分撤权经过同样的中断后仍然生效。
		front.down = true;
		hub.publish({ key: "partial", data: policyOf("laptop", true, false, hub.handoffRevision("laptop")) });
		await hub.sync();
		await hub.close();
		front.down = false;
		if (reason === "旧版服务") front.legacy = true;
		else front.stripped = true;
		hub = await launch();
		assert.equal(hub.status().pending, 1);
		await hub.close();
		front.legacy = front.stripped = false;
		hub = await launch();
		assert.deepEqual([hub.status().pending, rejected], [0, []]);
		const denied = await world.post(
			"laptop",
			"courier",
			world.letter("desk", topicOf(3, "laptop"), { permit: { consent: grant, grant: inbound }, point: point(1) }),
		);
		assert.equal(denied.status, 403, "对端不能再发起");
	});

test("暂缺能力头或暂时多人时延后自动提醒，恢复后只投一次，期间撤权则丢弃", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	let single = true;
	const connect = async (device, url) => {
		const { hub } = await open(world, url, device, "courier", { start: false });
		const box = new Mailbox(hub, [], () => device === "desk" || single);
		await box.journal.start(30000);
		box.baseline();
		await hub.sync();
		box.configure({ session: "", notify: true, topics: true });
		const policy = async (enabled) => {
			const [{ peer, revision }] = box.handoffAccess().peers;
			box.handoffPolicy({ peer, revision, send: enabled, receive: enabled });
			await hub.sync();
		};
		await policy(true);
		return { hub, box, policy };
	};
	const a = await connect("desk", world.home.url);
	const b = await connect("laptop", front.url);
	await a.hub.sync();
	const send = async (n) => {
		const { id, topic } = a.box.handoff({ to: "laptop", key: "demo", text: "核对", checklist }, idOf(n), {
			...point(n),
			conversation: "1",
		});
		await a.hub.sync();
		await b.hub.sync();
		assert.equal(b.box.autoLink(topic, idOf(n + 1)), true);
		assert.ok(b.box.automatic(id, idOf(n + 1)));
		return id;
	};
	const queue = new Reminders();
	const cards = [];
	const inputs = [];
	const tick = async (busy = false) => {
		queue.tick(
			b.box,
			1,
			async (card, current) => {
				if ((busy && card.text) || !current()) return false;
				if (card.text) inputs.push(card);
				else cards.push(card.ref.id);
				return true;
			},
			() => true,
		);
		await queue.close();
	};
	const id = await send(1);
	await tick(true);
	assert.deepEqual(cards, [id]);
	front.stripped = true;
	await b.hub.sync();
	assert.ok(b.hub.live() && !b.hub.supportsContinuity());
	await tick();
	const ordinary = a.box.send({ to: "laptop", key: "plain", kind: "message", text: "传话" }, idOf(1));
	await a.hub.sync();
	await b.hub.sync();
	await tick();
	await tick();
	assert.deepEqual(
		inputs.map((c) => c.ref.id),
		[ordinary.id],
	);
	assert.match(inputs[0].text, /不要自动交接/);
	front.stripped = false;
	await b.hub.sync();
	await tick();
	await tick();
	assert.deepEqual(
		inputs.map((c) => c.ref.id),
		[ordinary.id, id],
	);
	assert.match(inputs[1].text, /已授权的接续请求/);
	b.box.respond({ id, action: "ready", text: "准备", checklist }, idOf(2));
	await b.hub.sync();
	await a.hub.sync();
	a.box.respond({ id, action: "release", text: "放行", checklist }, idOf(1), { ...point(1, 9), conversation: "1" });
	await a.hub.sync();
	await b.hub.sync();
	assert.equal(b.box.handoffStatus(id, idOf(2)).next, "take");
	single = false;
	await tick();
	assert.equal(inputs.length, 2);
	single = true;
	await tick();
	await tick();
	assert.equal(inputs.length, 3);
	assert.match(inputs[2].text, /已放行/);
	const revoked = await send(3);
	await tick(true);
	front.stripped = true;
	await a.policy(false);
	await b.hub.sync();
	await tick();
	front.stripped = false;
	await b.hub.sync();
	assert.ok(!b.box.automatic(revoked, idOf(4)));
	await tick();
	assert.deepEqual(b.box.arrivals(), []);
	await a.policy(true);
	await b.hub.sync();
	await tick();
	assert.equal(inputs.length, 3);
	assert.deepEqual(cards, [id, ordinary.id, revoked]);
});

test("信使离线撤回接收后，缺能力头时保留队列，恢复后只撤回接收", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	const connect = async (device, url) => {
		const { hub } = await open(world, url, device, "courier", { start: false });
		const box = new Mailbox(hub);
		await box.journal.start(30000);
		await hub.sync();
		box.configure({ session: "", notify: true, topics: true });
		const access = () => box.handoffAccess().peers[0];
		const set = (receive) => {
			const { peer, revision } = access();
			box.handoffPolicy({ peer, revision, send: true, receive });
		};
		set(true);
		await hub.sync();
		return { hub, access, set };
	};
	const a = await connect("desk", front.url);
	const b = await connect("laptop", world.home.url);
	await a.hub.sync();
	assert.ok(a.access().canReceive && b.access().canSend);
	front.posts.length = 0;
	front.down = true;
	a.set(false);
	await a.hub.sync();
	assert.equal(a.hub.status().pending, 1);
	front.stripped = true;
	front.down = false;
	await a.hub.sync();
	assert.equal(a.hub.status().pending, 1);
	assert.match(a.hub.status().problem, /不支持自动交接/);
	assert.deepEqual(front.posts, []);
	await b.hub.sync();
	assert.equal(b.access().canSend, true, "本机尚未同步的撤权不代表远端已经撤权");
	front.stripped = false;
	await a.hub.sync();
	await b.hub.sync();
	assert.equal(a.hub.status().pending, 0);
	assert.deepEqual(
		front.posts.map(({ kind, send, receive }) => [kind, send, receive]),
		[["handoffPolicy", true, false]],
	);
	assert.deepEqual([a.access().canSend, a.access().canReceive], [true, false]);
	assert.deepEqual([b.access().canSend, b.access().canReceive], [false, true]);
});

test("上传较久使拉取结果过期时，先重新拉取再核对自动信", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	const consent = await world.policy("desk", "laptop", true, true);
	const grant = await world.policy("laptop", "desk", true, true);
	const checked = [];
	const { hub, rejected } = await open(world, front.url, "desk", "courier");
	guarded(hub, checked);
	const clock = Date.now;
	let shift = 0;
	t.mock.method(Date, "now", () => clock() + shift);
	front.drop = ({ text }) => {
		if (text === "较慢") shift += 120_000;
		return false;
	};
	front.gets.length = 0;
	hub.atomic(() => {
		hub.publish({ key: "slow", data: { kind: "message", at, to: "laptop", text: "较慢" } });
		hub.publish({ key: "a1", data: world.letter("laptop", topicOf(1), { permit: { consent, grant }, point: point(1) }) });
	});
	await hub.sync();
	assert.deepEqual(rejected, []);
	assert.deepEqual(checked, ["slow", "a1"]);
	assert.equal(hub.status().pending, 0);
	assert.ok(front.gets.filter((url) => url.startsWith(homesPaths.courier)).length >= 2);
});

test("回调暂时无法判断时留在队列，全关策略仍立即发送", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	const consent = await world.policy("desk", "laptop", true, true);
	const grant = await world.policy("laptop", "desk", true, true);
	const { hub, rejected } = await open(world, front.url, "desk", "courier");
	let ready = false;
	hub.beforePush = () => {
		if (!ready) throw new Error("成员名单尚未就绪");
		return true;
	};
	const revision = hub.handoffRevision("laptop");
	hub.atomic(() => {
		hub.publish({ key: "a1", data: world.letter("laptop", topicOf(1), { permit: { consent, grant }, point: point(1) }) });
		hub.publish({ key: "m1", data: { kind: "message", at, to: "laptop", text: "普通信" } });
	});
	await hub.sync();
	assert.deepEqual(rejected, []);
	assert.equal(hub.status().pending, 2);
	ready = true;
	await hub.sync();
	assert.equal(hub.status().pending, 0);

	ready = false;
	hub.publish({ key: "p1", data: policyOf("laptop", true, false, revision) });
	await hub.sync();
	assert.equal(hub.status().pending, 1);
	hub.publish({ key: "p2", data: policyOf("laptop", false, false) });
	await hub.sync();
	assert.deepEqual(rejected, [["p1", 0]], "已被全关策略取代");
	assert.equal(hub.status().pending, 0);
	const { items } = await world.pull("desk", "courier", "after=0&continuity=0");
	assert.deepEqual(
		items.slice(-3).map(({ key }) => key),
		["a1", "m1", "p2"],
	);
});

test("拦截策略与回调中提交的全关策略同时生效，回调失败时保留原策略", async (t) => {
	const world = await setup(t);
	const front = await gateway(world);
	await world.policy("desk", "laptop", true, true);
	const { hub } = await open(world, front.url, "desk", "courier");
	const queued = () =>
		hub.db
			.prepare("SELECT key FROM hub_updates WHERE seq=0")
			.all()
			.map(({ key }) => key);
	hub.beforePush = () => false;
	let fail = true;
	hub.onRejected = ({ data }, status) => {
		assert.equal(status, 0);
		if (data.kind !== "handoffPolicy") return;
		hub.publish({ key: "closed", data: policyOf("laptop", false, false) });
		if (fail) throw new Error("写入失败");
	};
	hub.publish({ key: "partial", data: policyOf("laptop", true, false, hub.handoffRevision("laptop")) });
	await hub.sync();
	assert.deepEqual(queued(), ["partial"]);
	assert.match(hub.status().problem, /尚未同步/);
	fail = false;
	await hub.sync();
	assert.deepEqual(queued(), []);
	assert.equal(hub.status().problem, "");
	const { items } = await world.pull("desk", "courier", "after=0&continuity=0");
	assert.equal(items.at(-1).key, "closed");
});
