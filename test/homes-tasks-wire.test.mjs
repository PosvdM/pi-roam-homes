import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub, resumeHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";
import { taskClockSkewMs } from "../services/homes/task-protocol.mjs";
import { validateTaskUpdate } from "../services/homes/task-store.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

/** 在隔离临时目录下创建沙箱，先按后进先出关闭所有资源再删除目录（适配 Windows 文件锁）。 */
function sandbox(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const dir = mkdtempSync(join(root, ".tmp", "homes-tasks-"));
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

/** 轻量 HTTP 协议客户端，按真实 token 和水位标头访问 Homes 服务。 */
function client(home, device, token, checkpoint = { seq: 0, anchor: "" }) {
	const anchors = new Map();
	const headerOf = ({ seq, anchor }) => (seq ? `${seq}:${anchor}` : "0");
	const call = async (path, options = {}) => {
		const sent = options.headers?.["x-homes-checkpoint"] ?? (checkpoint ? headerOf(checkpoint) : undefined);
		const response = await fetch(home.url + path, {
			redirect: "error",
			...options,
			headers: {
				authorization: `Bearer ${token}`,
				...options.headers,
				...(sent === undefined ? {} : { "x-homes-checkpoint": sent }),
			},
		});
		const body = await response.json();
		return { status: response.status, headers: response.headers, body };
	};
	const post = (channel, key, data, extra = {}) =>
		call(homesPaths[channel], { method: "POST", body: JSON.stringify({ key, data, ...extra }) });
	return {
		device,
		token,
		call,
		post,
		knowing: (next) => client(home, device, token, next),
		async pull(channel, after = 0) {
			const headers = after ? { "x-homes-checkpoint": headerOf({ seq: after, anchor: anchors.get(after) }) } : {};
			const { status, body } = await call(`${homesPaths[channel]}?after=${after}`, { headers });
			assert.equal(status, 200, JSON.stringify(body));
			anchors.set(body.through, body.anchor);
			return body;
		},
		async policy(key, to, send, receive, at = Date.now()) {
			const res = await post("tasks", key, { kind: "policy", to, at, send, receive });
			assert.equal(res.status, 200, JSON.stringify(res.body));
			return res.body;
		},
		dispatch(key, to, consent, grant, extra = {}) {
			const at = extra.at ?? Date.now();
			const expires = extra.expires ?? at + hourMs;
			return post("tasks", key, {
				kind: "dispatch",
				to,
				at,
				consent,
				grant,
				title: "演示任务",
				text: "请执行虚构检查",
				expires,
				...extra,
			});
		},
		followup(key, to, task, after, extra = {}) {
			const at = extra.at ?? Date.now();
			const expires = extra.expires ?? at + hourMs;
			return post("tasks", key, {
				kind: "followup",
				to,
				at,
				task,
				after,
				text: "继续补充细节",
				expires,
				...extra,
			});
		},
		stop(key, to, task, at = Date.now()) {
			return post("tasks", key, { kind: "stop", to, at, task });
		},
		report(kind, key, to, task, request, extra = {}) {
			const at = extra.at ?? Date.now();
			return post("tasks", key, {
				kind,
				to,
				at,
				task,
				request,
				text: kind === "running" ? "" : `回报:${kind}`,
				...extra,
			});
		},
	};
}

async function setupHomes(t, ...names) {
	let running;
	let port = 0;
	const box = sandbox(t);
	box.own(() => running?.close());
	const base = box.dir;
	const dir = join(base, "server");
	const home = { url: "" };
	home.start = async () => {
		running = await startHomes({ dir, port });
		home.url = running.url;
		port = Number(new URL(running.url).port);
	};
	home.stop = async () => {
		await running?.close();
		running = undefined;
	};
	const tokens = Object.fromEntries(names.map((name) => [name, registerDevice(dir, name)]));
	await home.start();
	return {
		box,
		base,
		dir,
		home,
		tokens,
		clients: names.map((name) => client(home, name, tokens[name])),
	};
}

function backUp(dir) {
	const target = join(dir, "..", `backup-${randomUUID()}.sqlite`);
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"), { readOnly: true });
	try {
		db.prepare("VACUUM INTO ?").run(target);
	} finally {
		db.close();
	}
	return target;
}

async function restore(home, dir, backup) {
	await home.stop();
	for (const name of readdirSync(dir)) rmSync(join(dir, name));
	copyFileSync(backup, join(dir, "homes-server.sqlite"));
	await home.start();
	// 等待同端口重启后旧 keep-alive 连接完成关闭通知。
	await delay(50);
}

/** 模拟可控 Homes 服务：支持切换能力头、分页上限与临时故障，用于测试旧服务兼容与 Hub.live()。 */
async function fakeControlledHomes(t, { device = "desk", token, tasksHeader, tasksSupported = false, pageLimit = 200 }) {
	const state = {
		tasksHeader,
		tasksSupported,
		pageLimit,
		failing: false,
		requests: [],
		items: { courier: [], tasks: [] },
		anchors: new Map(),
	};
	let seq = 0;
	state.seed = (channel, from, key, data) => {
		seq++;
		const anchor = randomBytes(16).toString("hex");
		state.anchors.set(seq, anchor);
		const item = { id: `${from}/${key}`, key, device: from, seq, data };
		state.items[channel].push(item);
		return item;
	};
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks).toString();
		const { pathname, searchParams } = new URL(request.url, "http://localhost");
		state.requests.push({ method: request.method, pathname });
		const reply = (status, value, extraHeaders = {}) => {
			response.writeHead(status, {
				"content-type": "application/json; charset=utf-8",
				"x-homes-protocol": "1",
				...extraHeaders,
			});
			response.end(JSON.stringify(value));
		};
		if (state.failing) {
			return reply(503, { error: "unavailable" });
		}
		if (request.headers.authorization !== `Bearer ${token}`) return reply(401, { error: "unauthorized" });
		if (pathname === homesPaths.devices) {
			return reply(
				200,
				[
					{ device, online: true, lastSeen: Date.now() },
					{ device: "laptop", online: true, lastSeen: Date.now() },
				],
				state.tasksHeader === undefined ? {} : { "x-homes-tasks": state.tasksHeader },
			);
		}
		if (pathname === homesPaths.tasks && !state.tasksSupported) {
			return reply(404, { error: "missing", message: "接口不存在" });
		}
		const channel = pathname === homesPaths.courier ? "courier" : pathname === homesPaths.tasks ? "tasks" : undefined;
		if (!channel) return reply(404, { error: "missing" });
		const checkpoint = request.headers["x-homes-checkpoint"];
		if (!checkpoint) return reply(428, { error: "checkpoint_required" });
		const echo = { "x-homes-checkpoint": String(checkpoint) };
		if (request.method === "POST") {
			const parsed = JSON.parse(rawBody);
			const id = `${device}/${parsed.key}`;
			let found = state.items[channel].find((item) => item.id === id);
			if (!found) found = state.seed(channel, device, parsed.key, parsed.data);
			return reply(200, { id, seq: found.seq, anchor: state.anchors.get(found.seq) }, echo);
		}
		const after = Number(searchParams.get("after") ?? "0");
		const rest = state.items[channel].filter((item) => item.seq > after);
		const found = rest.slice(0, state.pageLimit);
		const more = rest.length > found.length;
		const through = more ? found.at(-1).seq : seq;
		return reply(200, { items: found, through, anchor: through ? state.anchors.get(through) : "", more }, echo);
	});
	server.on("upgrade", (_request, socket) => {
		socket.on("error", () => {});
		socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const port = server.address().port;
	state.url = `http://127.0.0.1:${port}`;
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	});
	return state;
}

