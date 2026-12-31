import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request, Server } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "services/homes/server.mjs");
const at = Date.UTC(2026, 0, 2, 3, 4, 5);
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const letter = (to, extra = {}) => ({ kind: "message", at, to, text: "演示正文", ...extra });
const page = (session, messages = [{ entry: 1, at, role: "user", text: "虚构消息" }], extra = {}) => ({
	kind: "page",
	session,
	conversation: "main",
	messages,
	...extra,
});

/** 先运行 stop 再删除目录，Windows 不能删除仍被占用的数据库。 */
function workspace(t, stop = async () => {}) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const base = mkdtempSync(join(root, ".tmp", "service-"));
	t.after(async () => {
		await stop();
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	return base;
}
/** 客户端只在状态码与错误码相符时才认定为 Homes 的拒绝。 */
const errors = {
	400: ["invalid"],
	401: ["unauthorized"],
	403: ["forbidden"],
	404: ["missing"],
	405: ["method"],
	409: ["conflict", "forgotten", "history_changed"],
	428: ["checkpoint_required"],
	429: ["busy"],
	503: ["unavailable"],
};
/**
 * checkpoint 是客户端已知的最大位置 { seq, anchor }，默认没有历史，null 表示不发送水位。
 * pull 指定 after 时，用此前收到的标识作为水位。
 */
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
		assert.equal(response.headers.get("x-homes-protocol"), "1");
		assert.match(response.headers.get("content-type"), /^application\/json/);
		const channel = /^\/v1\/(chronicle|courier)(\?|$)/.test(path) && ["GET", "POST"].includes(options.method ?? "GET");
		const valid = /^(0|[1-9]\d{0,15}:[a-f0-9]{32})$/.test(sent) && Number.isSafeInteger(Number(sent.split(":")[0]));
		const echoed = channel && valid && response.status !== 401;
		assert.equal(response.headers.get("x-homes-checkpoint"), echoed ? sent : null, `${response.status} 应原样返回有效水位`);
		const body = await response.json();
		if (response.status !== 200) assert.ok(errors[response.status].includes(body.error), `${response.status} ${body.error}`);
		return { status: response.status, body };
	};
	const post = (channel, key, data, extra = {}) =>
		call(`/v1/${channel}`, { method: "POST", body: JSON.stringify({ key, data, ...extra }) });
	return {
		device,
		token,
		call,
		post,
		knowing: (checkpoint) => client(home, device, token, checkpoint),
		async pull(channel, after = 0) {
			const headers = after ? { "x-homes-checkpoint": headerOf({ seq: after, anchor: anchors.get(after) }) } : {};
			const { status, body } = await call(`/v1/${channel}?after=${after}`, { headers });
			assert.equal(status, 200, JSON.stringify(body));
			anchors.set(body.through, body.anchor);
			return body;
		},
		async send(key, data) {
			const { status, body } = await post("courier", key, data);
			assert.equal(status, 200, JSON.stringify(body));
			return body.id;
		},
		step: (action, original, to, parent = original, extra = {}) =>
			post("courier", randomUUID(), {
				kind: "step",
				at,
				to,
				letter: original,
				parent,
				action,
				text: action === "received" ? "" : "演示",
				...(["ready", "release", "take"].includes(action) ? { checklist } : {}),
				...extra,
			}),
	};
}
async function setup(t, ...names) {
	let running;
	const dir = join(
		workspace(t, () => running?.close()),
		"data",
	);
	const home = { url: "" };
	home.start = async () => {
		running = await startHomes({ dir, port: 0 });
		home.url = running.url;
	};
	home.stop = () => running.close();
	await home.start();
	return { home, dir, clients: names.map((name) => client(home, name, registerDevice(dir, name))) };
}
/** 建立通知连接，并收集收到的帧。 */
async function watch(home, first, options) {
	const socket = new WebSocket(`${home.url.replace("http", "ws")}/v1/watch`, options);
	const frames = [];
	const closed = once(socket, "close").then(([code]) => code);
	closed.catch(() => {});
	socket.on("message", (bytes) => frames.push(JSON.parse(bytes.toString())));
	await once(socket, "open");
	socket.send(typeof first === "string" ? first : JSON.stringify(first));
	return { socket, frames, closed };
}
async function until(check, message) {
	for (let i = 0; i < 200; i++) {
		if (await check()) return;
		await delay(20);
	}
	assert.fail(message);
}

