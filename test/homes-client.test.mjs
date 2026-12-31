import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { directory } from "../packages/core/config.ts";
import { configureHub, hubInfo, openHub, resumeHub } from "../packages/core/hub.ts";

const tokenOf = (n) => Buffer.alloc(32, n).toString("base64url");
const token = tokenOf(1);
const session = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const page = (text, more = {}) => ({
	kind: "page",
	session,
	conversation: "main",
	messages: [{ entry: 1, at: 1, role: "user", text }],
	...more,
});
const mail = (text) => ({ kind: "message", to: "laptop", at: 1, text });

// t.after 按注册顺序执行。Windows 不能删除打开中的数据库，因此在同一个回调里先关闭再删除。
const opened = new Map();
async function sandbox(t) {
	await mkdir(resolve(".tmp"), { recursive: true });
	const dir = await mkdtemp(resolve(".tmp", "client-"));
	opened.set(dir, []);
	t.after(async () => {
		for (const hub of opened.get(dir)) await hub.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	return dir;
}
async function until(check, message = "等待超时") {
	for (let i = 0; i < 1000; i++) {
		if (await check()) return;
		await delay(10);
	}
	assert.fail(message);
}

const blocked = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
const codes = {
	400: "invalid",
	401: "unauthorized",
	403: "forbidden",
	409: "conflict",
	428: "checkpoint_required",
	429: "busy",
	503: "unavailable",
};
/** 复制服务端的历史，相当于做一次备份。 */
const snapshot = ({ items, anchors }) => ({ items: [...items], anchors: new Map(anchors) });

/**
 * 只实现测试需要的 Homes 协议。history 用于重启或还原备份。
 * hook 可替换某次响应：reply 以 Homes 服务的身份答复，raw 模拟反向代理。
 */
async function fake(t, { device = "desk", port = 0, history = { items: [], anchors: new Map() }, push = true } = {}) {
	const state = { ...history, posts: [], requests: [], frames: [], sockets: new Set(), hook: undefined, limit: 2, device };
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const text = Buffer.concat(chunks).toString();
		const { pathname, searchParams } = new URL(request.url, "http://localhost");
		state.requests.push({ method: request.method, url: request.url, headers: request.headers });
		const raw = (status, text = "", headers = {}) => {
			response.writeHead(status, headers);
			response.end(text);
		};
		// strip 模拟去掉水位标头的反向代理，可以是 request、response 或替换后的回传值。
		const checkpoint = state.strip === "request" ? undefined : request.headers["x-homes-checkpoint"];
		const echo = state.strip === "response" ? undefined : (state.strip ?? checkpoint);
		const reply = (status, value = { error: codes[status] }) =>
			raw(status, JSON.stringify(value), {
				...(echo && echo !== "request" ? { "x-homes-checkpoint": echo } : {}),
				"content-type": "application/json",
				...(status === 200 ? {} : { "x-homes-protocol": "1" }),
			});
		const body = text && JSON.parse(text);
		if (body) state.posts.push(body);
		if (await state.hook?.({ request, response, pathname, body, reply, raw })) return;
		if (request.headers.authorization !== `Bearer ${token}`) return reply(401);
		if (pathname === "/v1/devices")
			return reply(200, [
				{ device: state.device, online: true, lastSeen: 5 },
				{ device: "laptop", online: true, lastSeen: 6 },
			]);
		const last = state.items.at(-1)?.seq ?? 0;
		const after = Number(searchParams.get("after"));
		if (checkpoint === undefined) return reply(428);
		const [seq, anchor = ""] = checkpoint.split(":");
		if (seq === "0" && after) return reply(400);
		if (anchorAt(Number(seq)) !== anchor || after > last) return reply(409, { error: "history_changed" });
		if (body) {
			const id = `${state.device}/${body.key}`;
			let item = state.items.find((known) => known.id === id);
			if (!item) item = state.add(state.device, body.key, body.data);
			return reply(200, { id, seq: item.seq, anchor: anchorAt(item.seq) });
		}
		const rest = state.items.filter((item) => item.seq > after);
		const found = rest.slice(0, state.limit);
		const more = rest.length > found.length;
		const through = more ? found.at(-1).seq : last;
		reply(200, { items: found, through, anchor: anchorAt(through), more });
	});
	const anchorAt = (seq) => (seq ? state.anchors.get(seq) : "");
	state.add = (from, key, data) => {
		// 两个频道共用编号，因此一个频道内会有间隙。
		const item = { id: `${from}/${key}`, key, device: from, seq: (state.items.at(-1)?.seq ?? 0) + 3, data };
		state.items.push(item);
		state.anchors.set(item.seq, randomBytes(16).toString("hex"));
		return item;
	};
	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (request, socket, head) => {
		// 测试会直接断开连接，忽略由此产生的 ECONNRESET。
		socket.on("error", () => {});
		if (!push) return socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
		state.requests.push({ method: "WS", url: request.url, headers: request.headers });
		wss.handleUpgrade(request, socket, head, (ws) => {
			state.sockets.add(ws);
			ws.on("error", () => {});
			ws.on("close", () => state.sockets.delete(ws));
			ws.on("message", (data) => {
				const frame = JSON.parse(data.toString());
				state.frames.push(frame);
				ws.send(JSON.stringify({ channel: frame.channel }));
			});
		});
	});
	state.wake = (channel) => {
		for (const ws of state.sockets) ws.send(JSON.stringify({ channel }));
	};
	state.close = async () => {
		for (const ws of state.sockets) ws.terminate();
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	};
	const listen = () => new Promise((done) => server.listen(port, "127.0.0.1", done));
	await listen();
	// 系统可能分配到 fetch 禁止访问的端口，此时换一个。
	while (blocked.has(server.address().port)) {
		await new Promise((done) => server.close(done));
		await listen();
	}
	state.port = server.address().port;
	state.url = `http://127.0.0.1:${state.port}`;
	t.after(() => server.listening && state.close());
	return state;
}