test("能力协商 X-Homes-Tasks 仅在 /v1/devices 成功时生效，且与旧服务平滑兼容", async (t) => {
	const {
		home,
		clients: [desk],
	} = await setupHomes(t, "desk", "laptop");

	// 新服务端：成功返回 X-Homes-Tasks: 1，错误响应不携带该头。
	const ok = await desk.call(homesPaths.devices);
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get("x-homes-tasks"), "1");

	const unauth = await fetch(home.url + homesPaths.devices, { headers: { authorization: "Bearer invalid" } });
	assert.equal(unauth.status, 401);
	assert.equal(unauth.headers.get("x-homes-tasks"), null);

	const badQuery = await desk.call(`${homesPaths.devices}?extra=1`);
	assert.equal(badQuery.status, 400);
	assert.equal(badQuery.headers.get("x-homes-tasks"), null);

	const badMethod = await desk.call(homesPaths.devices, { method: "POST", body: "{}" });
	assert.equal(badMethod.status, 405);
	assert.equal(badMethod.headers.get("x-homes-tasks"), null);

	const badOrigin = await desk.call(homesPaths.devices, { headers: { origin: "https://example.com" } });
	assert.equal(badOrigin.status, 403);
	assert.equal(badOrigin.headers.get("x-homes-tasks"), null);

	// 兼容旧服务端：courier 正常收发，supportsTasks() 为 false，不创建 tasks.sqlite。
	const legacyToken = Buffer.alloc(32, 9).toString("base64url");
	const legacy = await fakeControlledHomes(t, { device: "desk", token: legacyToken });
	const box = sandbox(t);
	const dir = join(box.dir, "courier-dir");
	configureHub(dir, { url: legacy.url, device: "desk", token: legacyToken });

	const courierHub = openHub("courier", dir);
	box.own(() => courierHub.close());
	assert.equal(courierHub.supportsTasks(), false, "首次同步前不得假定支持任务");
	await courierHub.start(() => {});
	await until(() => courierHub.status().status === "ready");
	assert.equal(courierHub.supportsTasks(), false);
	assert.equal(existsSync(join(dir, "tasks.sqlite")), false, "未打开 tasks 通道时不创建 tasks.sqlite");

	// 非 "1" 值也不得被视为支持。
	for (const header of ["0", "true", "2", ""]) {
		legacy.tasksHeader = header;
		await courierHub.sync();
		assert.equal(courierHub.supportsTasks(), false, `头值 ${JSON.stringify(header)} 不应视为支持`);
	}

	// 打开 tasks 通道连向旧服务时：不发 /v1/tasks 请求，保留待发队列且 live() 为 false。
	const tasksHub = openHub("tasks", dir);
	box.own(() => tasksHub.close());
	await tasksHub.start(() => {});
	tasksHub.publish({ key: "p1", data: { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: false } });
	await until(() => tasksHub.status().status === "error");
	assert.match(tasksHub.status().problem, /不支持跨设备任务/);
	assert.equal(tasksHub.status().pending, 1, "旧服务不得丢弃待发任务事件");
	assert.equal(tasksHub.live(), false);
	assert.equal(
		legacy.requests.some((r) => r.pathname === homesPaths.tasks),
		false,
		"能力未开启时不得请求 /v1/tasks",
	);

	// 服务端升级并宣告 X-Homes-Tasks: 1 后，双方自动识别并补发。
	legacy.tasksHeader = "1";
	legacy.tasksSupported = true;
	await courierHub.sync();
	assert.equal(courierHub.supportsTasks(), true);
	await tasksHub.sync();
	await until(() => tasksHub.status().status === "ready" && tasksHub.status().pending === 0);
	assert.equal(tasksHub.supportsTasks(), true);
	assert.equal(tasksHub.live(), true);
	assert.equal(legacy.items.tasks.length, 1);

	// 服务端降级去掉头后，supportsTasks() 立即回落为 false。
	legacy.tasksHeader = undefined;
	await courierHub.sync();
	assert.equal(courierHub.supportsTasks(), false);
});

test("Hub.live() 准确反映启动回放、补页 more=true、故障离线、暂停、90 秒时效与个别拒收", async (t) => {
	const token = Buffer.alloc(32, 7).toString("base64url");
	const server = await fakeControlledHomes(t, {
		device: "desk",
		token,
		tasksHeader: "1",
		tasksSupported: true,
		pageLimit: 2,
	});
	// 预置 5 条事件（pageLimit=2，需 3 页补齐，前两页 more=true）。
	for (let i = 1; i <= 5; i++) {
		server.seed("tasks", "laptop", `seed-${i}`, {
			kind: "policy",
			to: "desk",
			at: Date.now(),
			send: false,
			receive: i % 2 === 1,
		});
	}

	const box = sandbox(t);
	const dir = join(box.dir, "live-dir");
	configureHub(dir, { url: server.url, device: "desk", token });
	const hub = openHub("tasks", dir);
	box.own(() => hub.close());

	// 未启动前 live() 为 false。
	assert.equal(hub.live(), false);

	// 观察每一条 consume 回调和 afterPull 回调期间的 live() 值。
	const duringConsume = [];
	const duringAfterPull = [];
	hub.afterPull = () => duringAfterPull.push(hub.live());
	await hub.start((u) => duringConsume.push([u.key, hub.live()]));
	await until(() => hub.status().status === "ready" && duringConsume.length === 5);

	// 首次补页期间（含前两页 more=true 与末页投递完成前）live() 始终为 false；全部补齐进入 afterPull 时为 true。
	assert.deepEqual(
		duringConsume.map(([, live]) => live),
		[false, false, false, false, false],
		"首次补页完成前 live() 不得误真",
	);
	assert.deepEqual(duringAfterPull, [true], "完整拉取（more=false）后 afterPull 时 live() 应为 true");
	assert.equal(hub.live(), true);

	// 已在线后再出现突发 3 条事件（more=true 补页），补页期间 live() 必须回落为 false，补完恢复 true。
	for (let i = 6; i <= 8; i++) {
		server.seed("tasks", "laptop", `burst-${i}`, { kind: "policy", to: "desk", at: Date.now(), send: false, receive: true });
	}
	const burstLive = [];
	duringConsume.length = 0;
	duringAfterPull.length = 0;
	await hub.sync();
	for (const [key, live] of duringConsume) burstLive.push([key, live]);
	assert.equal(burstLive[0][1], false, "检测到 more=true 补页时 live() 必须立即为 false");
	assert.equal(burstLive[1][1], false, "补页第一页期间 live() 必须为 false");
	assert.deepEqual(duringAfterPull, [true]);
	assert.equal(hub.live(), true);

	// 距离上次完整拉取超过 90 秒后，live() 变为 false；不超过 90 秒时仍为 true。
	const realNow = Date.now;
	let offset = 0;
	const nowMock = t.mock.method(Date, "now", () => realNow() + offset);
	try {
		offset = 89_000;
		assert.equal(hub.live(), true, "未满 90 秒时仍为 live");
		offset = 91_000;
		assert.equal(hub.live(), false, "超过 90 秒必须转为非 live");
	} finally {
		nowMock.mock.restore();
	}
	assert.equal(hub.live(), true);

	// 临时 503 故障：live() 立即为 false；恢复并完整拉取后重新为 true。
	server.failing = true;
	await hub.sync();
	assert.equal(hub.status().status, "error");
	assert.equal(hub.live(), false, "最近一轮失败时 live() 必须为 false");
	server.failing = false;
	await hub.sync();
	assert.equal(hub.status().status, "ready");
	assert.equal(hub.live(), true);

	// 暂停态（hub_state.paused=1）：live() 立即为 false。
	hub.db.exec("UPDATE hub_state SET paused=1");
	assert.equal(hub.live(), false, "暂停态 live() 必须为 false");
	hub.db.exec("UPDATE hub_state SET paused=0");
	assert.equal(hub.live(), true);

	// 重启新进程回放缓存期间：即使库内有 8 条已确认记录，回放中途 live() 仍必须为 false。
	await hub.close();
	assert.equal(hub.live(), false, "关闭后 live() 必须为 false");

	const hub2 = openHub("tasks", dir);
	box.own(() => hub2.close());
	const replayLive = [];
	await hub2.start((u) => replayLive.push([u.key, hub2.live()]));
	assert.equal(replayLive.length, 8);
	assert.ok(
		replayLive.every(([, live]) => live === false),
		"启动回放本地缓存期间 live() 绝不得误真",
	);
	await until(() => hub2.live() === true);
});