test("只监听回环地址，拒绝无效凭据、浏览器来源和不支持的请求", async (t) => {
	const {
		home,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	assert.match(home.url, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.match(a.token, /^[\w-]{43}$/);
	assert.equal(
		(
			await client(
				home,
				"desk",
				b.token.replace(/^./, (c) => (c === "A" ? "B" : "A")),
			).call("/v1/devices")
		).status,
		401,
	);
	assert.equal((await a.call("/v1/devices", { headers: { authorization: "" } })).status, 401);
	assert.equal((await a.call(`/v1/devices?token=${a.token}`)).status, 400);
	for (const origin of ["https://example.com", "null", home.url])
		assert.equal((await a.call("/v1/devices", { headers: { origin } })).status, 403);
	assert.equal((await a.call("/v1/other")).status, 404);
	assert.equal((await a.call("/v1/courier", { method: "DELETE" })).status, 405);
	assert.equal((await a.call("/v1/devices", { method: "POST", body: "{}" })).status, 405);
	assert.deepEqual(
		(await b.call("/v1/devices")).body.map((d) => [d.device, d.online]),
		[
			["laptop", false],
			["desk", false],
		],
	);
	assert.equal((await a.call("/v1/devices")).body[0].device, "desk");
});

test("首次提交、重试和并发重试返回同一回执，键被占用时返回 409", async (t) => {
	const {
		home,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	const session = randomUUID();
	const first = await a.post("chronicle", "k", page(session));
	assert.deepEqual(first, { status: 200, body: { id: "desk/k", seq: first.body.seq, anchor: first.body.anchor } });
	assert.match(first.body.anchor, /^[a-f0-9]{32}$/);
	const { kind, conversation, messages } = page(session);
	assert.deepEqual(await a.post("chronicle", "k", { messages, conversation, session, kind }), first, "字段顺序不影响幂等");
	const conflict = await a.post("chronicle", "k", page(randomUUID()));
	assert.equal(conflict.status, 409);
	assert.equal(conflict.body.error, "conflict");
	const other = await b.post("chronicle", "k", page(randomUUID()));
	assert.equal(other.body.id, "laptop/k", "不同设备的键互不影响");
	assert.equal((await a.post("courier", "k", letter("laptop"))).body.id, "desk/k", "不同频道的键互不影响");
	const race = await Promise.all(Array.from({ length: 8 }, () => a.post("chronicle", "race", page(session))));
	assert.equal(new Set(race.map((r) => `${r.status}:${r.body.seq}`)).size, 1);
	await home.stop();
	await home.start();
	assert.deepEqual(await a.post("chronicle", "k", page(session)), first, "重启后仍可安全重试");
	const next = await a.post("chronicle", "after", page(session));
	assert.ok(next.body.seq > race[0].body.seq);
	assert.equal((await a.pull("chronicle")).items.length, 4);
});

test("拒绝错误结构、身份字段和超限内容，不写入任何记录", async (t) => {
	const {
		dir,
		clients: [a],
	} = await setup(t, "desk", "laptop");
	const session = randomUUID();
	const message = { entry: 1, at, role: "user", text: "虚构" };
	const bad = [
		["chronicle", page("bad")],
		["chronicle", page(session, [])],
		["chronicle", page(session, Array(65).fill(message))],
		["chronicle", page(session, [{ ...message, entry: 0 }])],
		["chronicle", page(session, [{ ...message, at: 253402300800000 }])],
		["chronicle", page(session, [{ ...message, role: "system" }])],
		["chronicle", page(session, [{ ...message, text: "a".repeat(131073) }])],
		["chronicle", page(session, [{ ...message, author: "x" }])],
		["chronicle", page(session, [message], { title: " \n" })],
		["chronicle", page(session, [message], { title: "a".repeat(1001) })],
		["chronicle", page(session, [message], { device: "laptop" })],
		["chronicle", null],
		["courier", letter("desk")],
		["courier", letter("../x")],
		["courier", letter("laptop", { from: "laptop" })],
		["courier", letter("laptop", { text: " " })],
		["courier", letter("laptop", { text: "a".repeat(6001) })],
		["courier", letter("laptop", { kind: "handoff" })],
		["courier", letter("laptop", { topic: `desk/${randomUUID()}` })],
		["courier", letter("laptop", { title: "演示" })],
		["courier", letter("laptop", { topic: "desk/x", title: "演示" })],
	];
	for (const [channel, data] of bad) {
		const { status, body } = await a.post(channel, randomUUID(), data);
		assert.equal(status, 400, JSON.stringify(data)?.slice(0, 200));
		assert.equal(body.error, "invalid");
	}
	for (const extra of [{ device: "laptop" }, { seq: 1 }, { id: "laptop/x" }])
		assert.equal((await a.post("chronicle", "k", page(session), extra)).status, 400);
	for (const key of ["", "a/b", "a".repeat(65), 1]) assert.equal((await a.post("chronicle", key, page(session))).status, 400);
	for (const body of ["{", Buffer.from([0x22, 0xff, 0x22]), " ".repeat(512 * 1024 + 1), "x".repeat(3 * 1024 * 1024)])
		assert.equal((await a.call("/v1/chronicle", { method: "POST", body })).status, 400);
	for (const query of ["after=-1", "after=x", "after=1&after=2", "after=9007199254740993", "before=1", ""])
		assert.equal((await a.call(`/v1/chronicle?${query}`)).status, 400, query);
	assert.equal((await a.call("/v1/chronicle?after=1")).status, 400, "没有历史时只能从 0 开始");
	assert.deepEqual(await a.knowing({ seq: 1, anchor: "0".repeat(32) }).call("/v1/chronicle?after=1"), {
		status: 409,
		body: { error: "history_changed" },
	});
	const anchor = "0".repeat(32);
	assert.equal((await a.knowing({ seq: 1, anchor }).call("/v1/chronicle?after=2")).status, 400, "游标超出水位");
	for (const value of [
		"",
		"00",
		"0:",
		"0, 0",
		"1",
		"x",
		`0:${anchor}`,
		"1:",
		`1:${"A".repeat(32)}`,
		`1:${anchor}0`,
		`9007199254740993:${anchor}`,
	]) {
		const headers = { "x-homes-checkpoint": value };
		const body = JSON.stringify({ key: "k", data: page(session) });
		for (const options of [{ headers }, { headers, method: "POST", body }])
			assert.equal((await a.call("/v1/chronicle", options)).body.error, "invalid", value);
	}
	assert.deepEqual(readSnapshot(dir), { chronicle: [], courier: [] });
	const large = await a.post(
		"chronicle",
		"large",
		page(session, [{ ...message, text: "汉".repeat(131072) }], { title: " 演示\n题名 " }),
	);
	assert.equal(large.status, 200, "单条最长的中文消息可以提交");
	assert.equal((await a.pull("chronicle")).items[0].data.title, "演示 题名");
});

test("分批续读不漏项，归档由各设备共享，信件只交给双方", async (t) => {
	const {
		clients: [a, b, c],
	} = await setup(t, "desk", "laptop", "tablet");
	const session = randomUUID();
	const text = "x".repeat(100_000);
	for (let i = 1; i <= 25; i++)
		assert.equal((await a.post("chronicle", `p${i}`, page(session, [{ entry: i, at, role: "user", text }]))).status, 200);
	const seen = [];
	let after = 0;
	let rounds = 0;
	for (;;) {
		const { items, through, more } = await c.pull("chronicle", after);
		assert.ok(items.every((item) => item.seq > after && item.seq <= through && item.device === "desk"));
		seen.push(...items.map((item) => item.key));
		after = through;
		rounds++;
		if (!more) break;
	}
	assert.ok(rounds > 1);
	assert.deepEqual(
		seen,
		Array.from({ length: 25 }, (_, i) => `p${i + 1}`),
	);
	const id = await a.send("mail", letter("laptop"));
	assert.equal((await b.step("received", id, "desk")).status, 200);
	for (const party of [a, b]) assert.equal((await party.pull("courier")).items.length, 2);
	const outside = await c.pull("courier", after);
	assert.deepEqual(outside.items, []);
	assert.ok(outside.through > after, "无权查看的更新只推进游标");
	assert.deepEqual((await c.pull("courier", outside.through)).items, []);
	await b.send("mail", letter("tablet"));
	assert.equal((await c.pull("courier", outside.through)).items[0].id, "laptop/mail");
});

/** 停止服务，用备份替换服务库后重新启动。 */
async function restore(home, dir, backup) {
	await home.stop();
	for (const name of readdirSync(dir)) rmSync(join(dir, name));
	copyFileSync(backup, join(dir, "homes-server.sqlite"));
	await home.start();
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
const changed = { status: 409, body: { error: "history_changed" } };

test("恢复旧库后，即使序号追平或超过，也拒绝见过后续历史的设备读写", async (t) => {
	const {
		home,
		dir,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	const [kept, forgotten] = [randomUUID(), randomUUID()];
	await a.post("chronicle", "secret", page(forgotten));
	const mail = await b.send("mail", letter("desk"));
	const early = await b.pull("chronicle");
	const backup = backUp(dir);
	for (let i = 1; i <= 3; i++) await a.post("chronicle", `after-${i}`, page(kept));
	const forget = { kind: "forget", session: forgotten };
	const { body: known } = await a.post("chronicle", "forget", forget);
	const reply = { kind: "step", at, to: "laptop", letter: mail, parent: mail, action: "reply", text: "收到" };
	await restore(home, dir, backup);

	const seen = a.knowing(known);
	const refused = async (stage) => {
		const before = readSnapshot(dir);
		for (const channel of ["chronicle", "courier"])
			for (const after of [0, early.through, known.seq])
				assert.deepEqual(await seen.call(`/v1/${channel}?after=${after}`), changed, `${stage} ${channel} ${after}`);
		for (const [channel, key, data] of [
			["chronicle", "new", page(kept)],
			["chronicle", "secret", page(forgotten)],
			["chronicle", "after-1", page(kept)],
			["chronicle", "forget", forget],
			["courier", "reply", reply],
			// 原信只存在于恢复前的库中时，不能返回 403 使客户端丢弃待发内容。
			["courier", "lost", { ...reply, letter: "laptop/lost", parent: "laptop/lost" }],
		])
			assert.deepEqual(await seen.post(channel, key, data), changed, `${stage} ${key}`);
		assert.deepEqual(readSnapshot(dir), before, "被拒绝的请求不能写入");
	};
	await refused("序号落后");
	const other = b.knowing({ seq: early.through, anchor: early.anchor });
	let last = 0;
	while (last < known.seq + 3) {
		const { status, body } = await other.post("chronicle", `lap-${last}`, page(randomUUID()));
		assert.equal(status, 200, "只见过共同历史的设备可以继续");
		last = body.seq;
		if (last === known.seq) await refused("序号追平");
	}
	await refused("序号超过");
	assert.equal((await other.call(`/v1/chronicle?after=${early.through}`)).body.items.length, last - early.through);
	await home.stop();
	await home.start();
	await refused("再次重启");
	assert.equal((await client(home, "desk", "x".repeat(43), known).call("/v1/chronicle")).status, 401);
});

test("恢复旧库后按原顺序重放相同内容，仍能识别为另一段历史", async (t) => {
	const {
		home,
		dir,
		clients: [a],
	} = await setup(t, "desk");
	const backup = backUp(dir);
	const data = page(randomUUID());
	const { body: first } = await a.post("chronicle", "same", data);
	await restore(home, dir, backup);
	const { body: second } = await a.post("chronicle", "same", data);
	assert.equal(second.seq, first.seq);
	assert.notEqual(second.anchor, first.anchor);
	assert.deepEqual(await a.knowing(first).call("/v1/chronicle"), changed);
	assert.equal((await a.knowing(second).call("/v1/chronicle")).status, 200);
});

test("水位在重试、重启和禁录后保持不变，也不透露其他设备的事件", async (t) => {
	const {
		home,
		clients: [a, b, c],
	} = await setup(t, "desk", "laptop", "tablet");
	assert.deepEqual(await c.pull("courier"), { items: [], through: 0, anchor: "", more: false });
	const session = randomUUID();
	const text = "x".repeat(100_000);
	const receipts = [];
	for (let i = 1; i <= 15; i++)
		receipts.push((await a.post("chronicle", `p${i}`, page(session, [{ entry: i, at, role: "user", text }]))).body);
	const first = await c.pull("chronicle");
	assert.ok(first.more);
	assert.equal(first.anchor, receipts.find(({ seq }) => seq === first.through).anchor, "分页水位对应本页末尾");
	const data = letter("laptop");
	const { body: mail } = await a.post("courier", "private-key", data);
	const outside = await c.call("/v1/courier?after=0");
	assert.deepEqual(outside.body, { items: [], through: mail.seq, anchor: mail.anchor, more: false });
	assert.ok(!/desk|private/.test(JSON.stringify(outside.body)));
	assert.equal(new Set([...receipts, mail].map(({ anchor }) => anchor)).size, 16);

	const check = async () => {
		for (const receipt of [receipts[0], receipts[14], mail])
			for (const party of [a, b, c]) {
				const { status } = await party.knowing(receipt).call(`/v1/chronicle?after=${receipts[0].seq}`);
				assert.equal(status, 200, "水位可以大于已读游标");
			}
		assert.deepEqual((await a.knowing(mail).post("courier", "private-key", data)).body, mail);
		assert.equal((await a.knowing(receipts[0]).call(`/v1/chronicle?after=${mail.seq}`)).status, 400, "游标不能超出水位");
	};
	await check();
	assert.deepEqual((await a.post("chronicle", "p1", page(session, [{ entry: 1, at, role: "user", text }]))).body, receipts[0]);
	const { body: forget } = await a.knowing(mail).post("chronicle", "forget", { kind: "forget", session });
	await check();
	await home.stop();
	await home.start();
	await check();
	assert.deepEqual((await a.knowing(receipts[14]).post("chronicle", "forget", { kind: "forget", session })).body, forget);
	assert.deepEqual((await a.knowing(receipts[14]).post("chronicle", "p1", page(session))).body, { error: "forgotten" });
	const rest = await c.pull("chronicle", first.through);
	assert.deepEqual(
		rest.items.map(({ id }) => id),
		["desk/forget"],
	);
	assert.equal(rest.anchor, forget.anchor);
});

test("缺少水位的读写一律拒绝，不写入也不影响后续重试", async (t) => {
	const {
		home,
		dir,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	const session = randomUUID();
	await a.post("chronicle", "p", page(session));
	const mail = await b.send("mail", letter("desk"));
	const reply = { kind: "step", at, to: "laptop", letter: mail, parent: mail, action: "reply", text: "收到" };
	const live = await watch(home, { channel: "chronicle", token: b.token });
	await until(() => live.frames.length === 1, "应已认证");
	const before = readSnapshot(dir);
	const bare = a.knowing(null);
	const missing = { status: 428, body: { error: "checkpoint_required" } };
	const submissions = [
		["chronicle", "new", page(session)],
		["chronicle", "forget", { kind: "forget", session }],
		["courier", "reply", reply],
		["courier", "new", letter("laptop")],
	];
	for (const channel of ["chronicle", "courier"])
		for (const query of ["", "?after=0", "?after=1", "?after=99", "?after=x"])
			assert.deepEqual(await bare.call(`/v1/${channel}${query}`), missing);
	for (const [channel, key, data] of [...submissions, ["chronicle", "p", page(session)]])
		assert.deepEqual(await bare.post(channel, key, data), missing);
	for (const body of ["{", "x".repeat(600 * 1024)])
		assert.deepEqual(await bare.call("/v1/chronicle", { method: "POST", body }), missing, "先于正文校验");
	assert.equal((await client(home, "desk", "x".repeat(43), null).call("/v1/chronicle")).status, 401, "未认证时仍返回 401");
	assert.equal((await bare.call("/v1/devices")).status, 200);
	assert.deepEqual(readSnapshot(dir), before);
	assert.equal(live.frames.length, 1, "被拒绝的提交不发通知");
	for (const [channel, key, data] of submissions) assert.equal((await a.post(channel, key, data)).status, 200, key);
	live.socket.close();
});

test("系统分配到 fetch 禁用的端口时换一个", async (t) => {
	const dir = join(workspace(t), "data");
	const token = registerDevice(dir, "desk");
	const { address } = Server.prototype;
	const blocked = [6000, 10080];
	const ports = t.mock.method(Server.prototype, "address", function () {
		return { ...address.call(this), ...(blocked.length ? { port: blocked.shift() } : {}) };
	});
	const homes = await startHomes({ dir, port: 0 });
	try {
		assert.equal(ports.mock.callCount(), 3);
		assert.equal((await client(homes, "desk", token).call("/v1/devices")).status, 200);
	} finally {
		await homes.close();
	}
});

test("拒绝打开没有水位的旧版数据库，保留原有数据", async (t) => {
	const dir = workspace(t);
	const file = join(dir, "homes-server.sqlite");
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE updates (seq INTEGER PRIMARY KEY,data TEXT); INSERT INTO updates VALUES (1,'虚构'); PRAGMA user_version=1");
	db.close();
	await assert.rejects(startHomes({ dir, port: 0 }), /版本不受支持/);
	assert.throws(() => registerDevice(dir, "desk"), /版本不受支持/);
	assert.throws(() => readSnapshot(dir), /版本不受支持/);
	const after = new DatabaseSync(file, { readOnly: true });
	try {
		assert.equal(after.prepare("SELECT data FROM updates").get().data, "虚构");
		assert.equal(after.prepare("PRAGMA user_version").get().user_version, 1);
	} finally {
		after.close();
	}
});

test("永久禁录清除已有归档，拒绝新旧页面，重试禁录仍成功", async (t) => {
	const {
		home,
		dir,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	const session = randomUUID();
	const marker = `虚构标记${randomUUID()}`;
	const secret = page(session, [{ entry: 1, at, role: "user", text: marker }], { title: marker });
	await a.post("chronicle", "old", secret);
	await b.post("chronicle", "same", page(session));
	const forgotten = await a.post("chronicle", "forget", { kind: "forget", session });
	assert.equal(forgotten.status, 200);
	const check = async () => {
		assert.deepEqual(await a.post("chronicle", "forget", { kind: "forget", session }), forgotten);
		for (const [key, data] of [
			["old", secret],
			["new", page(session)],
			["forget", page(session)],
		])
			assert.deepEqual(await a.post("chronicle", key, data), { status: 409, body: { error: "forgotten" } });
		assert.equal((await a.post("chronicle", "old", page(randomUUID()))).body.error, "conflict", "清除后的键不能改作他用");
		assert.deepEqual(
			(await b.pull("chronicle")).items.map((item) => item.id),
			["laptop/same", "desk/forget"],
			"只禁录本设备的会话",
		);
		assert.deepEqual(
			readSnapshot(dir).chronicle.map((item) => item.id),
			["laptop/same", "desk/forget"],
		);
	};
	await check();
	assert.equal((await a.post("chronicle", "again", { kind: "forget", session })).status, 200, "换键重复禁录也成功");
	await home.stop();
	for (const name of readdirSync(dir)) assert.ok(!readFileSync(join(dir, name)).includes(marker), `${name} 不应残留禁录正文`);
	await home.start();
	assert.equal((await a.post("chronicle", "new", page(session))).body.error, "forgotten");
	revokeDevice(dir, "desk");
	const renewed = client(home, "desk", registerDevice(dir, "desk"));
	assert.equal((await renewed.post("chronicle", "new", page(session))).body.error, "forgotten", "更换令牌后仍禁录");
});

test("禁录后立即清除 WAL 中的正文；读取方占用时稍后重试", async (t) => {
	const {
		dir,
		clients: [a],
	} = await setup(t, "desk");
	const session = randomUUID();
	const marker = `marker-${randomUUID()}`;
	const residue = () => readdirSync(dir).some((name) => !name.endsWith("-shm") && readFileSync(join(dir, name)).includes(marker));
	await a.post("chronicle", "old", page(session, [{ entry: 1, at, role: "user", text: marker }]));
	assert.ok(residue());
	const reader = new DatabaseSync(join(dir, "homes-server.sqlite"), { readOnly: true });
	try {
		reader.exec("BEGIN");
		reader.prepare("SELECT count(*) FROM updates").get();
		assert.equal((await a.post("chronicle", "forget", { kind: "forget", session })).status, 200);
	} finally {
		reader.close();
	}
	await until(() => !residue(), "禁录正文仍在磁盘上");
});

test("主题只允许发起设备和受邀设备续发", async (t) => {
	const {
		clients: [a, b, c],
	} = await setup(t, "desk", "laptop", "tablet");
	const topic = `desk/${randomUUID()}`;
	const topical = (to) => letter(to, { topic, title: "同名任务" });
	assert.equal((await b.post("courier", "early", topical("desk"))).status, 403, "不能替发起设备创建主题");
	await a.send("one", topical("laptop"));
	assert.equal((await c.post("courier", "guess", topical("laptop"))).status, 403, "知道主题编号不等于加入");
	await c.send("same-title", letter("laptop", { topic: `tablet/${randomUUID()}`, title: "同名任务" }));
	assert.equal((await c.post("courier", "guess", topical("laptop"))).status, 403, "同名主题不能互通");
	await b.send("invite", topical("tablet"));
	await c.send("joined", topical("desk"));
	assert.ok(!(await c.pull("courier")).items.some((item) => item.id === "desk/one"), "受邀设备看不到他人之间的来信");
	assert.equal((await a.post("courier", "ghost", letter("phone"))).status, 403);
});

test("交接步骤核对双方、顺序和引用", async (t) => {
	const {
		clients: [a, b, c],
	} = await setup(t, "desk", "laptop", "tablet");
	const id = await a.send("handoff", letter("laptop", { kind: "handoff", checklist }));
	const status = async (result) => (await result).status;
	assert.equal(await status(c.step("ready", id, "desk")), 403, "第三台设备不能插手");
	assert.deepEqual(await c.step("ready", id, "desk"), await c.step("ready", "desk/none", "desk"), "不透露信件是否存在");
	assert.equal(await status(a.step("ready", id, "laptop")), 403, "发起方不能替对方确认");
	assert.equal(await status(b.step("release", id, "desk")), 403);
	assert.equal(await status(b.step("ready", id, "tablet")), 403, "不能把步骤发给他人");
	assert.equal(await status(b.step("ready", id, "desk", id, { checklist: undefined })), 400);
	assert.equal(await status(b.step("reply", id, "desk")), 409, "交接不能用回信结束");
	assert.equal(await status(a.step("release", id, "laptop")), 409);
	assert.equal(await status(b.step("received", id, "desk")), 200);
	assert.equal(await status(b.step("received", id, "desk")), 409);
	const ready = await b.step("ready", id, "desk");
	assert.equal(ready.status, 200);
	assert.equal(await status(b.step("decline", id, "desk")), 409);
	assert.equal(await status(b.step("take", id, "desk", ready.body.id)), 409, "放行前不能接管");
	assert.equal(await status(a.step("release", id, "laptop", id)), 409, "放行必须引用就绪确认");
	const release = await a.step("release", id, "laptop", ready.body.id);
	assert.equal(release.status, 200);
	assert.equal(await status(a.step("cancel", id, "laptop")), 409, "放行后不能取消");
	assert.equal(await status(b.step("take", id, "desk", ready.body.id)), 409);
	const results = await Promise.all(["take", "return"].map((action) => status(b.step(action, id, "desk", release.body.id))));
	assert.deepEqual(results.sort(), [200, 409], "接管与退回只能成立一个");

	const cancelled = await a.send("cancelled", letter("laptop", { kind: "handoff", checklist }));
	assert.equal(await status(a.step("cancel", cancelled, "laptop")), 200);
	assert.equal(await status(b.step("ready", cancelled, "desk")), 409);
	assert.equal(await status(b.step("received", cancelled, "desk")), 200, "回执可以晚到");
	const plain = await a.send("plain", letter("laptop"));
	assert.equal(await status(b.step("ready", plain, "desk")), 409);
	const reply = { kind: "step", at, to: "desk", letter: plain, parent: plain, action: "reply", text: "收到" };
	const first = await b.post("courier", "reply", reply);
	assert.equal(first.status, 200);
	assert.deepEqual(await b.post("courier", "reply", reply), first, "状态推进后重试仍返回原回执");
	assert.equal(await status(b.step("decline", plain, "desk")), 409);
});

test("通知按频道和收件范围发送，断线期间的更新可以补读", async (t) => {
	const {
		home,
		clients: [a, b, c],
	} = await setup(t, "desk", "laptop", "tablet");
	const mail = await Promise.all([a, b, c].map(({ token }) => watch(home, { channel: "courier", token })));
	const archive = await watch(home, { channel: "chronicle", token: c.token });
	const all = [...mail, archive];
	await until(() => all.every(({ frames }) => frames.length === 1), "认证后应立即通知");
	assert.deepEqual(mail[0].frames[0], { channel: "courier" });
	assert.deepEqual(
		(await b.call("/v1/devices")).body.map((d) => [d.device, d.online]),
		[
			["laptop", true],
			["desk", true],
			["tablet", true],
		],
	);
	await a.send("one", letter("laptop"));
	await until(() => mail[0].frames.length === 2 && mail[1].frames.length === 2, "双方都应收到通知");
	await a.send("one", letter("laptop"));
	await a.post("chronicle", "p", page(randomUUID()));
	await until(() => archive.frames.length === 2, "归档更新应通知第三台设备");
	assert.deepEqual(archive.frames[1], { channel: "chronicle" });
	assert.deepEqual(
		mail.map(({ frames }) => frames.length),
		[2, 2, 1],
		"第三台设备不知道有来信，重试不重复通知",
	);

	const { through } = await b.pull("courier");
	mail[1].socket.close();
	await until(async () => !(await b.call("/v1/devices")).body[0].online, "断线后应显示离线");
	const [self] = (await b.call("/v1/devices")).body;
	assert.ok(Math.abs(Date.now() - self.lastSeen) < 10_000);
	await a.send("two", letter("laptop"));
	const port = Number(new URL(home.url).port);
	await home.stop();
	await Promise.all([mail[0].closed, mail[2].closed, archive.closed]);
	await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/devices`));
	await home.start();
	const again = await watch(home, { channel: "courier", token: b.token });
	await until(() => again.frames.length === 1, "重连后应立即通知");
	assert.deepEqual(
		(await b.pull("courier", through)).items.map((item) => item.id),
		["desk/two"],
	);
	again.socket.close();
});

test("带着在线连接多次停止和重启，不报错，也保留最后在线时间", async (t) => {
	const errors = t.mock.method(console, "error", () => {});
	const {
		home,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	for (let i = 0; i < 5; i++) {
		const live = await Promise.all(
			["chronicle", "courier"].flatMap((channel) => [a, b].map(({ token }) => watch(home, { channel, token }))),
		);
		await until(() => live.every(({ frames }) => frames.length === 1), "应已认证");
		await home.stop();
		await Promise.all(live.map(({ closed }) => closed));
		// 服务端的关闭事件可能晚于客户端。
		await delay(50);
		await home.start();
		const other = (await a.call("/v1/devices")).body[1];
		assert.equal(other.online, false);
		assert.ok(Math.abs(Date.now() - other.lastSeen) < 10_000);
	}
	assert.deepEqual(
		errors.mock.calls.map((call) => call.arguments),
		[],
	);
});

test("拒绝无效的通知连接，超时未认证则断开", async (t) => {
	const {
		home,
		clients: [a],
	} = await setup(t, "desk");
	const { token } = a;
	for (const first of [
		"{",
		"null",
		{ channel: "courier" },
		{ channel: "other", token },
		{ channel: "courier", token: "x".repeat(43) },
	]) {
		const { closed, frames } = await watch(home, first);
		assert.equal(await closed, 1008);
		assert.deepEqual(frames, []);
	}
	assert.notEqual(await (await watch(home, "x".repeat(4096))).closed, 1000);
	const url = `${home.url.replace("http", "ws")}/v1/watch`;
	for (const [target, options, code] of [
		[url, { origin: "https://example.com" }, 403],
		[`${url}?token=x`, {}, 404],
	]) {
		const socket = new WebSocket(target, options);
		const [error] = await once(socket, "error");
		assert.match(error.message, new RegExp(String(code)));
	}
	const silent = new WebSocket(url);
	const started = Date.now();
	await once(silent, "close");
	assert.ok(Date.now() - started >= 4000);
	assert.equal((await a.call("/v1/devices")).body[0].online, false);
});

test("撤销立即生效，历史保留，换发的令牌不恢复旧连接", async (t) => {
	const {
		home,
		dir,
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	await b.post("chronicle", "history", page(randomUUID()));
	const id = await b.send("mail", letter("desk"));
	const waiting = await b.send("reply-me", letter("desk"));
	const live = await watch(home, { channel: "courier", token: b.token });
	await until(() => live.frames.length === 1, "应已认证");

	// 请求头已通过认证、正文尚未传完时撤销设备。
	const upload = request(`${home.url}/v1/chronicle`, {
		method: "POST",
		headers: { authorization: `Bearer ${b.token}`, "x-homes-checkpoint": "0" },
	});
	const answered = once(upload, "response");
	const body = JSON.stringify({ key: "late", data: page(randomUUID()) });
	upload.write(body.slice(0, 20));
	await delay(200);
	revokeDevice(dir, "laptop");
	upload.end(body.slice(20));
	const [response] = await answered;
	response.resume();
	assert.equal(response.statusCode, 401);

	assert.equal((await b.call("/v1/devices")).status, 401);
	assert.equal((await b.post("courier", "x", letter("desk"))).status, 401);
	assert.equal(await live.closed, 1008);
	assert.equal(live.frames.length, 1);
	assert.deepEqual(
		(await a.call("/v1/devices")).body.map((d) => d.device),
		["desk"],
	);
	assert.equal((await a.post("courier", "x", letter("laptop"))).status, 403);
	assert.equal((await a.step("received", id, "laptop")).status, 200, "回执不受对方撤销影响");
	assert.equal((await a.step("reply", waiting, "laptop")).status, 403);
	assert.equal((await a.pull("chronicle")).items.length, 1);
	assert.equal(readSnapshot(dir).chronicle.length, 1);
	revokeDevice(dir, "laptop");
	assert.throws(() => revokeDevice(dir, "phone"), /找不到/);
	assert.throws(() => registerDevice(dir, "desk"), /已登记/);
	assert.throws(() => registerDevice(dir, "Desk"), /设备名/);
	const renewed = client(home, "laptop", registerDevice(dir, "laptop"));
	assert.equal((await b.call("/v1/devices")).status, 401);
	assert.equal((await renewed.call("/v1/devices")).body[0].device, "laptop");
});

test("快照只读且不含凭据，服务停止后也能读取", async (t) => {
	const {
		home,
		dir,
		clients: [a],
	} = await setup(t, "desk", "laptop");
	await a.post("chronicle", "p", page(randomUUID(), undefined, { title: "演示" }));
	await a.send("m", letter("laptop"));
	const snapshot = readSnapshot(dir);
	assert.deepEqual(snapshot.chronicle, (await a.pull("chronicle")).items);
	assert.deepEqual(snapshot.courier, (await a.pull("courier")).items);
	assert.deepEqual(Object.keys(snapshot.courier[0]).sort(), ["data", "device", "id", "key", "seq"]);
	await home.stop();
	assert.deepEqual(readSnapshot(dir), snapshot);
	for (const name of readdirSync(dir)) assert.ok(!readFileSync(join(dir, name)).includes(a.token));
	assert.throws(() => readSnapshot(join(dir, "none")), /找不到/);
	await home.start();
});

test("数据库被占用时返回 503 和原水位，日志不含内容，恢复后可以重试", async (t) => {
	const logs = t.mock.method(console, "error", () => {});
	const {
		dir,
		clients: [a],
	} = await setup(t, "desk");
	const { body: known } = await a.post("chronicle", "first", page(randomUUID()));
	const data = page(randomUUID());
	const holder = new DatabaseSync(join(dir, "homes-server.sqlite"));
	try {
		holder.exec("BEGIN IMMEDIATE");
		const { status, body } = await a.knowing(known).post("chronicle", "busy", data);
		assert.equal(status, 503);
		assert.equal(body.error, "unavailable");
	} finally {
		holder.close();
	}
	assert.deepEqual(
		logs.mock.calls.map((call) => call.arguments),
		[["Homes 处理请求失败：ERR_SQLITE_ERROR 5"]],
	);
	assert.equal((await a.knowing(known).post("chronicle", "busy", data)).status, 200);
});

test("超出速率返回 429，其他设备不受影响", async (t) => {
	const {
		clients: [a, b],
	} = await setup(t, "desk", "laptop");
	const statuses = [];
	for (let i = 0; i < 40; i++)
		statuses.push(...(await Promise.all(Array.from({ length: 50 }, () => a.call("/v1/chronicle").then((r) => r.status)))));
	assert.deepEqual([...new Set(statuses)].sort(), [200, 429]);
	assert.equal((await b.call("/v1/devices")).status, 200);
});

test("命令行可启动服务、登记和撤销设备，输出不含凭据或内容", async (t) => {
	let kill;
	const base = workspace(t, () => kill?.());
	const dir = join(base, "data");
	const output = join(base, "desk.token");
	const run = async (...args) => {
		const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let text = "";
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (chunk) => {
				text += chunk;
			});
		const [code] = await once(child, "close");
		return { code, text };
	};
	const added = await run("add", dir, "desk", output);
	assert.equal(added.code, 0, added.text);
	const token = readFileSync(output, "utf8");
	assert.match(token, /^[\w-]{43}$/);
	assert.ok(!added.text.includes(token));
	if (process.platform !== "win32") assert.equal(statSync(output).mode & 0o777, 0o600);
	writeFileSync(join(base, "taken"), "原内容");
	assert.equal((await run("add", dir, "laptop", join(base, "taken"))).code, 1);
	assert.equal(readFileSync(join(base, "taken"), "utf8"), "原内容");
	assert.equal((await run("add", dir, "desk", join(base, "twice"))).code, 1);
	assert.ok(!readdirSync(base).includes("twice"));
	for (const args of [[], ["serve"], ["serve", dir, "x"], ["revoke", dir, "phone"]]) assert.equal((await run(...args)).code, 1);

	const child = spawn(process.execPath, [script, "serve", dir, "0"], { stdio: ["ignore", "pipe", "pipe"] });
	const exited = once(child, "close");
	kill = () => {
		child.kill("SIGKILL");
		return exited;
	};
	let log = "";
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (chunk) => {
			log += chunk;
		});
	await until(() => log.includes("http://"), "服务应输出地址");
	const home = { url: /http:\/\/\S+/.exec(log)[0] };
	const desk = client(home, "desk", token);
	const live = await watch(home, { channel: "chronicle", token });
	const marker = `虚构标记${randomUUID()}`;
	const body = page(randomUUID(), [{ entry: 1, at, role: "user", text: marker }], { title: marker });
	assert.equal((await desk.post("chronicle", "p", body)).status, 200);
	assert.equal((await desk.call("/v1/chronicle", { method: "POST", body: `{${marker}` })).status, 400);
	const raw = connect(Number(new URL(home.url).port), "127.0.0.1");
	raw.on("error", () => {});
	raw.end(`BAD ${marker}\r\n\r\n`);
	await once(raw.resume(), "close");
	assert.equal((await run("revoke", dir, "desk")).code, 0);
	assert.equal(await live.closed, 1008, "另一个进程撤销后断开连接");
	assert.equal((await desk.call("/v1/devices")).status, 401);
	assert.equal(log.trim().split("\n").length, 1, log);
	child.kill("SIGKILL");
	await exited;
	assert.equal(readSnapshot(dir).chronicle[0].data.title, marker, "进程被强制结束后已确认的数据仍在");
});