function open(dir, channel = "chronicle") {
	const hub = openHub(channel, dir);
	opened.get(dir).push(hub);
	const seen = [];
	const rejected = [];
	hub.onRejected = (item, status) => rejected.push([item.key, status]);
	return { hub, seen, rejected, start: () => hub.start((item) => seen.push(item)) };
}
const brief = (seen) => seen.map((item) => [item.id, item.seq]);
/** 取一个随后关闭的端口，模拟服务不在线。 */
async function offline(t) {
	const server = await fake(t);
	await server.close();
	return server;
}

test("只接受 HTTPS 或回环 HTTP，配置无效时抛错而不是返回旧模式", async (t) => {
	const dir = await sandbox(t);
	assert.equal(openHub("courier", dir), undefined);
	const bad = [
		"http://example.com",
		"http://localhost",
		"http://127.0.0.1.example.com",
		"ws://127.0.0.1",
		"file:///tmp",
		"https://user:pass@example.com",
		"https://example.com/base",
		"https://example.com/?a=1",
		"https://example.com/#a",
		"example.com",
		undefined,
	];
	for (const url of bad) assert.throws(() => configureHub(dir, { url, device: "desk", token }), /服务地址/, String(url));
	for (const value of ["", "short", `${token}x`, `${token.slice(0, -1)}B`, undefined])
		assert.throws(() => configureHub(dir, { url: "https://example.com", device: "desk", token: value }), /令牌格式/);
	assert.throws(() => configureHub(dir, { url: "https://example.com", device: "Desk", token }), /设备名/);
	assert.deepEqual(await readdir(dir), []);

	configureHub(dir, { url: "https://example.com/", device: "desk", token });
	assert.deepEqual(hubInfo(dir), { url: "https://example.com", device: "desk" });
	assert.deepEqual(await readdir(dir), ["homes.json"]);
	if (process.platform !== "win32") assert.equal((await stat(join(dir, "homes.json"))).mode & 0o777, 0o600);
	const file = join(dir, "homes.json");
	for (const text of ["", "{", "null", "[]", JSON.stringify({ url: "http://example.com", device: "desk", token })]) {
		await writeFile(file, text);
		assert.throws(() => openHub("courier", dir), /Homes|服务地址/);
	}
	await rm(file);
	await mkdir(file);
	assert.throws(() => openHub("courier", dir), /Homes/);
});

test("缓存绑定设备、服务和插件，同一设备可以更换令牌", async (t) => {
	const dir = await sandbox(t);
	const config = { url: "https://example.com", device: "desk", token };
	configureHub(dir, config);
	const { hub } = open(dir);
	assert.deepEqual(hub.devices(), [{ device: "desk", online: false, lastSeen: 0 }]);
	await hub.close();
	assert.throws(() => openHub("courier", dir), /另一台设备/);
	configureHub(dir, { ...config, token: tokenOf(2) });
	assert.match(await readFile(join(dir, "homes.json"), "utf8"), new RegExp(tokenOf(2)));
	for (const change of [{ device: "laptop" }, { url: "https://example.org" }]) {
		assert.throws(() => configureHub(dir, { ...config, ...change }), /另一台设备/);
		// 直接替换配置文件也不能沿用旧库。
		await writeFile(join(dir, "homes.json"), JSON.stringify({ ...config, ...change }));
		assert.throws(() => openHub("chronicle", dir), /另一台设备/);
		await rm(join(dir, "homes.json"));
		assert.throws(() => configureHub(dir, { ...config, ...change }), /另一台设备/);
		configureHub(dir, config);
	}
});

test("两个安装包都可直接配置 Homes，保留旧配置且不输出令牌", async (t) => {
	const home = await sandbox(t);
	const data = join(home, "data");
	const source = join(home, "token");
	await mkdir(data);
	await writeFile(source, `${token}\n`);
	const env = { ...process.env, HOME: home, USERPROFILE: home };
	for (const service of ["chronicle", "courier"]) {
		const run = (cmd, ...args) => {
			const result = spawnSync(process.execPath, [resolve("dist", service, "setup.mjs"), cmd, data, ...args], {
				env,
				encoding: "utf8",
				timeout: 10_000,
			});
			assert.ifError(result.error);
			assert.ok(!(result.stdout + result.stderr).includes(token));
			return result;
		};
		const dir = directory(service, data, home);
		assert.match(run("info").stderr, /请先初始化/);
		assert.match(run("homes", "http://example.com", "desk", source).stderr, /HTTPS/);
		assert.equal(run("homes", "https://example.com", "desk", join(home, "missing")).status, 1);
		assert.equal(openHub(service, dir), undefined);
		if (service === "courier") assert.equal(run("init", "old", `file:${home}`).status, 0);
		const old = service === "courier" && (await readFile(join(dir, "device.json"), "utf8"));
		assert.equal(run("homes", "https://example.com", "desk", source).status, 0);
		const info = run("info");
		assert.equal(info.status, 0);
		assert.match(info.stdout, /https:\/\/example\.com[\s\S]*desk/);
		assert.equal(/仍保留/.test(info.stdout), service === "courier");
		if (old) assert.equal(await readFile(join(dir, "device.json"), "utf8"), old);
		assert.equal(run("homes", "https://example.com", "laptop", source).status, 1);
		assert.equal(hubInfo(dir).device, "desk");
	}
});