test("任务协议严格校验形状、长度、有效期、禁止多余字段与自发", async (t) => {
	const {
		dir,
		clients: [desk, laptop],
	} = await setupHomes(t, "desk", "laptop");
	const now = Date.now();
	const pA = await desk.policy("pa", "laptop", true, false, now);
	const pB = await laptop.policy("pb", "desk", false, true, now);
	const before = readSnapshot(dir);

	const badCases = [
		["unknown-kind", { kind: "exec", to: "laptop", at: now }],
		["null-data", null],
		["array-data", []],
		["self-policy", { kind: "policy", to: "desk", at: now, send: true, receive: false }],
		["bad-device", { kind: "policy", to: "Desk", at: now, send: true, receive: false }],
		["non-bool-send", { kind: "policy", to: "laptop", at: now, send: 1, receive: false }],
		["extra-policy", { kind: "policy", to: "laptop", at: now, send: true, receive: false, device: "laptop" }],
		[
			"extra-tools",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: pB.id,
				title: "标题",
				text: "内容",
				expires: now + hourMs,
				tools: ["bash"],
			},
		],
		[
			"extra-workdir",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: pB.id,
				title: "标题",
				text: "内容",
				expires: now + hourMs,
				workdir: "/tmp",
			},
		],
		[
			"empty-title",
			{ kind: "dispatch", to: "laptop", at: now, consent: pA.id, grant: pB.id, title: "   ", text: "正文", expires: now + hourMs },
		],
		[
			"long-title",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: pB.id,
				title: "标".repeat(81),
				text: "正文",
				expires: now + hourMs,
			},
		],
		[
			"empty-text",
			{ kind: "dispatch", to: "laptop", at: now, consent: pA.id, grant: pB.id, title: "标题", text: " \n ", expires: now + hourMs },
		],
		[
			"long-text",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: pB.id,
				title: "标题",
				text: "字".repeat(24001),
				expires: now + hourMs,
			},
		],
		[
			"expires-eq-at",
			{ kind: "dispatch", to: "laptop", at: now, consent: pA.id, grant: pB.id, title: "标题", text: "正文", expires: now },
		],
		[
			"expires-gt-24h",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: pB.id,
				title: "标题",
				text: "正文",
				expires: now + dayMs + 1,
			},
		],
		[
			"far-future-at",
			{
				kind: "dispatch",
				to: "laptop",
				at: now + 7 * dayMs,
				consent: pA.id,
				grant: pB.id,
				title: "标题",
				text: "正文",
				expires: now + 7 * dayMs + hourMs,
			},
		],
		[
			"bad-grant-id",
			{
				kind: "dispatch",
				to: "laptop",
				at: now,
				consent: pA.id,
				grant: "badid",
				title: "标题",
				text: "正文",
				expires: now + hourMs,
			},
		],
		["running-non-empty", { kind: "running", to: "desk", at: now, task: "desk/t1", request: "desk/t1", text: "x" }],
		["result-empty", { kind: "result", to: "desk", at: now, task: "desk/t1", request: "desk/t1", text: "" }],
		["result-too-long", { kind: "result", to: "desk", at: now, task: "desk/t1", request: "desk/t1", text: "x".repeat(24001) }],
		["stopped-empty", { kind: "stopped", to: "desk", at: now, task: "desk/t1", request: "desk/t1", text: "  " }],
		["refused-empty", { kind: "refused", to: "desk", at: now, task: "desk/t1", request: "desk/t1", text: "" }],
	];

	for (const [key, payload] of badCases) {
		const res = await desk.post("tasks", key, payload);
		assert.equal(res.status, 400, `${key}: ${JSON.stringify(res.body)}`);
		assert.equal(res.body.error, "invalid");
	}
	assert.deepEqual(readSnapshot(dir), before, "所有被拒请求不得写入数据库");

	// 正好到达 80 字符标题、24000 字符正文与 at + 24h 到期上限应当通过。
	const boundary = await desk.dispatch("max-ok", "laptop", pA.id, pB.id, {
		at: now,
		expires: now + dayMs,
		title: "标".repeat(80),
		text: "字".repeat(24000),
	});
	assert.equal(boundary.status, 200, JSON.stringify(boundary.body));
	const maxReport = await laptop.report("result", "r-max", "desk", boundary.body.id, boundary.body.id, {
		text: "果".repeat(24000),
	});
	assert.equal(maxReport.status, 200, JSON.stringify(maxReport.body));
});

test("策略绑定按 seq 排序，任一变动后旧任务不可继续但允许收尾", async (t) => {
	const {
		clients: [desk, laptop],
	} = await setupHomes(t, "desk", "laptop", "tablet");
	const now = Date.now();

	const pA1 = await desk.policy("a1", "laptop", true, false, now);
	assert.equal((await desk.dispatch("d-no-grant", "laptop", pA1.id, "laptop/none")).status, 403);
	const pB0 = await laptop.policy("b0", "desk", true, false, now);
	assert.equal((await desk.dispatch("d-no-recv", "laptop", pA1.id, pB0.id)).status, 403);

	// 即使旧 policy 的 at 更大，服务端也严格按 seq 取最新策略。
	const pB1 = await laptop.policy("b1", "desk", false, true, now + 60_000);
	const pB2 = await laptop.policy("b2", "desk", false, false, now - 60_000);
	assert.equal((await desk.dispatch("d-stale-grant", "laptop", pA1.id, pB1.id)).status, 403);
	assert.equal((await desk.dispatch("d-disabled-grant", "laptop", pA1.id, pB2.id)).status, 403);

	const pB3 = await laptop.policy("b3", "desk", false, true, now);
	assert.equal((await desk.dispatch("d-swapped", "laptop", pB3.id, pA1.id)).status, 403);
	const d1 = await desk.dispatch("d1", "laptop", pA1.id, pB3.id);
	assert.equal(d1.status, 200);
	assert.equal((await desk.dispatch("d-non-policy", "laptop", d1.body.id, pB3.id)).status, 403);

	// 无关对端（desk -> tablet）策略变更不影响 desk -> laptop 任务。
	await desk.policy("ac1", "tablet", true, true, now);
	assert.equal((await laptop.report("running", "run1", "desk", d1.body.id, d1.body.id)).status, 200);

	// laptop 撤销再重新开启 receive：产生新 grant ID，旧任务不可继续产出内容或追问，也永不复活。
	await laptop.policy("b4", "desk", false, false, now);
	const pB5 = await laptop.policy("b5", "desk", false, true, now);
	assert.notEqual(pB5.id, pB3.id);

	assert.equal((await laptop.report("result", "r-after-revoke", "desk", d1.body.id, d1.body.id)).status, 403);
	assert.equal((await laptop.report("question", "q-after-revoke", "desk", d1.body.id, d1.body.id)).status, 403);
	assert.equal((await laptop.report("failed", "f-after-revoke", "desk", d1.body.id, d1.body.id)).status, 403);

	// 允许收尾 stop 与 stopped（且只能收尾一次）。
	assert.equal((await desk.stop("s1", "laptop", d1.body.id)).status, 200);
	assert.equal((await laptop.report("stopped", "st1", "desk", d1.body.id, d1.body.id)).status, 200);
	assert.equal((await laptop.report("refused", "rf1", "desk", d1.body.id, d1.body.id)).status, 409);

	// 新任务绑定最新 pB5 可正常派发；之后 desk 变更自身 policy，旧任务同样不能再追问，但仍可 stop 关闭。
	const d2 = await desk.dispatch("d2", "laptop", pA1.id, pB5.id);
	assert.equal(d2.status, 200);
	const r2 = await laptop.report("result", "r2", "desk", d2.body.id, d2.body.id);
	assert.equal(r2.status, 200);
	await desk.policy("a2", "laptop", true, true, now);
	assert.equal((await desk.followup("f2", "laptop", d2.body.id, r2.body.id)).status, 403);
	assert.equal((await desk.stop("s2", "laptop", d2.body.id)).status, 200);
});

