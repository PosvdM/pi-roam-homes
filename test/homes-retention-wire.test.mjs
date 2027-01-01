import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub, resumeHub } from "../packages/core/hub.ts";
import { permanentKey } from "../packages/core/retention-wire.ts";
import { activateRetention } from "../services/homes/activate.mjs";
import { renderBackup } from "../services/homes/markdown.mjs";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const database = (dir) => join(dir, "homes-server.sqlite");
const page = (session, text = "虚构消息", entry = 1) => ({
	kind: "page",
	session,
	conversation: "main",
	messages: [{ entry, at: 1, role: "user", text }],
});
const permanent = (session) => ({ key: permanentKey(session), data: { kind: "permanent", session } });
const tip = { e: "0123456789abcdef", u: "fedcba9876543210" };

function sandbox(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const dir = mkdtempSync(join(root, ".tmp", "homes-retention-"));
	const cleanups = [];
	t.after(async () => {
		for (const fn of cleanups.reverse()) await fn();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	return { dir, own: (fn) => cleanups.push(fn) };
}
async function until(check, message = "等待超时") {
	for (let i = 0; i < 600; i++) {
		if (await check()) return;
		await delay(10);
	}
	assert.fail(message);
}

/** 绕过离线管理命令直接写入切换记录，用于构造无效的库。 */
function cutover(dir, change = {}) {
	const db = new DatabaseSync(database(dir));
	try {
		const row = {
			channel: "cutover",
			device: "@server",
			key: "v1",
			kind: "cutover",
			session: null,
			freeze: 0,
			tip: null,
			...change,
		};
		const data = change.data ?? JSON.stringify({ kind: "cutover", freeze: row.freeze, tip: row.tip });
		db.prepare("INSERT INTO updates(anchor,channel,device,key,kind,data,session) VALUES(?,?,?,?,?,?,?)").run(
			randomBytes(16).toString("hex"),
			row.channel,
			row.device,
			row.key,
			row.kind,
			data,
			row.session,
		);
		db.exec("PRAGMA user_version=3");
	} finally {
		db.close();
	}
}
function query(dir, sql, ...values) {
	const db = new DatabaseSync(database(dir), { readOnly: true });
	try {
		return db
			.prepare(sql)
			.all(...values)
			.map((row) => ({ ...row }));
	} finally {
		db.close();
	}
}

function client(home, device, token, checkpoint = "0") {
	const call = async (path, options = {}) => {
		const response = await fetch(home.url + path, {
			...options,
			headers: {
				authorization: `Bearer ${token}`,
				...(checkpoint ? { "x-homes-checkpoint": checkpoint } : {}),
				...options.headers,
			},
		});
		return { status: response.status, headers: response.headers, body: await response.json() };
	};
	return {
		device,
		token,
		call,
		knowing: (next) => client(home, device, token, next),
		post: (channel, key, data, extra = {}) =>
			call(homesPaths[channel], { method: "POST", body: JSON.stringify({ key, data, ...extra }) }),
		keep(session) {
			const { key, data } = permanent(session);
			return this.post("retention", key, data);
		},
		async pull(channel) {
			const { status, body } = await call(homesPaths[channel]);
			assert.equal(status, 200, JSON.stringify(body));
			return body;
		},
	};
}

async function setup(t, names, { active = true } = {}) {
	const box = sandbox(t);
	const dir = join(box.dir, "server");
	const home = { url: "" };
	let running;
	let port = 0;
	home.start = async () => {
		running = await startHomes({ dir, port });
		home.url = running.url;
		// 等待同端口重启后旧 keep-alive 连接完成关闭通知。
		if (port) await delay(50);
		port = Number(new URL(running.url).port);
	};
	home.stop = async () => {
		await running?.close();
		running = undefined;
	};
	box.own(() => home.stop());
	const tokens = Object.fromEntries(names.map((name) => [name, registerDevice(dir, name)]));
	if (active) activateRetention({ dir, empty: true });
	await home.start();
	const open = async (device, channel, { start = true } = {}) => {
		const target = join(box.dir, device);
		configureHub(target, { url: home.url, device, token: tokens[device] });
		const hub = openHub(channel, target);
		box.own(() => hub.close());
		const seen = [];
		const rejected = [];
		hub.onRejected = (item, status) => rejected.push([item.key, status]);
		if (start) await hub.start((item) => seen.push(item));
		return { hub, seen, rejected, dir: target };
	};
	return { box, dir, home, tokens, open, clients: names.map((name) => client(home, name, tokens[name])) };
}

/** 记录客户端发出的请求。intercept 可代替服务端答复。 */
function spy(box) {
	const original = globalThis.fetch;
	const log = [];
	const state = { log, intercept: undefined, posts: () => log.filter((line) => line === "POST /v1/retention").length };
	globalThis.fetch = async (url, options = {}) => {
		const { pathname } = new URL(url);
		log.push(`${options.method ?? "GET"} ${pathname}`);
		return state.intercept?.(pathname, options) ?? original(url, options);
	};
	box.own(() => {
		globalThis.fetch = original;
	});
	return state;
}
const refuse = (status, error, options) =>
	new Response(JSON.stringify({ error }), {
		status,
		headers: { "x-homes-protocol": "1", "x-homes-checkpoint": options.headers["x-homes-checkpoint"] },
	});
const ready = (hub) => until(() => hub.status().status === "ready" && hub.live(), "同步未就绪");

async function watch(home, first) {
	const socket = new WebSocket(home.url.replace("http", "ws") + homesPaths.watch);
	const frames = [];
	const closed = once(socket, "close").then(([code]) => code);
	closed.catch(() => {});
	socket.on("message", (bytes) => frames.push(JSON.parse(bytes.toString()).channel));
	await once(socket, "open");
	socket.send(JSON.stringify(first));
	return { socket, frames, closed };
}

test("permanentKey 只接受会话 UUID，映射唯一且符合幂等键格式", () => {
	const session = randomUUID();
	assert.equal(permanentKey(session), `p-${session}`);
	assert.match(permanentKey(session), /^[A-Za-z0-9_-]{1,64}$/);
	for (const bad of ["", "session", session.toUpperCase(), `${session}0`, undefined, null, 1])
		assert.throws(() => permanentKey(bad), /会话 ID 格式错误/);
});

test("未启用的库保持版本 2，不提供 retention 接口、响应头和通知", async (t) => {
	const session = randomUUID();
	const {
		dir,
		home,
		clients: [desk],
	} = await setup(t, ["desk"], { active: false });
	const devices = await desk.call(homesPaths.devices);
	assert.equal(devices.status, 200);
	assert.equal(devices.headers.get("x-homes-retention"), null);
	assert.equal(devices.headers.get("x-homes-tasks"), "1");
	assert.equal((await desk.post("chronicle", "a", page(session))).status, 200);
	assert.equal((await desk.call(homesPaths.retention)).status, 404);
	assert.equal((await desk.keep(session)).status, 404);
	const socket = await watch(home, { channel: "retention", token: desk.token });
	assert.equal(await socket.closed, 1008);
	assert.deepEqual(query(dir, "PRAGMA user_version"), [{ user_version: 2 }]);
	assert.deepEqual(query(dir, "SELECT DISTINCT channel FROM updates"), [{ channel: "chronicle" }]);
});

test("已启用的库必须有且仅有一条有效的切换记录，否则拒绝打开且不改动内容", async (t) => {
	const box = sandbox(t);
	const fresh = () => {
		const dir = mkdtempSync(join(box.dir, "server-"));
		registerDevice(dir, "desk");
		return dir;
	};
	const json = (value) => ({ data: JSON.stringify(value) });
	const invalid = [
		{ channel: "chronicle" },
		{ device: "desk" },
		{ key: "v2" },
		{ kind: "permanent" },
		{ session: randomUUID() },
		{ data: "{" },
		json(null),
		json({ kind: "cutover", freeze: 0 }),
		json({ kind: "cutover", freeze: 0, tip: null, extra: 1 }),
		json({ kind: "other", freeze: 0, tip: null }),
		{ freeze: -1 },
		{ freeze: 0.5 },
		{ freeze: "0" },
		// 第一条记录的编号是 1，冻结位置必须更小。
		{ freeze: 1, tip },
		{ tip },
	];
	for (const change of invalid) {
		const dir = fresh();
		cutover(dir, change);
		const before = query(dir, "SELECT * FROM updates");
		await assert.rejects(startHomes({ dir, port: 0 }), /切换记录/, JSON.stringify(change));
		assert.throws(() => registerDevice(dir, "laptop"), /切换记录/);
		assert.deepEqual(query(dir, "SELECT * FROM updates"), before);
	}
	const missing = fresh();
	const db = new DatabaseSync(database(missing));
	db.exec("PRAGMA user_version=3");
	db.close();
	await assert.rejects(startHomes({ dir: missing, port: 0 }), /切换记录/);

	const twice = fresh();
	cutover(twice);
	cutover(twice, { key: "v2" });
	await assert.rejects(startHomes({ dir: twice, port: 0 }), /切换记录/);

	// 已有备份时，冻结位置大于 0，且必须带有前沿。
	const backed = fresh();
	const first = await startHomes({ dir: backed, port: 0 });
	const token = registerDevice(backed, "laptop");
	assert.equal((await client(first, "laptop", token).post("chronicle", "a", page(randomUUID()))).status, 200);
	await first.close();
	cutover(backed, { freeze: 1, tip });
	await (await startHomes({ dir: backed, port: 0 })).close();
	for (const bad of [null, {}, { e: tip.e, u: "短" }, { ...tip, extra: 1 }]) {
		const db = new DatabaseSync(database(backed));
		db.prepare("UPDATE updates SET data=? WHERE channel='cutover'").run(JSON.stringify({ kind: "cutover", freeze: 1, tip: bad }));
		db.close();
		await assert.rejects(startHomes({ dir: backed, port: 0 }), /切换记录/, JSON.stringify(bad));
	}
});

test("只在 /v1/devices 成功时宣告支持，永久标记须有本设备已确认的归档，重试返回同一回执", async (t) => {
	const session = randomUUID();
	const {
		dir,
		home,
		clients: [desk, laptop],
	} = await setup(t, ["desk", "laptop"]);
	assert.equal((await desk.call(homesPaths.devices)).headers.get("x-homes-retention"), "1");
	for (const [path, options, status] of [
		[`${homesPaths.devices}?a=1`, {}, 400],
		[homesPaths.devices, { method: "POST", body: "{}" }, 405],
		[homesPaths.devices, { headers: { authorization: "Bearer x" } }, 401],
		[homesPaths.chronicle, {}, 200],
	]) {
		const reply = await desk.call(path, options);
		assert.equal(reply.status, status);
		assert.equal(reply.headers.get("x-homes-retention"), null);
	}

	assert.deepEqual(await desk.keep(session).then(({ status, body }) => ({ status, body })), {
		status: 409,
		body: { error: "page_missing" },
	});
	assert.equal((await desk.post("chronicle", "a", page(session))).status, 200);
	// 其他设备不能代为标记，即使会话 ID 相同。
	assert.deepEqual((await laptop.keep(session)).body, { error: "page_missing" });
	const first = await desk.keep(session);
	assert.equal(first.status, 200);
	assert.deepEqual((await desk.keep(session)).body, first.body);
	const again = await Promise.all([desk.keep(session), desk.keep(session)]);
	for (const { body } of again) assert.deepEqual(body, first.body);

	// 两台设备的同名会话各自标记。
	assert.equal((await laptop.post("chronicle", "a", page(session))).status, 200);
	assert.equal((await laptop.keep(session)).status, 200);
	assert.deepEqual(
		query(dir, "SELECT device,key,kind,data,session,recipient,topic,letter,action FROM updates WHERE channel='retention'"),
		[
			...["desk", "laptop"].map((device) => ({
				device,
				key: `p-${session}`,
				kind: "permanent",
				data: JSON.stringify({ kind: "permanent", session }),
				session,
				recipient: null,
				topic: null,
				letter: null,
				action: null,
			})),
		],
	);

	// 永久标记由各设备共享。其他频道看不到它和切换记录，但水位照常前进。
	const seen = await laptop.pull("retention");
	assert.deepEqual(
		seen.items.map(({ id, data }) => [id, data]),
		["desk", "laptop"].map((device) => [`${device}/p-${session}`, { kind: "permanent", session }]),
	);
	for (const channel of ["chronicle", "courier", "tasks"]) {
		const { items, through, anchor } = await laptop.pull(channel);
		assert.deepEqual([through, anchor], [seen.through, seen.anchor]);
		assert.ok(items.every(({ data }) => data.kind === "page"));
	}
	assert.equal((await laptop.keep(session)).status, 200);
	await home.stop();
	await home.start();
	assert.deepEqual((await desk.keep(session)).body, first.body, "重启后仍可幂等重试");
});

test("拒绝错误内容、冒用身份、改换会话和伪造切换记录，不写入任何记录", async (t) => {
	const session = randomUUID();
	const other = randomUUID();
	const {
		dir,
		clients: [desk, laptop],
	} = await setup(t, ["desk", "laptop"]);
	for (const [key, id] of [
		["a", session],
		["b", other],
	])
		assert.equal((await desk.post("chronicle", key, page(id))).status, 200);
	const { key, data } = permanent(session);
	const before = query(dir, "SELECT * FROM updates");
	const bad = [
		["retention", "other", data],
		["retention", permanentKey(other), data],
		["retention", key, { ...data, session: other }],
		["retention", key, { ...data, device: "laptop" }],
		["retention", key, { ...data, at: 1 }],
		["retention", key, { kind: "permanent" }],
		["retention", key, { kind: "permanent", session: "x" }],
		["retention", key, { kind: "permanent", session: [session] }],
		["retention", key, { kind: "forget", session }],
		["retention", key, page(session)],
		["retention", key, null],
		["retention", key, [data]],
		["retention", key, data, { device: "laptop" }],
		["retention", "v1", { kind: "cutover", freeze: 0, tip: null }],
		["chronicle", key, data],
		["chronicle", "v1", { kind: "cutover", freeze: 0, tip: null }],
		["tasks", "v1", { kind: "cutover", freeze: 0, tip: null }],
		["courier", key, data],
	];
	for (const [channel, id, value, extra] of bad) {
		const { status, body } = await desk.post(channel, id, value, extra);
		assert.deepEqual([status, body.error], [400, "invalid"], JSON.stringify([channel, id, value]));
	}
	assert.equal((await desk.call("/v1/cutover")).status, 404);
	assert.throws(() => registerDevice(dir, "@server"), /设备名/);

	// 水位缺失、落后于分叉或格式错误时，与其他频道一样先行拒绝。
	assert.equal((await desk.knowing("").keep(session)).status, 428);
	assert.equal((await desk.knowing("bad").keep(session)).status, 400);
	assert.deepEqual((await desk.knowing(`1:${"0".repeat(32)}`).keep(session)).body, { error: "history_changed" });
	assert.deepEqual((await desk.knowing(`1:${"0".repeat(32)}`).call(homesPaths.retention)).body, { error: "history_changed" });
	assert.deepEqual(query(dir, "SELECT * FROM updates"), before);

	// 撤销后不能再标记或读取，已有标记仍由其他设备可见。
	assert.equal((await desk.keep(session)).status, 200);
	revokeDevice(dir, "desk");
	assert.equal((await desk.keep(other)).status, 401);
	assert.equal((await desk.call(homesPaths.retention)).status, 401);
	assert.deepEqual(
		(await laptop.pull("retention")).items.map(({ id }) => id),
		[`desk/${key}`],
	);
});

test("禁录优先于永久标记，禁录后不接受新标记、重复标记和迟到的页面", async (t) => {
	const [kept, never] = [randomUUID(), randomUUID()];
	const {
		dir,
		clients: [desk, laptop],
	} = await setup(t, ["desk", "laptop"]);
	for (const session of [kept, never]) {
		assert.equal((await desk.post("chronicle", `a-${session}`, page(session, "待清除的虚构正文"))).status, 200);
		assert.equal((await laptop.post("chronicle", `a-${session}`, page(session))).status, 200);
	}
	assert.equal((await desk.keep(kept)).status, 200);
	for (const session of [kept, never]) {
		assert.equal((await desk.post("chronicle", `f-${session}`, { kind: "forget", session })).status, 200);
		for (let i = 0; i < 2; i++) assert.deepEqual((await desk.keep(session)).body, { error: "forgotten" });
		assert.deepEqual((await desk.post("chronicle", `b-${session}`, page(session, "迟到", 2))).body, { error: "forgotten" });
	}
	assert.deepEqual(query(dir, "SELECT data FROM updates WHERE device='desk' AND kind='page'"), [{ data: null }, { data: null }]);
	// 禁录只影响来源设备自己的会话。
	assert.equal((await laptop.keep(kept)).status, 200);
});

test("永久标记只唤醒 retention 连接，其他频道的事件不唤醒它", async (t) => {
	const session = randomUUID();
	const {
		home,
		clients: [desk, laptop],
	} = await setup(t, ["desk", "laptop"]);
	const live = await watch(home, { channel: "retention", token: laptop.token });
	const archive = await watch(home, { channel: "chronicle", token: laptop.token });
	await until(() => live.frames.length === 1 && archive.frames.length === 1);
	await desk.post("chronicle", "a", page(session));
	await until(() => archive.frames.length === 2);
	await desk.keep(session);
	await until(() => live.frames.length === 2);
	await desk.keep(session);
	await delay(50);
	assert.deepEqual(live.frames, ["retention", "retention"]);
	assert.deepEqual(archive.frames, ["chronicle", "chronicle"]);
	for (const { socket, closed } of [live, archive]) {
		socket.close();
		await closed;
	}
});

test("未启用时客户端不访问 retention 接口，标记留在本机，启用后自动补发", async (t) => {
	const session = randomUUID();
	const { box, dir, home, open } = await setup(t, ["desk", "laptop"], { active: false });
	const seen = spy(box);
	const chronicle = await open("desk", "chronicle");
	assert.equal(chronicle.hub.supportsRetention(), false);
	chronicle.hub.publish({ key: "a", data: page(session) });
	await ready(chronicle.hub);
	assert.equal(existsSync(join(chronicle.dir, "retention.sqlite")), false, "普通通道不创建 retention.sqlite");

	const desk = await open("desk", "retention");
	desk.hub.publish(permanent(session));
	await until(() => desk.hub.status().status === "error");
	assert.match(desk.hub.status().problem, /未启用永久收录.*尚未同步/);
	await desk.hub.sync();
	assert.deepEqual([desk.hub.status().pending, desk.hub.live(), desk.hub.supportsRetention()], [1, false, false]);
	await assert.rejects(resumeHub("retention", desk.dir), /未启用永久收录/);
	assert.ok(!seen.log.some((line) => line.endsWith(homesPaths.retention)));
	assert.ok(
		!readFileSync(join(desk.dir, "retention.sqlite")).includes(JSON.parse(readFileSync(join(desk.dir, "homes.json"))).token),
	);

	await home.stop();
	activateRetention({ dir, empty: true });
	await home.start();
	await until(async () => {
		await desk.hub.sync();
		return desk.hub.status().pending === 0;
	});
	await ready(desk.hub);
	await chronicle.hub.sync();
	assert.equal(chronicle.hub.supportsRetention(), true);
	const laptop = await open("laptop", "retention");
	await until(() => laptop.seen.length === 1);
	assert.deepEqual([laptop.seen[0].id, laptop.seen[0].data], [`desk/${permanentKey(session)}`, { kind: "permanent", session }]);
	assert.deepEqual(chronicle.hub.status().problem, "", "其他频道不受启用影响");
	assert.deepEqual(desk.rejected, []);

	// 只认值为 1 的响应头。
	seen.intercept = (path) =>
		path === homesPaths.devices
			? new Response(JSON.stringify([{ device: "desk", online: true, lastSeen: 1 }]), { headers: { "x-homes-retention": "true" } })
			: undefined;
	await desk.hub.sync();
	assert.equal(desk.hub.supportsRetention(), false);
});

test("标记先于归档页到达时留在队列，只在服务端有新记录后重试，页面确认后送达", async (t) => {
	const [session, second] = [randomUUID(), randomUUID()];
	const {
		box,
		open,
		clients: [, laptop],
	} = await setup(t, ["desk", "laptop"]);
	const seen = spy(box);
	let desk = await open("desk", "retention");
	desk.hub.publish(permanent(session));
	desk.hub.publish(permanent(second));
	await until(() => seen.posts() === 2);
	await ready(desk.hub);
	assert.deepEqual([desk.hub.status().pending, desk.hub.status().problem], [2, ""]);
	for (let i = 0; i < 3; i++) await desk.hub.sync();
	assert.equal(seen.posts(), 2, "没有新记录时不重复提交");

	// 其他设备的记录使水位前进，各重试一次。重启后也保留标记。
	assert.equal((await laptop.post("chronicle", "x", page(session))).status, 200);
	seen.log.length = 0;
	await desk.hub.sync();
	assert.equal(seen.posts(), 2);
	await desk.hub.close();
	desk = await open("desk", "retention");
	assert.deepEqual(
		desk.seen.map(({ key, seq }) => [key, seq]),
		[session, second].map((id) => [permanentKey(id), 0]),
	);
	await ready(desk.hub);

	const chronicle = await open("desk", "chronicle");
	chronicle.hub.publish({ key: "a", data: page(session) });
	await until(() => chronicle.hub.status().pending === 0);
	await desk.hub.sync();
	assert.equal(desk.hub.status().pending, 1, "一个会话等待归档不影响其他会话");
	assert.ok(desk.seen.some(({ key, seq }) => key === permanentKey(session) && seq > 0));
	assert.deepEqual(desk.rejected, []);
	assert.equal(desk.hub.publish(permanent(session)).seq > 0, true, "重复标记返回已确认的记录");

	// 会话在等待期间被禁录，标记随之移除且不报错。
	chronicle.hub.publish({ key: `forget-${second}`, data: { kind: "forget", session: second } });
	await until(() => chronicle.hub.status().pending === 0);
	await desk.hub.sync();
	assert.deepEqual([desk.hub.status().pending, desk.hub.status().problem], [0, ""]);
	assert.deepEqual(desk.rejected, [[permanentKey(second), 409]]);
});

test("服务端异常拒绝时保留标记并继续重试，本机拒绝无效标记", async (t) => {
	const session = randomUUID();
	const {
		box,
		open,
		clients: [raw],
	} = await setup(t, ["desk"]);
	assert.equal((await raw.post("chronicle", "a", page(session))).status, 200);
	const seen = spy(box);
	const { hub, rejected } = await open("desk", "retention");
	for (const input of [
		{ key: "other", data: { kind: "permanent", session } },
		{ key: permanentKey(session), data: { kind: "permanent", session, at: 1 } },
		{ key: permanentKey(session), data: { kind: "forget", session } },
		{ key: permanentKey(session), data: { kind: "permanent", session: randomUUID() } },
	])
		assert.throws(() => hub.publish(input), /永久标记/);
	assert.equal(hub.status().pending, 0);
	await ready(hub);

	let answer;
	seen.intercept = (path, options) => (path === homesPaths.retention && options.method === "POST" ? answer(options) : undefined);
	answer = (options) => refuse(400, "invalid", options);
	hub.publish(permanent(session));
	for (const [status, code] of [
		[400, "invalid"],
		[403, "forbidden"],
		[409, "conflict"],
	]) {
		answer = (options) => refuse(status, code, options);
		seen.log.length = 0;
		await hub.sync();
		assert.ok(seen.posts() >= 1 && seen.posts() <= 2, "每轮同步不反复提交");
		assert.equal(hub.status().pending, 1, code);
		assert.match(hub.status().problem, /1 项永久标记未被 Homes 服务接受，本机已生效/);
	}
	// 代理去掉水位标头时，不采信“尚无归档”的答复。
	answer = () => new Response('{"error":"page_missing"}', { status: 409, headers: { "x-homes-protocol": "1" } });
	await hub.sync();
	assert.match(hub.status().problem, /没有确认同步水位/);
	assert.equal(hub.status().pending, 1);

	seen.intercept = undefined;
	await hub.sync();
	assert.deepEqual([hub.status().pending, hub.status().problem], [0, ""]);
	assert.deepEqual(rejected, []);
});

test("还原旧库后暂停并保留标记，核对历史一致后才恢复", async (t) => {
	const [session, later] = [randomUUID(), randomUUID()];
	const {
		box,
		dir,
		home,
		open,
		clients: [raw],
	} = await setup(t, ["desk"]);
	for (const id of [session, later]) assert.equal((await raw.post("chronicle", `a-${id}`, page(id))).status, 200);
	const copy = () => {
		const target = join(box.dir, `${randomUUID()}.sqlite`);
		const db = new DatabaseSync(database(dir), { readOnly: true });
		db.prepare("VACUUM INTO ?").run(target);
		db.close();
		return target;
	};
	const restore = async (file) => {
		await home.stop();
		for (const name of readdirSync(dir)) rmSync(join(dir, name));
		copyFileSync(file, database(dir));
		await home.start();
	};
	const old = copy();
	const { hub, dir: target } = await open("desk", "retention");
	hub.publish(permanent(session));
	await until(() => hub.status().pending === 0);
	const intact = copy();

	await restore(old);
	assert.equal((await raw.post("chronicle", "fork", page(later, "分叉", 2))).status, 200);
	hub.publish(permanent(later));
	await until(async () => {
		await hub.sync();
		return /已暂停收发.*resume <数据目录> retention/.test(hub.status().problem);
	});
	assert.equal(hub.status().pending, 1);
	assert.deepEqual(query(dir, "SELECT key FROM updates WHERE channel='retention'"), []);
	await assert.rejects(resumeHub("retention", target), /历史记录与本机不一致/);

	await restore(intact);
	await hub.sync();
	assert.equal(hub.status().pending, 1, "历史恢复后仍需手动解除");
	await resumeHub("retention", target);
	await hub.sync();
	await until(() => hub.status().pending === 0);
	await ready(hub);
});

test("独立缓存绑定设备、服务和频道，更换配置时提示保留 retention.sqlite", async (t) => {
	const { box, home, tokens, open } = await setup(t, ["desk", "laptop"]);
	const { hub, dir } = await open("desk", "retention", { start: false });
	await hub.close();
	const before = readFileSync(join(dir, "homes.json"), "utf8");
	const change = { url: home.url, device: "laptop", token: tokens.laptop };
	assert.throws(() => configureHub(dir, change), /请先移走并保留配置目录下的 homes\.json、homes\.sqlite 和 retention\.sqlite$/);
	assert.equal(readFileSync(join(dir, "homes.json"), "utf8"), before);
	configureHub(dir, { ...change, device: "desk", token: tokens.desk });

	const only = join(box.dir, "only");
	mkdirSync(only);
	copyFileSync(join(dir, "retention.sqlite"), join(only, "retention.sqlite"));
	assert.throws(() => configureHub(only, change), /retention\.sqlite/);
	assert.equal(existsSync(join(only, "homes.json")), false);

	const swapped = join(box.dir, "swapped");
	mkdirSync(swapped);
	copyFileSync(join(dir, "retention.sqlite"), join(swapped, "homes.sqlite"));
	configureHub(swapped, { ...change, device: "desk", token: tokens.desk });
	assert.throws(() => openHub("chronicle", swapped), /本机缓存属于/);
});

test("启用前后经 HTTP 提交的归档按永久标记导出，禁录后移除，信件不受影响", async (t) => {
	const [backed, kept, active] = [randomUUID(), randomUUID(), randomUUID()];
	const {
		box,
		dir,
		home,
		clients: [desk, laptop],
	} = await setup(t, ["desk", "laptop"], { active: false });
	const ok = async (reply) => assert.equal((await reply).status, 200);
	const mail = (text) => ({ kind: "message", to: "laptop", at: 1, text });
	const files = () => renderBackup(readSnapshot(dir));
	const includes = (text) => [...files().values()].some((content) => content.includes(text));

	await ok(desk.post("chronicle", "a", page(backed, "启用前已备份")));
	assert.deepEqual(Object.keys(readSnapshot(dir)), ["chronicle", "courier"]);
	const readme = join(box.dir, "README.md");
	writeFileSync(readme, files().get("README.md"));
	await home.stop();
	activateRetention({ dir, readme });
	await home.start();

	await ok(desk.post("chronicle", "b", page(kept, "等待永久收录")));
	await ok(desk.post("chronicle", "c", page(active, "仍在活跃")));
	await ok(laptop.post("chronicle", "b", page(kept, "另一台设备的同号会话")));
	await ok(desk.post("courier", "m", mail("启用后的信件")));
	assert.deepEqual(["启用前已备份", "等待永久收录", "仍在活跃", "启用后的信件"].map(includes), [true, false, false, true]);

	// 字段顺序不同的请求与规范写法是同一条记录。
	const { key, data } = permanent(kept);
	const reordered = JSON.stringify({ data: { session: data.session, kind: data.kind }, key });
	const first = await desk.call(homesPaths.retention, { method: "POST", body: reordered });
	assert.equal(first.status, 200);
	assert.deepEqual((await desk.keep(kept)).body, first.body);
	assert.deepEqual(query(dir, "SELECT data FROM updates WHERE channel='retention'"), [{ data: JSON.stringify(data) }]);
	await ok(desk.post("chronicle", "d", page(kept, "永久收录后的新消息", 2)));
	assert.deepEqual(["等待永久收录", "永久收录后的新消息", "仍在活跃", "另一台设备的同号会话"].map(includes), [
		true,
		true,
		false,
		false,
	]);

	for (const session of [kept, backed]) await ok(desk.post("chronicle", `f-${session}`, { kind: "forget", session }));
	assert.deepEqual(["等待永久收录", "永久收录后的新消息", "启用前已备份", "启用后的信件"].map(includes), [
		false,
		false,
		false,
		true,
	]);
	assert.equal(query(dir, "SELECT data FROM updates WHERE channel='retention'")[0].data, JSON.stringify(data));

	// 普通频道仍能拉取全部归档和信件，只认识这些类型的旧客户端不受影响。
	const archive = await laptop.pull("chronicle");
	assert.deepEqual(
		archive.items.map(({ id, data }) => [id, data.kind]),
		[
			["desk/c", "page"],
			["laptop/b", "page"],
			[`desk/f-${kept}`, "forget"],
			[`desk/f-${backed}`, "forget"],
		],
	);
	assert.deepEqual(
		(await laptop.pull("courier")).items.map(({ id }) => id),
		["desk/m"],
	);
});