test("离线入队立即可见，重启后补发，确认后以同一 id 再次送达", async (t) => {
	const dir = await sandbox(t);
	const down = await offline(t);
	configureHub(dir, { url: down.url, device: "desk", token });
	const first = open(dir);
	assert.throws(() => first.hub.publish({ key: "a", data: page("一") }), /未启动/);
	await first.start();
	first.hub.db.exec("CREATE TABLE marks(name TEXT PRIMARY KEY)");
	const mark = () => first.hub.db.prepare("INSERT INTO marks VALUES('a')").run();
	const saved = first.hub.publish({ key: "a", data: page("一") }, mark);
	assert.deepEqual([saved.id, saved.device, saved.seq], ["desk/a", "desk", 0]);
	assert.deepEqual(brief(first.seen), [["desk/a", 0]]);
	// 同键同内容返回原记录，不再执行 commit。
	assert.deepEqual(first.hub.publish({ key: "a", data: page("一") }, mark), saved);
	assert.throws(() => first.hub.publish({ key: "a", data: page("二") }), /幂等键/);
	assert.equal(first.seen.length, 1);
	await until(() => first.hub.status().status === "error");
	assert.match(first.hub.status().problem, /无法连接/);
	assert.equal(first.hub.status().pending, 1);
	await first.hub.close();
	await first.hub.close();
	await first.hub.sync();

	const up = await fake(t, { port: down.port });
	const second = open(dir);
	const starting = second.start();
	assert.deepEqual(brief(second.seen), [["desk/a", 0]], "联网前已回放");
	await starting;
	await until(() => second.hub.status().status === "ready");
	assert.deepEqual(brief(second.seen), [
		["desk/a", 0],
		["desk/a", 3],
	]);
	assert.deepEqual(up.posts, [{ key: "a", data: page("一") }]);
	assert.equal(second.hub.status().pending, 0);
	assert.ok(second.hub.status().lastSync > 0);
	assert.deepEqual(second.hub.devices(), [
		{ device: "desk", online: true, lastSeen: 5 },
		{ device: "laptop", online: true, lastSeen: 6 },
	]);
	await second.hub.close();
	await up.close();

	const third = open(dir);
	assert.deepEqual(
		third.hub.devices().map(({ device, online }) => [device, online]),
		[
			["desk", false],
			["laptop", false],
		],
	);
	await third.start();
	assert.deepEqual(brief(third.seen), [["desk/a", 3]]);
});

test("响应丢失后用原内容重试，服务端只保存一份", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	let lost = false;
	server.hook = ({ response, body }) => {
		if (!body || lost) return false;
		lost = true;
		// 服务端可能整理题名，拉回后仍应认作同一条。
		server.add("desk", body.key, { ...body.data, title: "题名" });
		response.destroy();
		return true;
	};
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, seen, rejected, start } = open(dir);
	await start();
	hub.publish({ key: "a", data: page("你好", { title: " 题名\n" }) });
	await until(() => lost && hub.status().status === "ready" && !hub.status().pending);
	assert.equal(server.items.length, 1);
	assert.equal(rejected.length, 0);
	assert.equal(hub.publish({ key: "a", data: page("你好", { title: " 题名\n" }) }).seq, 3);
	assert.deepEqual(brief(seen), [
		["desk/a", 0],
		["desk/a", 3],
	]);
});

test("commit 或 consume 抛错时整体回滚，atomic 可以嵌套", async (t) => {
	const dir = await sandbox(t);
	const down = await offline(t);
	configureHub(dir, { url: down.url, device: "desk", token });
	const { hub } = open(dir, "courier");
	await hub.start((item) => {
		if (item.data.text === "无效") throw new Error("无效");
	});
	hub.db.exec("CREATE TABLE marks(name TEXT)");
	const mark = () => hub.db.prepare("INSERT INTO marks VALUES('a')").run();
	const count = () => hub.db.prepare("SELECT count(*) AS total FROM marks").get().total;
	assert.throws(() => hub.publish({ key: "a", data: mail("无效") }, mark), /无效/);
	assert.throws(
		() =>
			hub.publish({ key: "a", data: mail("有效") }, () => {
				mark();
				throw new Error("commit");
			}),
		/commit/,
	);
	assert.throws(
		() =>
			hub.atomic(() => {
				hub.atomic(mark);
				hub.publish({ key: "a", data: mail("外层回滚") });
				throw new Error("外层");
			}),
		/外层/,
	);
	assert.deepEqual([count(), hub.status().pending], [0, 0]);
	for (const key of ["", "a/b", "中文", "a".repeat(65)]) assert.throws(() => hub.publish({ key, data: mail("你好") }), /幂等键/);
	assert.throws(() => hub.publish({ key: "a", data: mail("长".repeat(200_000)) }), /512 KiB/);
	hub.publish({ key: "a", data: mail("有效") }, mark);
	assert.deepEqual([count(), hub.status().pending], [1, 1]);
});