test("任务状态机：方向角色、单轮去重、最多 4 轮、追问链、停止与已开工过期语义", async (t) => {
	const {
		clients: [desk, laptop, tablet],
	} = await setupHomes(t, "desk", "laptop", "tablet");
	const now = Date.now();
	const pA = await desk.policy("pa", "laptop", true, false, now);
	const pB = await laptop.policy("pb", "desk", false, true, now);

	// 已过期的 dispatch 被拒绝 409。
	assert.equal((await desk.dispatch("expired-d", "laptop", pA.id, pB.id, { at: now - 5000, expires: now - 1000 })).status, 409);

	// 满 4 轮：round 1 (dispatch) -> round 2 (followup 1) -> round 3 (followup 2) -> round 4 (followup 3) -> round 5 拒绝 409。
	const d1 = await desk.dispatch("t1", "laptop", pA.id, pB.id);
	assert.equal(d1.status, 200);
	const taskId = d1.body.id;

	// 角色与方向越权全部拒绝 403；非参与者 tablet 探查同样返回 403。
	assert.equal((await laptop.stop("bad-stop", "desk", taskId)).status, 403);
	assert.equal((await laptop.followup("bad-fu", "desk", taskId, taskId)).status, 403);
	assert.equal((await desk.report("running", "bad-run", "laptop", taskId, taskId)).status, 403);
	assert.equal((await laptop.report("running", "bad-to", "tablet", taskId, taskId)).status, 403);
	assert.equal((await tablet.stop("c-stop", "laptop", taskId)).status, 403);
	assert.equal((await tablet.report("result", "c-res", "desk", taskId, taskId)).status, 403);

	// 上一轮尚未结束时不能追问。
	assert.equal((await desk.followup("early-fu", "laptop", taskId, taskId)).status, 409);

	// 第 1 轮：running 至多一次，question 后不能再回报 running 或其他终态。
	const run1 = await laptop.report("running", "run1", "desk", taskId, taskId);
	assert.equal(run1.status, 200);
	assert.equal((await laptop.report("running", "run1-dup", "desk", taskId, taskId)).status, 409);
	const q1 = await laptop.report("question", "q1", "desk", taskId, taskId);
	assert.equal(q1.status, 200);
	assert.equal((await laptop.report("running", "late-run1", "desk", taskId, taskId)).status, 409);
	assert.equal((await laptop.report("result", "dup-res1", "desk", taskId, taskId)).status, 409);

	// 第 2 轮（followup #1）：after 校验、过期校验、同一 after 最多 1 次 followup。
	assert.equal((await desk.followup("bad-after-run", "laptop", taskId, run1.body.id)).status, 409);
	assert.equal((await desk.followup("bad-after-task", "laptop", taskId, taskId)).status, 409);
	assert.equal(
		(await desk.followup("expired-fu", "laptop", taskId, q1.body.id, { at: now - 5000, expires: now - 1000 })).status,
		409,
	);
	const f1 = await desk.followup("f1", "laptop", taskId, q1.body.id);
	assert.equal(f1.status, 200);
	assert.equal((await desk.followup("f1-dup", "laptop", taskId, q1.body.id)).status, 409);
	assert.equal((await laptop.report("running", "old-req", "desk", taskId, taskId)).status, 409);
	const r2 = await laptop.report("result", "r2", "desk", taskId, f1.body.id);
	assert.equal(r2.status, 200);
	assert.equal((await desk.followup("stale-after", "laptop", taskId, q1.body.id)).status, 409);

	// 第 3 轮（followup #2）与第 4 轮（followup #3）。
	const f2 = await desk.followup("f2", "laptop", taskId, r2.body.id);
	assert.equal(f2.status, 200);
	const r3 = await laptop.report("question", "r3", "desk", taskId, f2.body.id);
	assert.equal(r3.status, 200);
	const f3 = await desk.followup("f3", "laptop", taskId, r3.body.id);
	assert.equal(f3.status, 200);
	const r4 = await laptop.report("result", "r4", "desk", taskId, f3.body.id);
	assert.equal(r4.status, 200);

	// 第 5 轮（followup #4）超过 4 轮上限必须拒绝 409，但允许 stop 关闭。
	assert.equal((await desk.followup("f4-over-limit", "laptop", taskId, r4.body.id)).status, 409);
	assert.equal((await desk.stop("stop-after-r4", "laptop", taskId)).status, 200);

	// failed 终结后不可追问也不可 stop。
	const dFail = await desk.dispatch("t-fail", "laptop", pA.id, pB.id);
	assert.equal(dFail.status, 200);
	const failRes = await laptop.report("failed", "fail1", "desk", dFail.body.id, dFail.body.id);
	assert.equal(failRes.status, 200);
	assert.equal((await desk.followup("after-fail", "laptop", dFail.body.id, failRes.body.id)).status, 409);
	assert.equal((await desk.stop("stop-after-fail", "laptop", dFail.body.id)).status, 409);

	// 先到 stop 而未开工：拒绝 running/result/question/failed/followup/二次 stop，仅允许收尾 refused/stopped 一次。
	const dStop = await desk.dispatch("t-stop", "laptop", pA.id, pB.id);
	assert.equal(dStop.status, 200);
	assert.equal((await desk.stop("do-stop", "laptop", dStop.body.id)).status, 200);
	assert.equal((await desk.stop("do-stop-2", "laptop", dStop.body.id)).status, 409);
	assert.equal((await laptop.report("running", "r-after-stop", "desk", dStop.body.id, dStop.body.id)).status, 409);
	assert.equal((await laptop.report("result", "res-after-stop", "desk", dStop.body.id, dStop.body.id)).status, 409);
	assert.equal((await laptop.report("failed", "fail-after-stop", "desk", dStop.body.id, dStop.body.id)).status, 409);
	assert.equal((await laptop.report("refused", "ref-after-stop", "desk", dStop.body.id, dStop.body.id)).status, 200);
	assert.equal((await laptop.report("stopped", "st-after-ref", "desk", dStop.body.id, dStop.body.id)).status, 409);

	// 未开工就过期：拒绝 running 与直接 result，允许 refused 收尾。
	const shortAt = Date.now();
	const dShort = await desk.dispatch("t-short", "laptop", pA.id, pB.id, { at: shortAt, expires: shortAt + 120 });
	assert.equal(dShort.status, 200);
	await delay(180);
	assert.equal((await laptop.report("running", "exp-run", "desk", dShort.body.id, dShort.body.id)).status, 409);
	assert.equal((await laptop.report("result", "exp-res", "desk", dShort.body.id, dShort.body.id)).status, 409);
	assert.equal((await laptop.report("refused", "exp-ref", "desk", dShort.body.id, dShort.body.id)).status, 200);

	// 已开工（过期前已回报 running）但回报迟到超过 expires：延迟 result 不因超过 expires 被拒。
	const lateAt = Date.now();
	const dLate = await desk.dispatch("t-late", "laptop", pA.id, pB.id, { at: lateAt, expires: lateAt + 150 });
	assert.equal(dLate.status, 200);
	assert.equal((await laptop.report("running", "late-start", "desk", dLate.body.id, dLate.body.id)).status, 200);
	await delay(220);
	const lateRes = await laptop.report("result", "late-finish", "desk", dLate.body.id, dLate.body.id);
	assert.equal(lateRes.status, 200, "已开工延迟回报不应因超过 expires 被拒");
	// 首轮过期且完成后，仍可用新有效期发起下一轮 followup。
	const lateFu = await desk.followup("late-fu", "laptop", dLate.body.id, lateRes.body.id);
	assert.equal(lateFu.status, 200);

	// 幂等重试：不同键序与过期后仍返回原回执；同键不同内容返回 409。
	const retry = await desk.post("tasks", "t-short", {
		expires: shortAt + 120,
		text: "请执行虚构检查",
		title: "演示任务",
		grant: pB.id,
		consent: pA.id,
		at: shortAt,
		to: "laptop",
		kind: "dispatch",
	});
	assert.equal(retry.status, 200);
	assert.deepEqual(retry.body, dShort.body);
	assert.equal((await desk.dispatch("t-short", "laptop", pA.id, pB.id, { text: "修改了内容" })).status, 409);
});

test("非参与者隔离、与信件同键互不串扰、WS 按通道唤醒、撤销设备处理与快照", async (t) => {
	const {
		dir,
		home,
		clients: [desk, laptop, tablet],
	} = await setupHomes(t, "desk", "laptop", "tablet");

	const listen = async (deviceClient, channel) => {
		const events = [];
		const ws = new WebSocket(home.url.replace(/^http/, "ws") + homesPaths.watch);
		t.after(() => ws.terminate());
		await new Promise((resolve, reject) => {
			ws.once("open", () => ws.send(JSON.stringify({ channel, token: deviceClient.token })));
			ws.once("message", (raw) => {
				events.push(JSON.parse(raw.toString()));
				resolve();
			});
			ws.once("error", reject);
		});
		ws.on("message", (raw) => events.push(JSON.parse(raw.toString())));
		return { ws, events };
	};
	const watchLaptopTasks = await listen(laptop, "tasks");
	const watchTabletTasks = await listen(tablet, "tasks");
	const watchLaptopCourier = await listen(laptop, "courier");

	// 同设备在 courier 和 tasks 使用相同 key="shared-key"，互不影响。
	const mailRes = await desk.post("courier", "shared-key", { kind: "message", to: "laptop", at: Date.now(), text: "普通信" });
	assert.equal(mailRes.status, 200);
	const pA = await desk.policy("p-desk", "laptop", true, false);
	const pB = await laptop.policy("p-laptop", "desk", false, true);
	const taskRes = await desk.dispatch("shared-key", "laptop", pA.id, pB.id);
	assert.equal(taskRes.status, 200);
	const stepRes = await laptop.post("courier", "s-mail", {
		kind: "step",
		to: "desk",
		at: Date.now(),
		letter: mailRes.body.id,
		parent: mailRes.body.id,
		action: "reply",
		text: "普通回复",
	});
	assert.equal(stepRes.status, 200);

	await until(() => watchLaptopTasks.events.length >= 4);
	await delay(80);
	assert.equal(watchTabletTasks.events.length, 1, "非参与者不应收到 tasks 唤醒");
	assert.equal(watchLaptopCourier.events.length, 3, "tasks 事件不应唤醒 courier 订阅");

	// 非参与者拉取 tasks 返回空列表但推进水位。
	const outsider = await tablet.pull("tasks", 0);
	assert.deepEqual(outsider.items, []);
	assert.ok(outsider.through >= taskRes.body.seq);
	assert.equal((await desk.pull("tasks", 0)).items.length, 3);
	assert.equal((await laptop.pull("tasks", 0)).items.length, 3);

	// 撤销 laptop 后：不能为 laptop 开启新策略，但可发布全 false 撤销策略并 stop 收尾。
	revokeDevice(dir, "laptop");
	assert.equal(
		(await desk.post("tasks", "enable-revoked", { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: false }))
			.status,
		403,
	);
	assert.equal(
		(await desk.post("tasks", "disable-revoked", { kind: "policy", to: "laptop", at: Date.now(), send: false, receive: false }))
			.status,
		200,
	);
	assert.equal((await desk.stop("stop-revoked", "laptop", taskRes.body.id)).status, 200);

	const snap = readSnapshot(dir);
	assert.equal(snap.courier.length, 2);
	assert.equal(snap.tasks.length, 5);
	assert.deepEqual(
		snap.tasks.map((u) => u.seq),
		[...snap.tasks.map((u) => u.seq)].sort((a, b) => a - b),
	);
	await home.stop();
	assert.deepEqual(readSnapshot(dir), snap);
	for (const name of readdirSync(dir)) assert.ok(!readFileSync(join(dir, name)).includes(desk.token));
});

test('openHub("tasks") 复用 homes.json、独立 tasks.sqlite、个别拒收不破 live、防回退与恢复', async (t) => {
	const {
		box,
		base,
		dir,
		home,
		tokens,
		clients: [deskRaw, laptopRaw],
	} = await setupHomes(t, "desk", "laptop");

	const deskDir = join(base, "desk-courier");
	const laptopDir = join(base, "laptop-courier");
	configureHub(deskDir, { url: home.url, device: "desk", token: tokens.desk });
	configureHub(laptopDir, { url: home.url, device: "laptop", token: tokens.laptop });

	const deskCourier = openHub("courier", deskDir);
	const deskTasks = openHub("tasks", deskDir);
	const laptopTasks = openHub("tasks", laptopDir);
	box.own(async () => {
		await deskCourier.close();
		await deskTasks.close();
		await laptopTasks.close();
	});

	// 验证不复制凭据：目录只有一份 homes.json，tasks.sqlite 内无令牌明文。
	const files = readdirSync(deskDir).sort();
	assert.ok(files.includes("homes.json"));
	assert.ok(files.includes("homes.sqlite"));
	assert.ok(files.includes("tasks.sqlite"));
	assert.ok(!readFileSync(join(deskDir, "tasks.sqlite")).includes(tokens.desk));

	// 绑定隔离：更换设备/地址配置被 tasks.sqlite 拒绝；混用库文件被拒绝。
	assert.throws(() => configureHub(deskDir, { url: home.url, device: "other", token: tokens.desk }), /另一台设备/);
	const onlyTasksDir = join(base, "only-tasks");
	mkdirSync(onlyTasksDir, { recursive: true });
	copyFileSync(join(deskDir, "tasks.sqlite"), join(onlyTasksDir, "tasks.sqlite"));
	assert.throws(() => configureHub(onlyTasksDir, { url: home.url, device: "other", token: tokens.desk }), /另一台设备/);
	const swappedDir = join(base, "swapped");
	configureHub(swappedDir, { url: home.url, device: "desk", token: tokens.desk });
	copyFileSync(join(deskDir, "tasks.sqlite"), join(swappedDir, "homes.sqlite"));
	assert.throws(() => openHub("courier", swappedDir), /另一台设备/);

	const deskSeen = [];
	const deskRejected = [];
	const laptopSeen = [];
	deskTasks.onRejected = (item, status) => deskRejected.push([item.key, status]);

	await deskCourier.start(() => {});
	await deskTasks.start((u) => deskSeen.push([u.id, u.seq, u.data.kind]));
	await laptopTasks.start((u) => laptopSeen.push([u.id, u.seq, u.data.kind]));

	await until(() => deskCourier.live() && deskTasks.live() && laptopTasks.live());
	assert.equal(deskCourier.supportsTasks(), true);
	assert.equal(deskTasks.supportsTasks(), true);

	let commitRuns = 0;
	const pA = deskTasks.publish(
		{ key: "pA", data: { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: false } },
		() => {
			commitRuns++;
		},
	);
	assert.equal(
		deskTasks.publish({ key: "pA", data: pA.data }, () => {
			commitRuns++;
		}).id,
		pA.id,
	);
	assert.equal(commitRuns, 1);
	assert.throws(() =>
		deskTasks.publish({ key: "pA", data: { kind: "policy", to: "laptop", at: Date.now(), send: false, receive: false } }),
	);

	const pB = laptopTasks.publish({
		key: "pB",
		data: { kind: "policy", to: "desk", at: Date.now(), send: false, receive: true },
	});
	await until(
		() => deskSeen.some(([id, seq]) => id === pB.id && seq > 0) && laptopSeen.some(([id, seq]) => id === pA.id && seq > 0),
	);

	// 1) 本地已换策略/策略不匹配的待发派发在发往网络前即被本地拦下（status=0，不入 hub_rejected）；
	// 2) 合法派发正常送达，随后发一条会触发服务端 409 的提前追问（上一轮尚未结束）：个别被拒提交不破坏 live()，也不影响 courier。
	deskTasks.publish({
		key: "stale-d",
		data: {
			kind: "dispatch",
			to: "laptop",
			at: Date.now(),
			consent: pA.id,
			grant: "laptop/wrong",
			title: "过时派发",
			text: "不得发往网络",
			expires: Date.now() + hourMs,
		},
	});
	const goodD = deskTasks.publish({
		key: "good-d",
		data: {
			kind: "dispatch",
			to: "laptop",
			at: Date.now(),
			consent: pA.id,
			grant: pB.id,
			title: "正常派发",
			text: "应顺利送达",
			expires: Date.now() + hourMs,
		},
	});
	deskTasks.publish({
		key: "bad-fu",
		data: {
			kind: "followup",
			to: "laptop",
			at: Date.now(),
			task: goodD.id,
			after: goodD.id,
			text: "提前追问应被服务端 409 拒绝",
			expires: Date.now() + hourMs,
		},
	});
	await until(() => deskRejected.length === 2 && laptopSeen.some(([id, seq]) => id === goodD.id && seq > 0));
	assert.deepEqual(deskRejected, [
		["stale-d", 0],
		["bad-fu", 409],
	]);
	assert.equal(deskTasks.live(), true, "个别被拒提交不代表拉取失败，live() 仍应为 true");
	assert.equal(
		deskTasks.db.prepare("SELECT count(*) AS n FROM hub_rejected WHERE id=?").get("desk/stale-d").n,
		0,
		"本地发送前拦下的记录不得写入 hub_rejected",
	);
	assert.equal(deskCourier.status().problem, "");
	deskCourier.publish({ key: "m1", data: { kind: "message", to: "laptop", at: Date.now(), text: "信件照常" } });
	await until(() => deskCourier.status().pending === 0 && deskCourier.status().status === "ready");

	// 备份 -> 追加结果 -> 还原旧库验证防回退暂停与 resumeHub("tasks")。
	const backup = backUp(dir);
	const r1 = laptopTasks.publish({
		key: "r1",
		data: { kind: "result", to: "desk", at: Date.now(), task: goodD.id, request: goodD.id, text: "第一轮完成" },
	});
	await until(() => deskSeen.some(([id, seq]) => id === r1.id && seq > 0));
	const intact = backUp(dir);

	await deskTasks.close();
	await laptopTasks.close();

	await restore(home, dir, backup);
	await laptopRaw.policy("fork-p", "desk", false, true);
	await deskRaw.policy("fork-p2", "laptop", true, false);

	const deskTasks2 = openHub("tasks", deskDir);
	box.own(() => deskTasks2.close());
	const replayed = [];
	await deskTasks2.start((u) => replayed.push([u.id, u.seq, deskTasks2.live()]));
	assert.ok(!replayed.some(([id]) => id === "desk/stale-d" || id === "desk/bad-fu"), "已拒记录重启后不得回放");
	assert.ok(
		replayed.every(([, , live]) => live === false),
		"回放缓存期间 live() 必须为 false",
	);
	const confirmedSeqs = replayed.filter(([, seq]) => seq > 0).map(([, seq]) => seq);
	assert.deepEqual(
		confirmedSeqs,
		[...confirmedSeqs].sort((a, b) => a - b),
		"缓存回放必须保持 seq 升序",
	);

	deskTasks2.publish({ key: "queued-stop", data: { kind: "stop", to: "laptop", at: Date.now(), task: goodD.id } });
	await until(() => deskTasks2.status().status === "error" && /已暂停收发/.test(deskTasks2.status().problem));
	assert.equal(deskTasks2.status().pending, 1);
	assert.equal(deskTasks2.live(), false);
	assert.equal(deskCourier.status().status, "ready", "tasks 暂停不污染 homes.sqlite");

	await assert.rejects(resumeHub("tasks", deskDir), /历史记录与本机不一致/);
	await restore(home, dir, intact);
	await resumeHub("tasks", deskDir);
	await deskTasks2.sync();
	await until(() => deskTasks2.status().status === "ready" && deskTasks2.status().pending === 0 && deskTasks2.live());
	assert.ok(readSnapshot(dir).tasks.some((u) => u.key === "queued-stop"));
});