test("永久拒绝会撤回并显示，不阻塞其他内容，重启后不回放", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	const statuses = { bad: 400, denied: 403, conflict: 409 };
	let strict = true;
	server.hook = ({ body, reply }) => {
		const status = strict && body && statuses[body.key];
		if (status) reply(status);
		return !!status;
	};
	configureHub(dir, { url: server.url, device: "desk", token });
	const first = open(dir, "courier");
	await first.start();
	const take = { kind: "step", action: "take", to: "laptop", at: 2, text: "接手", letter: "laptop/x", parent: "laptop/y" };
	for (const key of Object.keys(statuses)) first.hub.publish({ key, data: take });
	first.hub.publish({ key: "good", data: mail("你好") });
	await until(() => first.rejected.length === 3 && !first.hub.status().pending);
	assert.deepEqual(first.rejected, Object.entries(statuses));
	assert.deepEqual(
		first.seen.filter(({ seq }) => seq > 0).map(({ key }) => key),
		["good"],
	);
	await until(() => first.hub.status().status === "error");
	assert.match(first.hub.status().problem, /3 项内容被 Homes 服务拒绝/);
	await first.hub.close();

	const second = open(dir, "courier");
	await second.start();
	assert.deepEqual(brief(second.seen), [["desk/good", 3]]);
	assert.match(second.hub.status().problem, /3 项/);
	strict = false;
	// 被拒的键可以重新入队，commit 会再次执行。
	let commits = 0;
	for (const key of Object.keys(statuses)) second.hub.publish({ key, data: { ...take, text: "重试" } }, () => commits++);
	await until(() => second.hub.status().status === "ready" && !second.hub.status().pending);
	assert.equal(commits, 3);
	assert.equal(server.items.length, 4);
	assert.equal(second.hub.status().problem, "");
});

test("拒绝提示在自动同步和重启后保留，手动同步时清除", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	server.hook = ({ body, reply }) => {
		if (body?.key !== "bad") return false;
		reply(409);
		return true;
	};
	configureHub(dir, { url: server.url, device: "desk", token });
	const first = open(dir, "courier");
	await first.start();
	first.hub.publish({ key: "bad", data: mail("拒绝") });
	await until(() => first.rejected.length === 1);
	first.hub.publish({ key: "good", data: mail("成功") });
	await until(() => first.hub.status().status === "error" && !first.hub.status().pending);
	assert.match(first.hub.status().problem, /立即同步/);
	await first.hub.close();
	await server.close();

	const second = open(dir, "courier");
	await second.start();
	second.hub.publish({ key: "later", data: mail("离线") });
	await until(() => second.hub.status().status === "error");
	const total = () => second.hub.db.prepare("SELECT count(*) AS total FROM hub_rejected").get().total;
	assert.equal(total(), 1);
	await second.hub.sync();
	assert.deepEqual([total(), second.hub.status().pending], [0, 1]);
	assert.match(second.hub.status().problem, /无法连接/);
	await fake(t, { port: server.port, history: server });
	await until(() => second.hub.status().status === "ready");
	assert.deepEqual([second.hub.status().pending, second.hub.status().problem], [0, ""]);
	assert.equal(second.rejected.length, 0);
});

test("禁录优先发送，清除未发页和明文缓存，历史不能复活", async (t) => {
	const dir = await sandbox(t);
	const down = await offline(t);
	configureHub(dir, { url: down.url, device: "desk", token });
	const { hub, seen, start } = open(dir);
	await start();
	const secret = "PRIVATE-HISTORY-MARKER";
	hub.publish({ key: "p1", data: page(secret) });
	hub.publish({ key: "keep", data: page("保留", { session: other }) });
	hub.publish({ key: "p2", data: page(secret, { conversation: "second" }) });
	hub.publish({ key: "f", data: { kind: "forget", session } });
	assert.equal(hub.status().pending, 2);
	assert.throws(() => hub.publish({ key: "p1", data: page(secret) }), /永久禁录/);
	assert.throws(() => hub.publish({ key: "p3", data: page(secret) }), /永久禁录/);
	assert.equal(hub.publish({ key: "f2", data: { kind: "forget", session } }).key, "f");
	for (const name of (await readdir(dir)).filter((name) => name.startsWith("homes.sqlite")))
		assert.ok(!(await readFile(join(dir, name))).includes(secret), name);

	const server = await fake(t, { port: down.port });
	// 服务端误发禁录会话的旧页时，本机也不恢复。
	server.add("desk", "p1", page(secret));
	await until(() => hub.status().status === "ready" && !hub.status().pending);
	assert.deepEqual(
		server.posts.map(({ key }) => key),
		["f", "keep"],
	);
	const order = server.requests.map(({ method, url }) => `${method} ${url}`);
	assert.ok(order.indexOf("POST /v1/chronicle") < order.indexOf("GET /v1/chronicle?after=0"));
	assert.ok(!seen.some(({ key, seq }) => key === "p1" && seq > 0));

	// 其他设备的禁录同样清除本机缓存。
	server.add("laptop", "x", page(secret));
	server.wake("chronicle");
	await until(() => seen.some(({ id }) => id === "laptop/x"));
	server.add("laptop", "y", { kind: "forget", session });
	server.wake("chronicle");
	await until(() => seen.some(({ id }) => id === "laptop/y"));
	await hub.close();
	const again = open(dir);
	await again.start();
	assert.deepEqual(again.seen.map(({ id }) => id).sort(), ["desk/f", "desk/keep", "laptop/y"]);
});