test("旧版 user_version=2 服务库无缝兼容，多任务满 4 轮链式执行与分页无 O(n²) 退化", async (t) => {
	const box = sandbox(t);
	const dir = join(box.dir, "legacy-v2");
	mkdirSync(dir, { recursive: true });
	// 手工构造旧版 0.2.2 user_version=2 服务库（不含 task_* 索引）。
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"));
	db.exec(`CREATE TABLE devices (name TEXT PRIMARY KEY,token TEXT UNIQUE,seen INTEGER NOT NULL) STRICT;
CREATE TABLE updates (seq INTEGER PRIMARY KEY AUTOINCREMENT,anchor TEXT NOT NULL,channel TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,
 kind TEXT NOT NULL,data TEXT,session TEXT,recipient TEXT,topic TEXT,letter TEXT,action TEXT,UNIQUE(channel,device,key)) STRICT;
CREATE INDEX feed ON updates(channel,seq);
CREATE INDEX pages ON updates(device,session) WHERE session IS NOT NULL;
CREATE INDEX members ON updates(topic,recipient) WHERE topic IS NOT NULL;
CREATE INDEX steps ON updates(letter) WHERE letter IS NOT NULL;
CREATE TABLE forgotten (device TEXT,session TEXT,PRIMARY KEY(device,session)) STRICT;
PRAGMA user_version=2;`);
	db.close();

	assert.deepEqual(readSnapshot(dir), { chronicle: [], courier: [] });
	const tokA = registerDevice(dir, "desk");
	const tokB = registerDevice(dir, "laptop");
	const running = await startHomes({ dir, port: 0 });
	box.own(() => running.close());
	const home = { url: running.url };
	const desk = client(home, "desk", tokA);
	const laptop = client(home, "laptop", tokB);

	const pA = await desk.policy("pa", "laptop", true, false);
	const pB = await laptop.policy("pb", "desk", false, true);
	const started = performance.now();
	// 30 个独立任务 × 4 轮（每任务 1 dispatch + 3 followup + 4 running + 4 report = 12 事件），共 362 条事件（跨多页）。
	for (let n = 1; n <= 30; n++) {
		const d = await desk.dispatch(`t-${n}`, "laptop", pA.id, pB.id);
		assert.equal(d.status, 200);
		let reqId = d.body.id;
		for (let round = 1; round <= 4; round++) {
			assert.equal((await laptop.report("running", `t-${n}-run-${round}`, "desk", d.body.id, reqId)).status, 200);
			const res = await laptop.report(round % 2 === 0 ? "result" : "question", `t-${n}-res-${round}`, "desk", d.body.id, reqId);
			assert.equal(res.status, 200);
			if (round < 4) {
				const fu = await desk.followup(`t-${n}-fu-${round}`, "laptop", d.body.id, res.body.id);
				assert.equal(fu.status, 200);
				reqId = fu.body.id;
			}
		}
	}
	const elapsed = performance.now() - started;
	assert.ok(elapsed < 15_000, `30 个 4 轮任务耗时过长：${elapsed}ms`);

	let after = 0;
	let pages = 0;
	const collected = [];
	for (;;) {
		const page = await desk.pull("tasks", after);
		pages++;
		collected.push(...page.items);
		after = page.through;
		if (!page.more) break;
	}
	assert.ok(pages >= 2, "超过 200 条事件应触发多页续读");
	assert.equal(collected.length, 2 + 30 * 12);
	assert.equal(readSnapshot(dir).tasks.length, collected.length);
});

test("tasks 队列撤权优先上传、发送前拦截过时正文与开启策略，不泄露正文且放行收尾", async (t) => {
	const token = Buffer.alloc(32, 11).toString("base64url");
	const server = await fakeControlledHomes(t, {
		device: "desk",
		token,
		tasksHeader: "1",
		tasksSupported: true,
	});
	// 监控所有实际发送到服务端的 POST 请求正文，确保被拦下的记录从未出现在网络层。
	const posted = [];
	const origSeed = server.seed;
	server.seed = (channel, from, key, data) => {
		if (from === "desk") posted.push({ channel, key, data });
		return origSeed(channel, from, key, data);
	};

	// 服务端已有初始双方开启策略与一条已派发任务（desk -> laptop）及一条反向任务（laptop -> desk）。
	const pA0 = origSeed("tasks", "desk", "pa0", { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: true });
	const pB0 = origSeed("tasks", "laptop", "pb0", { kind: "policy", to: "desk", at: Date.now(), send: true, receive: true });
	const tOut = origSeed("tasks", "desk", "t-out", {
		kind: "dispatch",
		to: "laptop",
		at: Date.now(),
		consent: pA0.id,
		grant: pB0.id,
		title: "外派任务",
		text: "初始外派",
		expires: Date.now() + hourMs,
	});
	const rOut = origSeed("tasks", "laptop", "r-out", {
		kind: "result",
		to: "desk",
		at: Date.now(),
		task: tOut.id,
		request: tOut.id,
		text: "首轮结果",
	});
	const tIn = origSeed("tasks", "laptop", "t-in", {
		kind: "dispatch",
		to: "desk",
		at: Date.now(),
		consent: pB0.id,
		grant: pA0.id,
		title: "收到的任务",
		text: "请执行",
		expires: Date.now() + hourMs,
	});

	const box = sandbox(t);
	const dir = join(box.dir, "revoke-queue");
	configureHub(dir, { url: server.url, device: "desk", token });
	const hub = openHub("tasks", dir);
	box.own(() => hub.close());
	await hub.start(() => {});
	await until(() => hub.live());

	// 1. 断网状态下，先排入待发正文（dispatch/followup/result），再排入过时开启策略与最终撤权策略，以及收尾事件。
	server.failing = true;
	const retracted = [];
	hub.onRejected = (item, status) => retracted.push([item.key, status]);

	hub.publish({
		key: "offline-dispatch",
		data: {
			kind: "dispatch",
			to: "laptop",
			at: Date.now(),
			consent: pA0.id,
			grant: pB0.id,
			title: "绝密新任务",
			text: "SENSITIVE_DISPATCH_BODY_MUST_NOT_LEAK",
			expires: Date.now() + hourMs,
		},
	});
	hub.publish({
		key: "offline-followup",
		data: {
			kind: "followup",
			to: "laptop",
			at: Date.now(),
			task: tOut.id,
			after: rOut.id,
			text: "SENSITIVE_FOLLOWUP_BODY_MUST_NOT_LEAK",
			expires: Date.now() + hourMs,
		},
	});
	hub.publish({
		key: "offline-result",
		data: {
			kind: "result",
			to: "laptop",
			at: Date.now(),
			task: tIn.id,
			request: tIn.id,
			text: "SENSITIVE_RESULT_BODY_MUST_NOT_LEAK",
		},
	});
	// 先开启策略，随后又在同一离线窗口内全关撤权。
	hub.publish({ key: "offline-enable", data: { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: true } });
	hub.publish({ key: "offline-revoke", data: { kind: "policy", to: "laptop", at: Date.now(), send: false, receive: false } });
	// 收尾事件（stop / stopped）必须继续放行。
	hub.publish({ key: "offline-stop", data: { kind: "stop", to: "laptop", at: Date.now(), task: tOut.id } });
	hub.publish({
		key: "offline-stopped",
		data: { kind: "stopped", to: "laptop", at: Date.now(), task: tIn.id, request: tIn.id, text: "已撤权停止" },
	});

	// 恢复网络：撤权 policy 必须第一个发出，过时开启策略与三条正文绝不得发往网络，收尾 stop/stopped 正常上传。
	server.failing = false;
	await hub.sync();
	await until(() => hub.status().status === "ready" && hub.status().pending === 0);

	assert.deepEqual(
		posted.map((p) => p.key),
		["offline-revoke", "offline-stop", "offline-stopped"],
		"撤权策略应最先上传，且仅收尾事件放行",
	);
	const serialized = JSON.stringify(posted);
	assert.ok(!serialized.includes("SENSITIVE_DISPATCH_BODY_MUST_NOT_LEAK"));
	assert.ok(!serialized.includes("SENSITIVE_FOLLOWUP_BODY_MUST_NOT_LEAK"));
	assert.ok(!serialized.includes("SENSITIVE_RESULT_BODY_MUST_NOT_LEAK"));
	assert.deepEqual(
		retracted.sort((a, b) => a[0].localeCompare(b[0])),
		[
			["offline-dispatch", 0],
			["offline-enable", 0],
			["offline-followup", 0],
			["offline-result", 0],
		],
	);
	assert.equal(hub.db.prepare("SELECT count(*) AS n FROM hub_rejected").get().n, 0, "本地拦截不得写入 hub_rejected");
	assert.equal(hub.status().problem, "");
	assert.equal(hub.live(), true);

	// 2. 模拟重启前禁用（离线仅有开启策略与结果待发，尚未执行 suspend）：重启后在 suspend 前即靠 beforePush 拦截，同时放行全关策略与 refused。
	const pA1 = origSeed("tasks", "desk", "pa1", { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: true });
	const tIn2 = origSeed("tasks", "laptop", "t-in-2", {
		kind: "dispatch",
		to: "desk",
		at: Date.now(),
		consent: pB0.id,
		grant: pA1.id,
		title: "重启前任务",
		text: "请处理",
		expires: Date.now() + hourMs,
	});
	await hub.sync();

	server.failing = true;
	hub.publish({ key: "boot-enable-only", data: { kind: "policy", to: "tablet", at: Date.now(), send: true, receive: false } });
	hub.publish({
		key: "boot-result",
		data: { kind: "result", to: "laptop", at: Date.now(), task: tIn2.id, request: tIn2.id, text: "DISABLED_BOOT_LEAK" },
	});
	hub.publish({
		key: "boot-refused",
		data: { kind: "refused", to: "laptop", at: Date.now(), task: tIn2.id, request: tIn2.id, text: "本机已停用任务" },
	});
	hub.publish({ key: "boot-suspend-revoke", data: { kind: "policy", to: "other", at: Date.now(), send: false, receive: false } });
	await hub.close();

	// 重启新进程，在 start() 前挂上 beforePush（模拟首次启动已禁用且尚未跑 suspend）。
	posted.length = 0;
	server.failing = false;
	const hub2 = openHub("tasks", dir);
	box.own(() => hub2.close());
	const checkedKeys = [];
	const bootRetracted = [];
	hub2.beforePush = (update) => {
		checkedKeys.push(update.key);
		// 故意在 result 时抛错以验证抛错按拒绝处理且不阻塞其余队列。
		if (update.data.kind === "result") throw new Error("本地已禁用");
		return false;
	};
	hub2.onRejected = (item, status) => bootRetracted.push([item.key, status]);
	await hub2.start(() => {});
	await until(() => hub2.status().status === "ready" && hub2.status().pending === 0);

	assert.deepEqual(
		posted.map((p) => p.key),
		["boot-suspend-revoke", "boot-refused"],
		"禁用启动时仅全关策略与收尾 refused 放行",
	);
	assert.ok(!JSON.stringify(posted).includes("DISABLED_BOOT_LEAK"));
	assert.deepEqual(
		bootRetracted.sort((a, b) => a[0].localeCompare(b[0])),
		[
			["boot-enable-only", 0],
			["boot-result", 0],
		],
	);
	// 开启策略与 result 均经 beforePush 拦截；全关 policy 与 refused 绕过 beforePush，绝不会被误拦。
	assert.deepEqual(checkedKeys.sort(), ["boot-enable-only", "boot-result"]);
});

test("对端已发 stop 时拉取后本地拦截待发 result，旧 courier 通道不受 beforePush 影响", async (t) => {
	const token = Buffer.alloc(32, 12).toString("base64url");
	const server = await fakeControlledHomes(t, {
		device: "desk",
		token,
		tasksHeader: "1",
		tasksSupported: true,
	});
	const posted = [];
	const origSeed = server.seed;
	server.seed = (channel, from, key, data) => {
		if (from === "desk") posted.push({ channel, key, data });
		return origSeed(channel, from, key, data);
	};

	const pA = origSeed("tasks", "desk", "pa", { kind: "policy", to: "laptop", at: Date.now(), send: false, receive: true });
	const pB = origSeed("tasks", "laptop", "pb", { kind: "policy", to: "desk", at: Date.now(), send: true, receive: false });
	const task = origSeed("tasks", "laptop", "t1", {
		kind: "dispatch",
		to: "desk",
		at: Date.now(),
		consent: pB.id,
		grant: pA.id,
		title: "将被停止的任务",
		text: "请执行",
		expires: Date.now() + hourMs,
	});

	const box = sandbox(t);
	const dir = join(box.dir, "stop-gate");
	configureHub(dir, { url: server.url, device: "desk", token });

	const tasksHub = openHub("tasks", dir);
	const courierHub = openHub("courier", dir);
	box.own(async () => {
		await tasksHub.close();
		await courierHub.close();
	});

	const retracted = [];
	tasksHub.onRejected = (item, status) => retracted.push([item.key, status]);
	let courierBeforePushCalls = 0;
	courierHub.beforePush = () => {
		courierBeforePushCalls++;
		return false;
	};

	await tasksHub.start(() => {});
	await courierHub.start(() => {});
	await until(() => tasksHub.live() && courierHub.live());

	// 断网期间对端发出 stop，本机离线排队 result 与 stopped。
	server.failing = true;
	tasksHub.publish({
		key: "late-result",
		data: { kind: "result", to: "laptop", at: Date.now(), task: task.id, request: task.id, text: "STOPPED_RESULT_MUST_NOT_LEAK" },
	});
	tasksHub.publish({
		key: "clean-stopped",
		data: { kind: "stopped", to: "laptop", at: Date.now(), task: task.id, request: task.id, text: "已收到停止" },
	});
	origSeed("tasks", "laptop", "remote-stop", { kind: "stop", to: "desk", at: Date.now(), task: task.id });

	// courier 正常发送信件，验证旧通道不触发 beforePush。
	server.failing = false;
	courierHub.publish({ key: "m-normal", data: { kind: "message", to: "laptop", at: Date.now(), text: "普通信件照常" } });
	await tasksHub.sync();
	await courierHub.sync();
	await until(() => tasksHub.status().pending === 0 && courierHub.status().pending === 0);

	assert.deepEqual(
		posted.filter((p) => p.channel === "tasks").map((p) => p.key),
		["clean-stopped"],
	);
	assert.ok(!JSON.stringify(posted).includes("STOPPED_RESULT_MUST_NOT_LEAK"));
	assert.deepEqual(retracted, [["late-result", 0]]);
	assert.equal(courierBeforePushCalls, 0, "旧 courier 通道不得受 beforePush 影响");
	assert.deepEqual(
		posted.filter((p) => p.channel === "courier").map((p) => p.key),
		["m-normal"],
	);
	// homes.sqlite 不含 tasks 专用索引。
	const courierIndexes = courierHub.db
		.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'hub_task_%'")
		.all();
	assert.deepEqual(courierIndexes, []);
});