test("发送期间禁录时，迟到的确认不恢复该页", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	const gate = Promise.withResolvers();
	let waiting = false;
	server.hook = async ({ body }) => {
		if (body?.key === "p") {
			waiting = true;
			await gate.promise;
		}
		return false;
	};
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, seen, start } = open(dir);
	await start();
	hub.publish({ key: "p", data: page("一") });
	hub.publish({ key: "q", data: page("二", { session: other }) });
	await until(() => waiting);
	hub.publish({ key: "f", data: { kind: "forget", session } });
	gate.resolve();
	await until(() => hub.status().status === "ready" && !hub.status().pending);
	assert.deepEqual(
		server.posts.map(({ key }) => key),
		["p", "f", "q"],
	);
	assert.ok(!seen.some(({ key, seq }) => key === "p" && seq > 0));
});

test("服务端已禁录的页只撤回不报错，禁录被拒时保留并重试", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	let refuse = true;
	server.hook = ({ body, reply }) => {
		if (body?.key === "p") reply(409, { error: "forgotten" });
		else if (body?.key === "f" && refuse) reply(400);
		else return false;
		return true;
	};
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, seen, rejected, start } = open(dir);
	await start();
	hub.publish({ key: "p", data: page("一") });
	await until(() => rejected.length === 1 && hub.status().status === "ready");
	assert.deepEqual(rejected, [["p", 409]]);
	assert.deepEqual(hub.db.prepare("SELECT * FROM hub_rejected").all(), []);

	hub.publish({ key: "f", data: { kind: "forget", session: other } });
	hub.publish({ key: "q", data: page("二") });
	await until(() => seen.some(({ key, seq }) => key === "q" && seq > 0) && hub.status().status === "error");
	assert.match(hub.status().problem, /1 项禁录/);
	assert.equal(hub.status().pending, 1);
	assert.equal(rejected.length, 1);
	assert.throws(() => hub.publish({ key: "r", data: page("三", { session: other }) }), /永久禁录/);
	refuse = false;
	await hub.sync();
	assert.deepEqual([hub.status().status, hub.status().pending], ["ready", 0]);
});

test("分页续读、保存游标，跳过无法处理的记录，收齐后才生成回执", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	for (let i = 0; i < 5; i++) server.add("laptop", `m${i}`, { ...mail(`第 ${i} 封`), to: "desk" });
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub } = open(dir, "courier");
	const seen = [];
	let receipts = 0;
	hub.afterPull = () => {
		if (receipts) return;
		receipts = seen.length;
		hub.publish({
			key: "r0",
			data: { kind: "step", action: "received", to: "laptop", at: 2, text: "", letter: "laptop/m0", parent: "laptop/m0" },
		});
	};
	await hub.start((item) => {
		if (item.key === "m2") throw new Error("无法处理");
		seen.push(item);
	});
	await until(() => server.items.length === 6 && !hub.status().pending && hub.status().status === "error");
	assert.equal(receipts, 4);
	assert.match(hub.status().problem, /1 项内容格式不正确/);
	const after = () => server.requests.filter(({ method, url }) => method === "GET" && url.includes("after")).map(({ url }) => url);
	assert.deepEqual(after().slice(0, 3), ["/v1/courier?after=0", "/v1/courier?after=6", "/v1/courier?after=12"]);
	await hub.sync();
	await hub.close();

	const from = after().length;
	const again = open(dir, "courier");
	await again.start();
	assert.deepEqual(
		again.seen.map(({ key }) => key),
		["m0", "m1", "m2", "m3", "m4", "r0"],
	);
	await again.hub.sync();
	assert.equal(after()[from], "/v1/courier?after=18");
	assert.equal(again.seen.length, 6);
});

test("推送触发拉取，断线后重新连接，凭据不进入 URL", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, seen, start } = open(dir, "courier");
	await start();
	await until(() => server.frames.length === 1);
	assert.deepEqual(server.frames, [{ channel: "courier", token }]);
	await until(() => hub.status().status === "ready");
	server.add("laptop", "a", { ...mail("一"), to: "desk" });
	server.wake("chronicle");
	await delay(100);
	assert.equal(seen.length, 0, "其他频道的推送不触发拉取");
	server.wake("courier");
	await until(() => seen.length === 1);

	await server.close();
	await until(() => hub.status().status === "error" && !hub.devices().some(({ online }) => online));
	const next = await fake(t, { port: server.port, history: server });
	next.add("laptop", "b", { ...mail("二"), to: "desk" });
	await until(() => seen.length === 2 && next.frames.length === 1);
	await until(() => hub.status().status === "ready");
	assert.equal(hub.status().problem, "");
	for (const { url, headers } of [...server.requests, ...next.requests]) {
		assert.ok(!url.includes(token));
		assert.equal(headers.origin, undefined);
	}
	await hub.close();
	await until(() => next.sockets.size === 0);
});

test("WSS 不可用时每 30 秒拉取一次", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t, { push: false });
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, seen, start } = open(dir, "courier");
	const real = globalThis.setTimeout;
	const timers = [];
	globalThis.setTimeout = (fn, ms, ...args) => {
		if (ms === 30_000) timers.push(fn);
		return real(fn, ms, ...args);
	};
	t.after(() => {
		globalThis.setTimeout = real;
	});
	await start();
	await until(() => hub.status().status === "ready" && timers.length);
	server.add("laptop", "a", { ...mail("一"), to: "desk" });
	for (const fire of timers) fire();
	await until(() => seen.length === 1);
	assert.equal(hub.status().problem, "");
});