test("服务端严格限制派发与追问的 at 不得超前超过 5 分钟（缩短 expires 不可绕过）", async (t) => {
	const {
		dir,
		clients: [desk, laptop],
	} = await setupHomes(t, "desk", "laptop");
	const now = Date.now();
	const pA = await desk.policy("pa", "laptop", true, false, now);
	const pB = await laptop.policy("pb", "desk", false, true, now);

	// 1. HTTP 端到端：即使缩短 expires 使 expires 远小于 now + 24h，超前 >5 分钟的 dispatch 仍被拒 400。
	const skewExceedD = await desk.dispatch("d-skew-exceed", "laptop", pA.id, pB.id, {
		at: now + taskClockSkewMs + 5000,
		expires: now + taskClockSkewMs + 65_000,
	});
	assert.equal(skewExceedD.status, 400);
	assert.equal(skewExceedD.body.error, "invalid");

	const tenMinD = await desk.dispatch("d-skew-10m", "laptop", pA.id, pB.id, {
		at: now + 10 * 60 * 1000,
		expires: now + 10 * 60 * 1000 + 10_000,
	});
	assert.equal(tenMinD.status, 400);
	assert.equal(tenMinD.body.error, "invalid");

	// 在 +5 分钟容差内与离线补发（at 在过去但尚未过期）的 dispatch 正常通过。
	const nearEdgeD = await desk.dispatch("d-skew-ok", "laptop", pA.id, pB.id, {
		at: now + taskClockSkewMs - 10_000,
		expires: now + taskClockSkewMs + 50_000,
	});
	assert.equal(nearEdgeD.status, 200, JSON.stringify(nearEdgeD.body));

	const pastAtD = await desk.dispatch("d-past-at", "laptop", pA.id, pB.id, {
		at: now - 10 * 60 * 1000,
		expires: now + 50 * 60 * 1000,
	});
	assert.equal(pastAtD.status, 200, JSON.stringify(pastAtD.body));

	// 2. followup 同样受 at <= now + 5 分钟限制，缩短 expires 不可绕过。
	const r1 = await laptop.report("result", "r1", "desk", nearEdgeD.body.id, nearEdgeD.body.id);
	assert.equal(r1.status, 200);

	const skewExceedFu = await desk.followup("fu-skew-exceed", "laptop", nearEdgeD.body.id, r1.body.id, {
		at: now + taskClockSkewMs + 5000,
		expires: now + taskClockSkewMs + 65_000,
	});
	assert.equal(skewExceedFu.status, 400);
	assert.equal(skewExceedFu.body.error, "invalid");

	const nearEdgeFu = await desk.followup("fu-skew-ok", "laptop", nearEdgeD.body.id, r1.body.id, {
		at: now + taskClockSkewMs - 10_000,
		expires: now + taskClockSkewMs + 50_000,
	});
	assert.equal(nearEdgeFu.status, 200, JSON.stringify(nearEdgeFu.body));

	// 3. 精确毫秒边界验证：at === now + 5min 通过，at === now + 5min + 1ms（即使 expires 仅 +1s）拒绝 400。
	const r2 = await laptop.report("result", "r2", "desk", pastAtD.body.id, pastAtD.body.id);
	assert.equal(r2.status, 200);
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"), { readOnly: true });
	try {
		const fixedNow = Date.UTC(2026, 5, 1, 12, 0, 0);
		const exactOkAt = fixedNow + taskClockSkewMs;
		const exactBadAt = fixedNow + taskClockSkewMs + 1;
		const active = () => true;
		const known = () => true;

		assert.doesNotThrow(() =>
			validateTaskUpdate({
				db,
				active,
				known,
				device: "desk",
				now: fixedNow,
				data: {
					kind: "dispatch",
					to: "laptop",
					at: exactOkAt,
					consent: pA.id,
					grant: pB.id,
					title: "边界派发",
					text: "正好 5 分钟",
					expires: exactOkAt + 1000,
				},
			}),
		);
		assert.throws(
			() =>
				validateTaskUpdate({
					db,
					active,
					known,
					device: "desk",
					now: fixedNow,
					data: {
						kind: "dispatch",
						to: "laptop",
						at: exactBadAt,
						consent: pA.id,
						grant: pB.id,
						title: "超限派发",
						text: "超前 5 分钟加 1 毫秒",
						expires: exactBadAt + 1000,
					},
				}),
			(err) => err?.status === 400 && err?.body?.error === "invalid",
		);

		assert.doesNotThrow(() =>
			validateTaskUpdate({
				db,
				active,
				known,
				device: "desk",
				now: fixedNow,
				data: {
					kind: "followup",
					to: "laptop",
					at: exactOkAt,
					task: pastAtD.body.id,
					after: r2.body.id,
					text: "正好 5 分钟追问",
					expires: exactOkAt + 1000,
				},
			}),
		);
		assert.throws(
			() =>
				validateTaskUpdate({
					db,
					active,
					known,
					device: "desk",
					now: fixedNow,
					data: {
						kind: "followup",
						to: "laptop",
						at: exactBadAt,
						task: pastAtD.body.id,
						after: r2.body.id,
						text: "超前 5 分钟加 1 毫秒追问",
						expires: exactBadAt + 1000,
					},
				}),
			(err) => err?.status === 400 && err?.body?.error === "invalid",
		);
	} finally {
		db.close();
	}
});

test("configureHub 更换身份或地址时按目录是否含 tasks.sqlite 给出保留旧文件提示，同设备换令牌不受影响且不泄露令牌", async (t) => {
	const box = sandbox(t);
	const oldToken = Buffer.alloc(32, 21).toString("base64url");
	const newToken = Buffer.alloc(32, 22).toString("base64url");
	const otherToken = Buffer.alloc(32, 23).toString("base64url");
	const baseConfig = { url: "https://homes.example.test", device: "desk", token: oldToken };
	const checkNoTokenLeak = (err) => {
		const msg = String(err?.message ?? err);
		assert.ok(!msg.includes(oldToken), "错误提示不得泄露旧令牌");
		assert.ok(!msg.includes(newToken), "错误提示不得泄露新令牌");
		assert.ok(!msg.includes(otherToken), "错误提示不得泄露请求令牌");
		return msg;
	};

	// 1. 不含 tasks.sqlite 的目录：更换设备或地址保留原有提示（不提及 tasks.sqlite），不改动原有文件。
	const plainDir = join(box.dir, "without-tasks");
	configureHub(plainDir, baseConfig);
	const plainCourier = openHub("courier", plainDir);
	await plainCourier.close();
	assert.equal(existsSync(join(plainDir, "tasks.sqlite")), false);
	const plainConfigBefore = readFileSync(join(plainDir, "homes.json"), "utf8");

	for (const next of [
		{ ...baseConfig, device: "laptop", token: otherToken },
		{ ...baseConfig, url: "https://other.example.test", token: otherToken },
	]) {
		assert.throws(
			() => configureHub(plainDir, next),
			(err) => {
				const msg = checkNoTokenLeak(err);
				assert.equal(msg, "已配置另一台设备或另一个 Homes 服务，请先移走配置目录下的 homes.json 和 homes.sqlite");
				assert.ok(!msg.includes("tasks.sqlite"), "无 tasks.sqlite 时不得提及 tasks.sqlite");
				return true;
			},
		);
	}
	assert.equal(readFileSync(join(plainDir, "homes.json"), "utf8"), plainConfigBefore, "报错后不得改写 homes.json");
	assert.equal(existsSync(join(plainDir, "homes.sqlite")), true, "报错后不得搬动或删除 homes.sqlite");
	assert.equal(existsSync(join(plainDir, "tasks.sqlite")), false);

	// 同设备同地址换令牌成功。
	configureHub(plainDir, { ...baseConfig, token: newToken });
	assert.ok(readFileSync(join(plainDir, "homes.json"), "utf8").includes(newToken));
	const plainReopened = openHub("courier", plainDir);
	await plainReopened.close();

	// 2. 已有 tasks.sqlite 的目录：更换设备或地址须一并列出 tasks.sqlite 并明确保留旧文件，不改动原有文件。
	const withTasksDir = join(box.dir, "with-tasks");
	configureHub(withTasksDir, baseConfig);
	const courierHub = openHub("courier", withTasksDir);
	const tasksHub = openHub("tasks", withTasksDir);
	await courierHub.close();
	await tasksHub.close();
	assert.equal(existsSync(join(withTasksDir, "homes.sqlite")), true);
	assert.equal(existsSync(join(withTasksDir, "tasks.sqlite")), true);
	const tasksConfigBefore = readFileSync(join(withTasksDir, "homes.json"), "utf8");

	for (const next of [
		{ ...baseConfig, device: "laptop", token: otherToken },
		{ ...baseConfig, url: "https://other.example.test", token: otherToken },
	]) {
		assert.throws(
			() => configureHub(withTasksDir, next),
			(err) => {
				const msg = checkNoTokenLeak(err);
				assert.match(msg, /另一台设备或另一个 Homes 服务/);
				assert.match(msg, /移走并保留/);
				assert.ok(msg.includes("homes.json"), "应包含 homes.json");
				assert.ok(msg.includes("homes.sqlite"), "应包含 homes.sqlite");
				assert.ok(msg.includes("tasks.sqlite"), "应包含 tasks.sqlite");
				return true;
			},
		);
	}
	assert.equal(readFileSync(join(withTasksDir, "homes.json"), "utf8"), tasksConfigBefore, "报错后不得改写 homes.json");
	assert.equal(existsSync(join(withTasksDir, "homes.sqlite")), true, "报错后不得搬动或删除 homes.sqlite");
	assert.equal(existsSync(join(withTasksDir, "tasks.sqlite")), true, "报错后不得搬动或删除 tasks.sqlite");

	// 同设备同地址换令牌成功，两个缓存库均可继续正常打开。
	configureHub(withTasksDir, { ...baseConfig, token: newToken });
	assert.ok(readFileSync(join(withTasksDir, "homes.json"), "utf8").includes(newToken));
	const courierReopened = openHub("courier", withTasksDir);
	const tasksReopened = openHub("tasks", withTasksDir);
	await courierReopened.close();
	await tasksReopened.close();
});