test("令牌错配、失效、重定向和旧数据都会停止收发，错误中不含令牌", async (t) => {
	const target = await fake(t);
	const always = (...reply) => ({ hook: (call) => call.reply(...reply) ?? true });
	const proxy = (...reply) => ({ hook: (call) => call.raw(...reply) ?? true });
	const cases = [
		[{ device: "laptop" }, /另一台设备/],
		[always(401), /无效或已撤销/],
		[proxy(401, "<html>"), /反向代理/],
		[proxy(307, "", { location: `${target.url}/v1/devices` }), /重定向/],
		[always(503, { error: token }), /503/],
		[always(429), /过于频繁/],
		[always(200, "x"), /格式不正确/],
	];
	for (const [change, problem] of cases) {
		const dir = await sandbox(t);
		const server = await fake(t);
		Object.assign(server, change);
		configureHub(dir, { url: server.url, device: "desk", token });
		const { hub, rejected, start } = open(dir, "courier");
		await start();
		hub.publish({ key: "a", data: mail("你好") });
		await until(() => hub.status().status === "error");
		assert.match(hub.status().problem, problem);
		assert.ok(!JSON.stringify(hub.status()).includes(token));
		assert.deepEqual([hub.status().pending, server.posts.length, rejected.length], [1, 0, 0]);
		assert.equal(server.frames.length, 0);
		await hub.close();
	}
	assert.equal(target.requests.length, 0);
});

test("复制到其他目录的缓存不能用于另一台设备", async (t) => {
	const from = await sandbox(t);
	const to = await sandbox(t);
	const down = await offline(t);
	configureHub(from, { url: down.url, device: "desk", token });
	const { hub, start } = open(from);
	await start();
	hub.publish({ key: "a", data: page("一") });
	await hub.close();
	configureHub(to, { url: down.url, device: "laptop", token: tokenOf(2) });
	await copyFile(join(from, "homes.sqlite"), join(to, "homes.sqlite"));
	assert.throws(() => openHub("chronicle", to), /另一台设备/);
});

const requestsOf = (server) => server.requests.filter(({ url }) => url !== "/v1/watch").length;

test("服务端还原旧备份后，即使编号追平也持久暂停，核对一致后自动补发", async (t) => {
	for (const channel of ["chronicle", "courier"]) {
		const dir = await sandbox(t);
		const server = await fake(t);
		const make = (text) => (channel === "chronicle" ? page(text) : mail(text));
		configureHub(dir, { url: server.url, device: "desk", token });
		const first = open(dir, channel);
		await first.start();
		first.hub.publish({ key: "old", data: make("备份之前") });
		await until(() => first.hub.status().status === "ready" && !first.hub.status().pending);
		const backup = snapshot(server);
		first.hub.publish({ key: "lost", data: make("备份之后") });
		await until(() => first.hub.status().status === "ready" && !first.hub.status().pending);
		const intact = snapshot(server);
		await first.hub.close();
		await server.close();

		// 其他设备继续写入，旧备份的编号追平并超过本机。
		const forked = await fake(t, { port: server.port, history: backup });
		for (let i = 0; i < 4; i++)
			forked.add("laptop", `m${i}`, channel === "chronicle" ? page(`${i}`) : { ...mail(`${i}`), to: "desk" });
		const second = open(dir, channel);
		await second.start();
		// 禁录在拉取前发送，因此同时验证 POST。
		const waiting = channel === "chronicle" ? { kind: "forget", session: other } : mail("待发");
		second.hub.publish({ key: "wait", data: waiting });
		await until(() => second.hub.status().status === "error");
		assert.match(second.hub.status().problem, /已暂停收发/);
		assert.deepEqual([second.hub.status().pending, second.rejected.length, second.seen.length], [1, 0, 3]);
		assert.ok(!forked.items.some(({ key }) => key === "wait"));
		await until(() => forked.sockets.size === 0);

		// 手动同步、重启和重新配置令牌都不解除，也不再联网。
		const before = requestsOf(forked);
		await second.hub.sync();
		await second.hub.close();
		configureHub(dir, { url: server.url, device: "desk", token });
		const third = open(dir, channel);
		await third.start();
		await third.hub.sync();
		assert.match(third.hub.status().problem, /已暂停收发/);
		assert.equal(requestsOf(forked), before);

		await assert.rejects(resumeHub(channel, dir), /历史记录与本机不一致/);
		await third.hub.sync();
		assert.match(third.hub.status().problem, /已暂停收发/);
		await forked.close();
		await assert.rejects(resumeHub(channel, dir), /无法连接/);

		const fixed = await fake(t, { port: server.port, history: intact });
		await resumeHub(channel, dir);
		assert.ok(!fixed.items.some(({ key }) => key === "wait"), "核对时不发送");
		await third.hub.sync();
		assert.deepEqual([third.hub.status().status, third.hub.status().problem, third.hub.status().pending], ["ready", "", 0]);
		assert.equal(fixed.items.filter(({ key }) => key === "wait").length, 1);
	}
});

test("水位取回执和游标中的最大编号，旧回执不能降低水位", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, start } = open(dir, "courier");
	let block = false;
	server.hook = ({ request, body, raw }) => {
		if (!block || body || !request.url.includes("after")) return false;
		raw(502);
		return true;
	};
	const state = () => ({ ...hub.db.prepare("SELECT through,mark,anchor FROM hub_state").get() });
	await start();
	await until(() => hub.status().status === "ready");
	assert.deepEqual(state(), { through: 0, mark: 0, anchor: "" });
	assert.equal(server.requests.find(({ url }) => url === "/v1/courier?after=0").headers["x-homes-checkpoint"], "0");
	// 服务端已有旧提交和更新的事件，重试旧提交得到较小的编号。
	server.add("desk", "retry", mail("重试"));
	const top = server.add("desk", "top", mail("最新"));
	hub.publish({ key: "top", data: mail("最新") });
	hub.publish({ key: "retry", data: mail("重试") });
	const from = server.requests.length;
	await until(() => !hub.status().pending && hub.status().status === "ready");
	assert.deepEqual(state(), { through: top.seq, mark: top.seq, anchor: server.anchors.get(top.seq) });
	await hub.sync();
	const sent = server.requests.slice(from).filter(({ url }) => url.startsWith("/v1/courier"));
	assert.equal(sent.at(-1).headers["x-homes-checkpoint"], `${top.seq}:${server.anchors.get(top.seq)}`);
	for (const { url, headers } of server.requests)
		if (!url.startsWith("/v1/courier")) assert.equal(headers["x-homes-checkpoint"], undefined);
	await hub.close();

	// 编年史先发送禁录再拉取。拉取失败时，水位来自回执并高于游标。
	const second = await sandbox(t);
	const receipts = await fake(t, { history: snapshot(server) });
	receipts.add("desk", "f1", { kind: "forget", session });
	const newest = receipts.add("desk", "f2", { kind: "forget", session: other });
	block = true;
	receipts.hook = server.hook;
	configureHub(second, { url: receipts.url, device: "desk", token });
	const next = open(second);
	await next.start();
	next.hub.publish({ key: "f2", data: { kind: "forget", session: other } });
	next.hub.publish({ key: "f1", data: { kind: "forget", session } });
	await until(() => !next.hub.status().pending && next.hub.status().status === "error");
	assert.deepEqual(
		{ ...next.hub.db.prepare("SELECT through,mark,anchor FROM hub_state").get() },
		{ through: 0, mark: newest.seq, anchor: receipts.anchors.get(newest.seq) },
	);
	await next.hub.close();
	const reopened = open(second);
	await reopened.start();
	await reopened.hub.sync();
	assert.equal(
		receipts.requests.findLast(({ url }) => url.includes("after=0")).headers["x-homes-checkpoint"],
		`${newest.seq}:${receipts.anchors.get(newest.seq)}`,
	);
});

test("反向代理去掉水位标头时，不采信结果，也不解除暂停", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	configureHub(dir, { url: server.url, device: "desk", token });
	const first = open(dir);
	await first.start();
	await until(() => first.hub.status().status === "ready");
	const backup = snapshot(server);
	first.hub.publish({ key: "a", data: page("一") });
	await until(() => first.hub.status().status === "ready" && !first.hub.status().pending);
	const intact = snapshot(server);
	const saved = () => ({ ...first.hub.db.prepare("SELECT through,mark,anchor FROM hub_state").get() });
	const before = saved();
	await server.close();

	const forked = await fake(t, { port: server.port, history: backup });
	for (let i = 0; i < 4; i++) forked.add("laptop", `m${i}`, page(`${i}`));
	first.hub.publish({ key: "q", data: page("待发", { session: other }) });
	const total = forked.items.length;
	for (const strip of ["request", "response", "0", `9:${"0".repeat(32)}`]) {
		forked.strip = strip;
		// 服务刚重启，旧连接上的首次请求可能失败。
		await until(async () => {
			await first.hub.sync();
			return /没有确认同步水位/.test(first.hub.status().problem);
		}, strip);
		assert.deepEqual([saved(), first.hub.status().pending], [before, 1]);
		assert.equal(first.hub.db.prepare("SELECT paused FROM hub_state").get().paused, 0);
		assert.ok(!first.seen.some(({ device }) => device === "laptop"));
		assert.equal(forked.items.length, total, "没有写入分叉的库");
	}
	forked.strip = "response";
	first.hub.db.exec("UPDATE hub_state SET paused=1");
	await assert.rejects(resumeHub("chronicle", dir), /没有确认同步水位/);
	assert.equal(first.hub.db.prepare("SELECT paused FROM hub_state").get().paused, 1);
	forked.strip = undefined;
	await assert.rejects(resumeHub("chronicle", dir), /历史记录与本机不一致/);
	await forked.close();

	const fixed = await fake(t, { port: server.port, history: intact });
	// 同一进程中的旧连接已断开，首次请求可能失败。
	await until(() =>
		resumeHub("chronicle", dir).then(
			() => true,
			() => false,
		),
	);
	await first.hub.sync();
	assert.deepEqual([first.hub.status().status, first.hub.status().pending], ["ready", 0]);
	assert.ok(fixed.items.some(({ key }) => key === "q"));
});

test("反向代理的错误页不会丢弃内容，恢复后自动补发", async (t) => {
	const secret = "PRIVATE-BODY-MARKER";
	const json = { "content-type": "application/json" };
	const protocol = { "x-homes-protocol": "1" };
	const html = `<html>${secret} ${token}</html>`;
	const cases = [
		...[400, 403, 409, 413].map((status) => [status, html, { "content-type": "text/html" }]),
		[409, JSON.stringify({ error: "conflict", message: secret }), json],
		[409, JSON.stringify({ error: "forgotten" }), json],
		[409, JSON.stringify({ error: "history_changed" }), json],
		[400, JSON.stringify({ error: "conflict" }), { ...json, ...protocol }],
		[403, JSON.stringify({ error: secret }), { ...json, ...protocol }],
		[409, "null", { ...json, ...protocol }],
		[409, html, protocol],
		[413, JSON.stringify({ error: "invalid" }), { ...json, ...protocol }],
		// 服务端的真实答复，但没有回传水位。
		...["invalid 400", "forbidden 403", "conflict 409", "forgotten 409", "history_changed 409", "checkpoint_required 428"].map(
			(text) => {
				const [error, status] = text.split(" ");
				return [Number(status), JSON.stringify({ error }), { ...json, ...protocol }];
			},
		),
	];
	const logged = [];
	for (const name of ["log", "warn", "error"]) t.mock.method(console, name, (...args) => logged.push(args));
	for (const answer of cases) {
		const dir = await sandbox(t);
		const server = await fake(t);
		let broken = true;
		server.hook = ({ body, raw }) => {
			if (!broken || !body) return false;
			raw(...answer);
			return true;
		};
		configureHub(dir, { url: server.url, device: "desk", token });
		const { hub, rejected, start } = open(dir);
		await start();
		hub.publish({ key: "a", data: page(secret) });
		await until(() => hub.status().status === "error", String(answer));
		assert.deepEqual([hub.status().pending, rejected.length], [1, 0], String(answer));
		assert.match(hub.status().problem, /仍保留/);
		assert.ok(!hub.status().problem.includes(secret) && !hub.status().problem.includes(token));
		assert.equal(hub.db.prepare("SELECT paused FROM hub_state").get().paused, 0);
		assert.equal(hub.db.prepare("SELECT count(*) AS total FROM hub_rejected").get().total, 0);
		broken = false;
		await until(() => hub.status().status === "ready" && !hub.status().pending);
		assert.deepEqual(
			server.items.map(({ key }) => key),
			["a"],
		);
		await hub.close();
	}
	assert.deepEqual(logged, []);
});

test("同一编号的标识不同时暂停，标识格式错误只重试", async (t) => {
	for (const [anchor, paused] of [
		["f".repeat(32), 1],
		["", 0],
		["F".repeat(32), 0],
		[undefined, 0],
	]) {
		const dir = await sandbox(t);
		const server = await fake(t);
		const item = server.add("laptop", "a", { ...mail("一"), to: "desk" });
		configureHub(dir, { url: server.url, device: "desk", token });
		const { hub, seen, start } = open(dir, "courier");
		await start();
		await until(() => hub.status().status === "ready");
		server.hook = ({ request, reply }) => {
			if (!request.url.includes("after")) return false;
			reply(200, { items: [], through: item.seq, anchor, more: false });
			return true;
		};
		await hub.sync();
		assert.equal(hub.status().status, "error");
		assert.equal(hub.db.prepare("SELECT paused FROM hub_state").get().paused, paused);
		assert.equal(hub.db.prepare("SELECT mark FROM hub_state").get().mark, item.seq);
		assert.equal(seen.length, 1);
	}
});

test("没有有效水位的缓存拒绝打开，不改动内容", async (t) => {
	const dir = await sandbox(t);
	const server = await fake(t);
	server.add("laptop", "a", page("一"));
	configureHub(dir, { url: server.url, device: "desk", token });
	const { hub, start } = open(dir);
	await start();
	await until(() => hub.status().status === "ready");
	await hub.close();
	const edit = (sql) => {
		const db = new DatabaseSync(join(dir, "homes.sqlite"));
		db.exec(sql);
		db.close();
	};
	for (const sql of [
		"UPDATE hub_state SET anchor=''",
		"UPDATE hub_state SET mark=0,anchor=''",
		"ALTER TABLE hub_state DROP COLUMN anchor",
	]) {
		edit(sql);
		assert.throws(() => openHub("chronicle", dir), /没有有效的同步水位/, sql);
	}
	const db = new DatabaseSync(join(dir, "homes.sqlite"), { readOnly: true });
	assert.equal(db.prepare("SELECT count(*) AS total FROM hub_updates").get().total, 1);
	db.close();
});

test("resume 命令只在服务端历史一致时解除暂停", async (t) => {
	const home = await sandbox(t);
	const data = join(home, "data");
	await mkdir(data);
	const dir = directory("courier", data, home);
	const server = await fake(t);
	const run = () =>
		new Promise((done) => {
			const env = { ...process.env, HOME: home, USERPROFILE: home };
			execFile(
				process.execPath,
				[resolve("dist", "courier", "setup.mjs"), "resume", data],
				{ env, timeout: 10_000 },
				(error, stdout, stderr) => {
					assert.ok(!(stdout + stderr).includes(token));
					done({ status: error ? error.code : 0, stdout, stderr });
				},
			);
		});
	assert.match((await run()).stderr, /请先配置 Homes/);
	configureHub(dir, { url: server.url, device: "desk", token });
	const hub = openHub("courier", dir);
	opened.get(home).push(hub);
	await hub.start(() => {});
	hub.publish({ key: "a", data: mail("一") });
	await until(() => hub.status().status === "ready" && !hub.status().pending);
	let changed = true;
	server.hook = ({ request, reply }) => {
		if (!changed || !request.url.startsWith("/v1/courier")) return false;
		reply(409, { error: "history_changed" });
		return true;
	};
	hub.publish({ key: "b", data: mail("二") });
	await until(() => /已暂停收发/.test(hub.status().problem));
	const refused = await run();
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /历史记录与本机不一致/);
	changed = false;
	const accepted = await run();
	assert.equal(accepted.status, 0, accepted.stderr);
	assert.match(accepted.stdout, /与本机一致/);
	// 运行中的插件自行发现暂停已解除。
	await until(() => hub.status().status === "ready" && !hub.status().pending);
	assert.equal(server.items.length, 2);
});
