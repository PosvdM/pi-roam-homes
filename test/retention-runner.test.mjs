// 永久收录的本机调度：真实的归档数据库，宿主和永久记录通道为替身，时钟由测试控制。末尾的用例使用真实 Roam。
import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { constant, defineFacet, PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, testServer } from "@earendil-works/pi-roam/v1/testing";
import { Library } from "../packages/chronicle/library.ts";
import { RetentionRunner, retentionSessions } from "../packages/chronicle/retention-runner.ts";
import { Codec, identity } from "../packages/core/device.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { ctx, eventually } from "./roam.mjs";

const DAY = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const day = (n) => start + n * DAY;
const id = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const me = "owner";
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

/** 宿主替身。`sessions` 的值表示是否已归档，彻底删除的会话不在其中。 */
function roam(box) {
	const fake = {
		sessions: new Map(),
		alive: new Set(),
		/** 工作进程读取后不退出。 */
		stay: false,
		shared: new Set(),
		collected: [],
		/** 各次读取是否要求工作进程空闲后退出。 */
		releases: [],
		failing: new Set(),
		asked: 0,
		down: false,
		restoring: false,
		members: 1,
		most: 0,
		/** 查询期间执行，用于改变其他状态。 */
		during: () => {},
		async archived(sessions) {
			fake.asked++;
			if (fake.down) throw new Error("宿主未就绪");
			if (fake.restoring) return undefined;
			const found = new Map(sessions.filter((s) => fake.sessions.has(s)).map((s) => [s, fake.sessions.get(s)]));
			await fake.during();
			return found;
		},
		single: async () => fake.members === 1,
		personal: async (s) => fake.members === 1 && !fake.shared.has(s),
		running: async () => new Set(fake.alive),
		async collect(s, release, context) {
			assert.equal(fake.sessions.get(s), false, "不得启动已归档或不存在的会话");
			fake.collected.push(s);
			fake.releases.push(release);
			fake.alive.add(s);
			fake.most = Math.max(fake.most, fake.alive.size);
			if (release && !fake.stay) setTimeout(() => fake.alive.delete(s), 20);
			if (fake.failing.has(s)) throw new Error("失败");
			if (fake.gate)
				await new Promise((_, reject) =>
					context.abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
				);
			box.survey(s);
			return true;
		},
	};
	return fake;
}
/** 永久记录通道的替身。 */
function channel() {
	const link = {
		online: true,
		states: new Map(),
		kept: [],
		ready: () => link.online,
		state: (device, session) => {
			assert.equal(device, "desk");
			return link.states.get(session) ?? "unknown";
		},
		keep(session) {
			link.kept.push(session);
			if (link.online) link.states.set(session, "pending");
		},
	};
	return link;
}

async function desk(t, { homes = true } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "retention-runner-"));
	// 端口 9 没有服务，归档只保存在本机。
	const token = Buffer.alloc(32, 1).toString("base64url");
	if (homes) configureHub(dir, { url: "http://127.0.0.1:9", device: "desk", token });
	const codec = new Codec("chronicle", identity("desk"));
	const box = { now: day(0), library: undefined, runner: undefined, link: homes ? channel() : undefined };
	box.open = async () => {
		await box.close();
		const source = homes ? openHub("chronicle", dir) : { dir, codec, remote: {} };
		box.library = new Library(source, { now: () => box.now });
		if (homes) await box.library.start();
		else await box.library.journal.start(0);
	};
	box.close = async () => {
		await box.runner?.stop();
		box.runner = undefined;
		await box.library?.close();
		box.library = undefined;
	};
	box.run = () => {
		const runtime = () => assert.fail("不应读取宿主");
		box.runner = new RetentionRunner({ library: box.library, link: box.link, runtime, ctx, sessions: box.roam });
		return box.runner;
	};
	box.roam = roam(box);
	/** 收录会话 n 在第 `at` 天的一条消息。默认同时完成首次扫描。 */
	box.say = (n, at, { entry = 1, scan = true } = {}) => {
		const session = id(n);
		box.now = Math.max(box.now, day(at));
		if (!box.roam.sessions.has(session)) box.roam.sessions.set(session, false);
		const after = box.library.cursor(session, "1", true);
		const messages = [{ entry, role: "user", at: day(at), text: `虚构灯塔 ${n}`, author: me }];
		assert.equal(box.library.append(session, { conversation: "1", after, through: entry, messages }, me), entry);
		if (scan) box.survey(session);
		return session;
	};
	/** 读取活动时间，以收录的消息为准。 */
	box.survey = (session) => {
		const from = box.library.surveyFrom(session, true);
		if (from === null) return;
		const { messages } = box.library.messages({ device: "desk", session, direction: "newer", limit: 50 });
		const fresh = messages.filter(({ entry }) => entry > from.after);
		const at = fresh.at(-1)?.at;
		const activity = at === undefined ? null : { first: at, last: at, gap: 0 };
		const through = Math.max(from.after, ...messages.map(({ entry }) => entry));
		assert.equal(box.library.surveyed(session, { ...from, through, activity }, true), true);
	};
	/** 把单调时钟拨快，用于越过重试间隔。定时器仍按真实时间触发。 */
	const monotonic = performance.now.bind(performance);
	let ahead = 0;
	box.skip = (ms) => {
		if (ahead === 0) t.mock.method(performance, "now", () => monotonic() + ahead);
		ahead += ms;
	};
	/** 唤醒一次，并返回其后一段时间内查询宿主的次数。 */
	box.queries = async (ms = 600) => {
		box.runner.wake();
		const { asked } = box.roam;
		await new Promise((resolve) => setTimeout(resolve, ms));
		return box.roam.asked - asked;
	};
	/** 查到收到通知的会话仍存在后，越过确认所需的时间。 */
	box.confirm = async () => {
		const { asked } = box.roam;
		box.runner.wake();
		await eventually(() => box.roam.asked > asked);
		await settle();
		box.skip(601_000);
		box.runner.wake();
	};
	box.entry = (n) => box.library.retention.entry(id(n));
	box.phase = (n) => box.library.retention.entry(id(n))?.phase;
	/** 模拟本机状态丢失。 */
	box.lose = async () => {
		await box.close();
		const db = new DatabaseSync(join(dir, homes ? "homes.sqlite" : "local.sqlite"));
		db.exec("DELETE FROM retention");
		db.close();
		await box.open();
	};
	t.after(async () => {
		await box.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	await box.open();
	box.library.setDefaults({ archive: true, read: false });
	return box;
}

test("只为到期且未归档的会话读取活动时间，确认后转为永久并提交，服务端确认后不再重复", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2, 3, 4, 6]) box.say(n, 0);
	box.say(5, 10);
	box.roam.sessions.set(id(2), true);
	box.roam.sessions.delete(id(3));
	box.roam.shared.add(id(4));
	box.library.grant({ session: id(6), archive: "off", read: false });
	box.now = day(14);
	const runner = box.run();
	await eventually(() => box.link.kept.length > 0);
	assert.equal(box.phase(1), "permanent");
	assert.deepEqual(box.roam.collected, [id(1)]);
	assert.deepEqual([2, 3, 4, 5, 6].map(box.phase), Array(5).fill("active"));
	assert.equal(runner.waiting, 2);
	assert.equal(runner.pending, 0);
	assert.equal(runner.problem, "");
	// 服务端确认之前保留待提交的操作。
	assert.equal(box.library.retention.entry(id(1)).action, "keep");
	box.link.states.set(id(1), "confirmed");
	runner.wake();
	await eventually(() => box.library.retention.entry(id(1)).action === "none");
	const { asked } = box.roam;
	await settle();
	assert.equal(box.roam.asked, asked, "没有新的事项时不再检查");
	for (let i = 0; i < 3; i++) {
		runner.wake();
		await settle();
	}
	assert.deepEqual(box.link.kept, [id(1)]);
	assert.deepEqual(box.roam.collected, [id(1)]);
	// 归档的会话恢复后继续。
	box.roam.sessions.set(id(2), false);
	runner.wake();
	await eventually(() => box.phase(2) === "permanent");
	assert.equal(box.roam.collected.length, 2);
});

test("升级前已有档案的会话逐个完成首次读取，工作进程数有上限，原会话不存在时不推断为删除", async (t) => {
	const box = await desk(t);
	for (let n = 1; n <= 4; n++) box.say(n, n === 1 ? 0 : 19, { scan: false });
	box.roam.sessions.delete(id(4));
	box.now = day(20);
	// 补录期间不另外启动工作进程。
	box.library.progress.running = true;
	const runner = box.run();
	await settle();
	assert.deepEqual(box.roam.collected, []);
	box.library.progress.running = false;
	await eventually(() => box.roam.collected.length === 3);
	await eventually(() => box.phase(1) === "permanent");
	assert.ok(box.roam.most <= 2);
	assert.deepEqual([box.phase(2), box.phase(3), box.phase(4)], ["active", "active", "active"]);
	assert.equal(box.library.retention.entry(id(4)).scanned, false);
	assert.equal(runner.waiting, 1);
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 4);
	runner.wake();
	await settle();
	assert.equal(box.roam.collected.length, 3);
});

test("读取失败的会话稍后重试，不影响其他会话，也不在每次检查时重新启动", async (t) => {
	t.mock.method(console, "error", () => {});
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.roam.failing.add(id(1));
	box.now = day(14);
	const runner = box.run();
	await eventually(() => box.phase(2) === "permanent");
	assert.match(runner.problem, /活动时间/);
	runner.wake();
	await settle();
	assert.deepEqual(box.roam.collected, [id(1), id(2)]);
	assert.equal(box.phase(1), "active");
});

test("重试时间已过的会话归档后不再连续检查，恢复后立即读取", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const box = await desk(t);
	box.say(1, 0);
	box.roam.failing.add(id(1));
	box.now = day(14);
	const runner = box.run();
	await eventually(() => /活动时间/.test(runner.problem));
	const reports = logged.mock.callCount();
	box.roam.sessions.set(id(1), true);
	box.skip(61_000);
	assert.ok((await box.queries()) <= 2);
	assert.equal(runner.problem, "");
	assert.equal(runner.waiting, 1);
	assert.equal(logged.mock.callCount(), reports);
	// 原会话不存在但没有删除通知时也一样。
	box.roam.sessions.delete(id(1));
	assert.ok((await box.queries()) <= 2);
	box.roam.failing.clear();
	box.roam.sessions.set(id(1), false);
	runner.wake();
	await eventually(() => box.phase(1) === "permanent");
	assert.equal(box.roam.collected.length, 2);
});

test("重试时间已过时遇到补录或工作进程名额已满，不连续检查，条件满足后继续", async (t) => {
	t.mock.method(console, "error", () => {});
	const box = await desk(t);
	for (const n of [1, 2, 3]) box.say(n, 0);
	box.roam.failing.add(id(1));
	box.now = day(14) - 1;
	box.run();
	await settle();
	for (const n of [2, 3]) box.roam.sessions.set(id(n), true);
	box.now = day(14);
	box.runner.wake();
	await eventually(() => box.roam.collected.length === 1);
	await settle();

	box.roam.failing.clear();
	box.library.progress.running = true;
	box.skip(61_000);
	assert.ok((await box.queries()) <= 2);
	assert.equal(box.roam.collected.length, 1);

	// 另外两个会话占满名额且不退出。
	box.roam.failing.add(id(1));
	box.library.progress.running = false;
	box.skip(6000);
	box.runner.wake();
	await eventually(() => box.roam.collected.length === 2);
	await settle();
	box.roam.failing.clear();
	box.skip(85_000);
	box.roam.stay = true;
	for (const n of [2, 3]) box.roam.sessions.set(id(n), false);
	box.runner.wake();
	await eventually(() => box.phase(2) === "permanent" && box.phase(3) === "permanent");
	// 会话 1 的重试时间已过，名额仍被占用。
	box.skip(40_000);
	assert.ok((await box.queries()) <= 3);
	assert.equal(box.phase(1), "active");
	assert.equal(box.roam.most, 2);
	box.roam.alive.clear();
	box.skip(6000);
	box.runner.wake();
	await eventually(() => box.phase(1) === "permanent");
});

test("启动的工作进程一直不退出时，名额到时归还，其余会话分批继续", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2, 3, 4, 5]) box.say(n, 0);
	box.roam.stay = true;
	box.now = day(14);
	const runner = box.run();
	await eventually(() => box.roam.collected.length === 2);
	await settle();
	// 采集端仍可能自行退出，期间不启动新的进程，也不连续检查。
	box.skip(50_000);
	assert.ok((await box.queries()) <= 3);
	assert.deepEqual(box.roam.collected, [1, 2].map(id));
	// 前两个进程由用户继续使用。每次归还后最多再启动两个，不需要唤醒。
	box.skip(11_000);
	await eventually(() => box.roam.collected.length === 4);
	await settle();
	assert.ok((await box.queries()) <= 3);
	assert.equal(box.roam.collected.length, 4);
	box.skip(61_000);
	await eventually(() => [1, 2, 3, 4, 5].every((n) => box.phase(n) === "permanent"));
	// 名额已满时会话排到队尾，先后顺序不固定，但每个只读取一次。
	assert.deepEqual(box.roam.collected.toSorted(), [1, 2, 3, 4, 5].map(id));
	assert.equal(box.roam.alive.size, 5, "不结束仍在运行的进程");
	assert.equal(runner.problem, "");
	assert.ok((await box.queries()) <= 1);
});

test("名额归还后再次读取仍在运行的会话，不要求其退出，也不占用名额", async (t) => {
	t.mock.method(console, "error", () => {});
	const box = await desk(t);
	for (const n of [1, 2, 3, 4]) box.say(n, 0);
	for (const n of [3, 4]) box.roam.sessions.set(id(n), true);
	// 会话 2 本来就在运行。
	box.roam.alive.add(id(2));
	for (const n of [1, 2]) box.roam.failing.add(id(n));
	box.roam.stay = true;
	box.now = day(14);
	const runner = box.run();
	await eventually(() => box.roam.collected.length === 2);
	assert.deepEqual(box.roam.releases, [true, false]);
	await settle();
	box.roam.failing.clear();
	for (const n of [3, 4]) box.roam.sessions.set(id(n), false);
	box.skip(61_000);
	runner.wake();
	await eventually(() => [1, 2, 3, 4].every((n) => box.phase(n) === "permanent"));
	assert.deepEqual(box.roam.collected.slice(2), [1, 2, 3, 4].map(id));
	assert.equal(box.roam.alive.size, 4);
	assert.deepEqual(box.roam.releases.slice(2), [false, false, true, true]);
});

test("重试或到期时间已过时宿主不可用或正在还原，按退避间隔检查，恢复后继续", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const box = await desk(t);
	box.say(1, 0);
	box.say(2, 1);
	box.roam.failing.add(id(1));
	box.now = day(14);
	const runner = box.run();
	await eventually(() => /活动时间/.test(runner.problem));
	box.roam.failing.clear();
	box.skip(61_000);
	box.now = day(15);
	box.roam.down = true;
	const reports = logged.mock.callCount();
	assert.ok((await box.queries(1500)) <= 2);
	assert.ok(logged.mock.callCount() - reports <= 2);
	box.roam.down = false;
	box.roam.restoring = true;
	assert.ok((await box.queries()) <= 2);
	assert.equal(box.roam.collected.length, 1);
	box.roam.restoring = false;
	runner.wake();
	await eventually(() => box.phase(1) === "permanent" && box.phase(2) === "permanent");
	assert.equal(runner.problem, "");
});

test("会话还原后，过时的删除通知不阻止读取活动时间，到期后未打开也转为永久", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.link.online = false;
	box.now = day(1);
	for (const n of [1, 2]) box.library.retention.receive(id(n));
	await box.open();
	// 还原后两个会话再次出现，其中一个已归档。通道仍未就绪。
	box.now = day(2);
	box.roam.sessions.set(id(2), true);
	let runner = box.run();
	await box.confirm();
	await eventually(() => !box.entry(1).removed && !box.entry(2).removed);
	await eventually(() => runner.pending === 0);
	assert.equal(runner.problem, "");
	assert.deepEqual(box.roam.collected, []);
	box.now = day(60);
	await box.open();
	runner = box.run();
	await eventually(() => box.phase(1) === "permanent");
	assert.deepEqual(box.roam.collected, [id(1)]);
	assert.equal(box.phase(2), "active", "已归档，无法读取");
	assert.equal(runner.waiting, 1);
});

test("同一会话还原后再次删除，按新的通知判断", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2, 3]) box.say(n, 0);
	box.link.online = false;
	box.now = day(1);
	for (const n of [1, 2, 3]) box.library.retention.receive(id(n));
	box.now = day(2);
	box.run();
	await box.confirm();
	await eventually(() => [1, 2, 3].every((n) => !box.entry(n).removed));
	// 会话 1 到期前再次删除，会话 2 到期后才删除，会话 3 消失但没有通知。
	box.now = day(3);
	for (const n of [1, 3]) box.roam.sessions.delete(id(n));
	box.library.retention.receive(id(1));
	box.link.online = true;
	box.runner.wake();
	await eventually(() => box.phase(1) === undefined);
	await box.runner.stop();
	box.now = day(60);
	box.roam.sessions.delete(id(2));
	box.library.retention.receive(id(2));
	const runner = box.run();
	await eventually(() => box.phase(2) === "unresolved");
	await settle();
	assert.equal(box.phase(3), "active");
	assert.equal(runner.waiting, 1);
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 2);
});

test("没有发现会话曾还原时，再次收到的通知仍不按首次的时间处理", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.now = day(1);
	// 会话 1 的通知尚未处理，会话 2 已决定移除但没有执行。
	box.library.retention.receive(id(2));
	await box.library.retention.replay(async () => true);
	box.library.retention.receive(id(1));
	assert.equal(box.phase(2), "forgotten");
	await box.open();
	box.now = day(60);
	for (const n of [1, 2]) {
		box.roam.sessions.delete(id(n));
		box.library.retention.receive(id(n));
	}
	const runner = box.run();
	await eventually(() => box.phase(1) === "unresolved" && box.phase(2) === "unresolved");
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 2);
	await eventually(() => runner.pending === 2);
});

test("已决定移除但没有执行的会话还原后取消移除，重新核实活动", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.now = day(1);
	box.library.retention.receive(id(1));
	box.now = day(14);
	box.library.retention.receive(id(2));
	await box.library.retention.replay(async () => true);
	assert.deepEqual([1, 2].map(box.phase), ["forgotten", "unresolved"]);
	await box.open();
	const runner = box.run();
	await box.confirm();
	await eventually(() => box.phase(1) === "permanent" && box.phase(2) === "permanent");
	assert.equal(runner.pending, 0);
	assert.deepEqual(box.roam.collected.toSorted(), [id(1), id(2)]);
});

test("收到通知后会话短时间内仍存在时保留通知，消失后照常移除；其间再次收到通知则重新确认", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.now = day(1);
	const runner = box.run();
	for (const n of [1, 2]) box.library.retention.receive(id(n));
	await eventually(() => runner.pending === 2);
	box.skip(590_000);
	await box.queries(200);
	assert.ok(box.entry(1).removed && box.entry(2).removed);
	// 会话 1 完成清理，没有第二次通知。
	box.roam.sessions.delete(id(1));
	runner.wake();
	await eventually(() => box.phase(1) === undefined);
	// 查询返回会话 2 仍存在之后，它才再次被删除。这次的通知不能随旧通知一起丢弃。
	box.skip(20_000);
	box.roam.during = () => {
		box.roam.during = () => {};
		box.now = day(2);
		box.roam.sessions.delete(id(2));
		box.library.retention.receive(id(2));
	};
	runner.wake();
	await eventually(() => box.phase(2) === undefined);
	assert.equal(runner.problem, "");
});

test("没有取得完整的永久记录时不移除档案，取得后才处理未到期的删除", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.say(2, 1);
	box.link.online = false;
	const runner = box.run();
	box.now = day(3);
	box.roam.sessions.delete(id(1));
	box.library.retention.receive(id(1));
	await eventually(() => runner.pending === 1);
	assert.match(runner.problem, /Homes/);
	assert.equal(box.phase(1), "active");
	// 通道中断到到期之后，仍按收到通知的时间判断。
	box.now = day(30);
	await box.open();
	const again = box.run();
	await eventually(() => again.pending === 1);
	assert.equal(box.library.retention.entry(id(1)).removed, true);
	box.link.online = true;
	again.wake();
	await eventually(() => box.phase(1) === undefined);
	await eventually(() => again.pending === 0);
	assert.equal(again.problem, "");
	assert.equal(box.library.cursor(id(1), "1", true), null);
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 1);
});

test("收到通知后原会话仍存在时保留档案，到期后才删除的会话留待核实", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.say(2, 0);
	const runner = box.run();
	box.library.retention.receive(id(1));
	await eventually(() => runner.pending === 1);
	assert.equal(box.phase(1), "active");
	box.now = day(14);
	box.roam.sessions.delete(id(2));
	box.library.retention.receive(id(2));
	await eventually(() => box.phase(2) === "unresolved");
	await eventually(() => runner.pending === 2);
	assert.equal(runner.problem, "");
	// 所有者选择保留后不再计入。
	assert.equal(box.library.retention.preserve(id(2)), true);
	await eventually(() => box.link.kept.includes(id(2)));
	await eventually(() => runner.pending === 1);
});

test("本机状态丢失后，先按已有的永久记录恢复，再处理删除通知", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2, 3]) box.say(n, 0);
	for (const n of [1, 2, 3]) box.library.retention.preserve(id(n));
	await box.lose();
	assert.equal(box.phase(1), "active");
	for (const n of [1, 2, 3]) box.survey(id(n));
	box.link.states = new Map([
		[id(1), "confirmed"],
		[id(2), "pending"],
		[id(3), "local"],
	]);
	// 通道中断时也可以恢复。
	box.link.online = false;
	box.now = day(1);
	for (const n of [1, 2, 3]) {
		box.roam.sessions.delete(id(n));
		box.library.retention.receive(id(n));
	}
	const runner = box.run();
	await eventually(() => [1, 2, 3].every((n) => !box.library.retention.entry(id(n)).removed));
	assert.deepEqual([1, 2, 3].map(box.phase), Array(3).fill("permanent"));
	assert.equal(runner.pending, 0);
	assert.ok([1, 2, 3].every((n) => box.library.retention.canPublish(id(n))));
	await eventually(() => box.library.retention.entry(id(1)).action === "none");
	// 手动删除仍然优先，恢复不能撤销。
	box.library.forget(id(1));
	assert.equal(box.library.retention.canPublish(id(1)), false);
	assert.equal(box.library.retention.restore(id(1)), false);
	runner.wake();
	await settle();
	assert.equal(box.phase(1), undefined);
});

test("核实期间出现永久记录或通道中断时，不移除档案", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.now = day(1);
	for (const n of [1, 2]) box.roam.sessions.delete(id(n));
	box.roam.during = () => box.link.states.set(id(1), "confirmed");
	box.library.retention.receive(id(1));
	const runner = box.run();
	await eventually(() => box.phase(1) === "permanent");
	await eventually(() => !box.library.retention.entry(id(1)).removed);
	// 查询之后才收到的通知没有核实过，不能当作已删除。
	box.say(3, 1);
	box.roam.during = () => {
		box.roam.during = () => {};
		box.roam.sessions.set(id(3), false);
		box.library.retention.receive(id(3));
	};
	box.say(4, 2, { scan: false });
	runner.wake();
	await eventually(() => runner.pending === 1);
	assert.equal(box.library.retention.entry(id(3)).removed, true);
	box.roam.during = () => {
		box.link.online = false;
	};
	box.library.retention.receive(id(2));
	await eventually(() => runner.pending === 2);
	assert.equal(box.phase(2), "active");
	assert.match(runner.problem, /Homes/);
});

test("已决定移除但没有执行时退出，重启后重新核实，有永久记录则恢复", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.now = day(1);
	for (const n of [1, 2]) {
		box.roam.sessions.delete(id(n));
		box.library.retention.receive(id(n));
	}
	await box.library.retention.replay(async () => true);
	assert.deepEqual([1, 2].map(box.phase), ["forgotten", "forgotten"]);
	box.link.online = false;
	await box.open();
	const runner = box.run();
	await eventually(() => runner.pending === 2);
	box.link.states.set(id(1), "confirmed");
	box.link.online = true;
	// 宿主中仍有该会话时不执行。
	box.roam.sessions.set(id(2), false);
	runner.wake();
	await eventually(() => box.phase(1) === "permanent");
	await settle();
	assert.equal(box.phase(2), "forgotten");
	box.roam.sessions.delete(id(2));
	runner.wake();
	await eventually(() => box.phase(2) === undefined);
	assert.equal(box.phase(1), "permanent");
	await eventually(() => runner.pending === 0);
});

test("还原备份期间不移除档案，也不启动工作进程，结束后重新核实", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const box = await desk(t);
	for (const n of [1, 2, 3, 4]) box.say(n, 0);
	box.now = day(1);
	// 会话 1、2 已决定移除但没有执行，会话 3 的通知尚未处理。
	for (const n of [1, 2]) box.library.retention.receive(id(n));
	await box.library.retention.replay(async () => true);
	box.library.retention.receive(id(3));
	box.now = day(14);
	for (const n of [1, 2, 3]) box.roam.sessions.delete(id(n));
	box.roam.restoring = true;
	const runner = box.run();
	await eventually(() => runner.pending === 3);
	assert.match(runner.problem, /还原/);
	const { asked } = box.roam;
	await settle();
	assert.equal(box.roam.asked, asked, "还原期间不连续查询");
	runner.wake();
	await settle();
	assert.deepEqual([1, 2, 3].map(box.phase), ["forgotten", "forgotten", "active"]);
	assert.equal(box.library.retention.entry(id(3)).removed, true);
	assert.deepEqual(box.roam.collected, []);
	assert.equal(logged.mock.callCount(), 0);

	// 还原后，会话 1、3 又出现，会话 2 确实已删除。
	box.roam.sessions.set(id(1), false).set(id(3), true);
	box.roam.restoring = false;
	runner.wake();
	await eventually(() => box.phase(2) === undefined);
	await eventually(() => box.phase(4) === "permanent");
	assert.deepEqual([1, 3].map(box.phase), ["forgotten", "active"]);
	assert.equal(runner.problem, "");
	assert.equal(runner.pending, 2);
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 3);
	// 之后真正删除时照常处理。
	box.roam.sessions.delete(id(1));
	runner.wake();
	await eventually(() => box.phase(1) === undefined);
});

test("批量查询跨越还原的开始或结束时，不把查不到的会话当作已删除", async () => {
	const all = Array.from({ length: 450 }, (_, n) => id(n + 1));
	const host = { present: new Set(all), restoring: false, calls: [], before: () => {} };
	const things = {
		get restoring() {
			return constant(host.restoring);
		},
		archivedOf: async ({ workspaces }) => {
			host.calls.push(workspaces.length);
			host.before(host.calls.length);
			return workspaces.filter((s) => host.present.has(s)).map((workspace) => ({ workspace, archived: false }));
		},
	};
	const sessions = retentionSessions(() => ({ host: { root: (run) => run({ get: async () => things }) } }));
	const ask = (before = () => {}) => {
		host.calls = [];
		host.before = before;
		return sessions.archived(all, ctx);
	};
	assert.equal((await ask()).size, 450);
	assert.deepEqual(host.calls, [200, 200, 50]);

	// 确实不存在的会话查询两次后才认定。
	host.present.delete(id(1));
	assert.equal((await ask()).has(id(1)), false);
	assert.deepEqual(host.calls, [200, 200, 50, 1]);

	// 开始查询前已在还原。
	host.restoring = true;
	assert.equal(await ask(), undefined);
	assert.deepEqual(host.calls, []);

	// 首次查询中途开始还原。
	host.restoring = false;
	const begin = (at) => (call) => {
		if (call !== at) return;
		host.restoring = true;
		host.present = new Set();
	};
	assert.equal(await ask(begin(2)), undefined);
	// 复查时才开始还原。
	host.restoring = false;
	host.present = new Set(all.slice(1));
	assert.equal(await ask(begin(4)), undefined);

	// 首次查询之后，还原已经完成。
	host.restoring = false;
	host.present = new Set();
	const restored = await ask((call) => {
		if (call === 4) host.present = new Set(all);
	});
	assert.equal(restored.size, 450);
});

test("宿主无法核实或写入失败时保留档案，恢复后自动重试", async (t) => {
	t.mock.method(console, "error", () => {});
	const box = await desk(t);
	box.say(1, 0);
	box.now = day(1);
	box.roam.sessions.delete(id(1));
	box.roam.down = true;
	box.library.retention.receive(id(1));
	const runner = box.run();
	await eventually(() => runner.problem !== "");
	assert.equal(box.phase(1), "active");
	const forget = t.mock.method(box.library, "forget", () => {
		throw new Error("磁盘已满");
	});
	box.roam.down = false;
	await eventually(() => forget.mock.callCount() > 0);
	assert.equal(box.phase(1), "forgotten");
	assert.match(runner.problem, /重试/);
	forget.mock.restore();
	await eventually(() => box.phase(1) === undefined);
	await eventually(() => runner.problem === "");
});

test("未能入队的永久记录在通道恢复后重新提交，中断期间不反复提交", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.link.online = false;
	const runner = box.run();
	box.library.retention.preserve(id(1));
	await eventually(() => box.link.kept.length === 1);
	runner.wake();
	await settle();
	assert.equal(box.link.kept.length, 1);
	assert.equal(box.library.retention.entry(id(1)).action, "keep");
	box.link.online = true;
	runner.wake();
	await eventually(() => box.link.kept.length === 2);
	runner.wake();
	await settle();
	assert.equal(box.link.kept.length, 2);
});

test("没有删除通知时也恢复已有的永久记录，已在队列中的不重复提交", async (t) => {
	const box = await desk(t);
	for (const n of [1, 2]) box.say(n, 0);
	box.link.states.set(id(1), "pending");
	box.run();
	await eventually(() => box.phase(1) === "permanent");
	await settle();
	assert.equal(box.phase(2), "active");
	assert.deepEqual(box.link.kept, []);
});

test("会话到期时自动检查，不需要唤醒", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.now = day(14) - 300;
	box.run();
	await settle();
	assert.deepEqual(box.roam.collected, []);
	box.now = day(14);
	await eventually(() => box.phase(1) === "permanent");
});

test("修改天数后立即检查，并按当时的天数判断", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.say(2, 5);
	box.now = day(8);
	box.run();
	await settle();
	assert.deepEqual(box.roam.collected, []);
	box.library.retention.setDays(7);
	await eventually(() => box.phase(1) === "permanent");
	assert.equal(box.phase(2), "active");
	assert.deepEqual(box.roam.collected, [id(1)]);
});

test("旧传输没有永久记录通道，按本机状态处理；Homes 模式缺少通道时不移除档案", async (t) => {
	const old = await desk(t, { homes: false });
	for (const n of [1, 2]) old.say(n, 0);
	old.library.retention.preserve(id(1));
	old.now = day(1);
	for (const n of [1, 2]) {
		old.roam.sessions.delete(id(n));
		old.library.retention.receive(id(n));
	}
	old.run();
	await eventually(() => old.phase(2) === undefined);
	assert.equal(old.phase(1), "permanent");
	old.runner.wake();
	await eventually(() => old.library.retention.entry(id(1)).action === "none");

	const box = await desk(t);
	box.say(1, 0);
	box.link = undefined;
	box.now = day(1);
	box.roam.sessions.delete(id(1));
	box.library.retention.receive(id(1));
	const runner = box.run();
	await eventually(() => runner.pending === 1);
	assert.equal(box.phase(1), "active");
	assert.match(runner.problem, /Homes/);
});

test("停止时中断正在进行的读取，之后不再执行任何操作", async (t) => {
	const box = await desk(t);
	box.say(1, 0);
	box.now = day(14);
	box.roam.gate = true;
	const runner = box.run();
	await eventually(() => box.roam.collected.length === 1);
	await runner.stop();
	const { asked } = box.roam;
	runner.wake();
	box.library.retention.preserve(id(1));
	await settle();
	assert.equal(box.roam.asked, asked);
	assert.deepEqual(box.link.kept, []);
	await runner.stop();
});

test("真实 Roam：归档不移除档案，彻底删除后才移除，且不阻塞删除", async (t) => {
	const box = await desk(t);
	const received = [];
	const facet = defineFacet((_host, self) => {
		self.contribute(SessionRemoved, async (session) => {
			received.push(session);
			box.library?.retention?.receive(session);
			box.runner?.wake();
		});
	});
	const server = await testServer(
		{ facets: [{ name: "test.removed", facet }], leaveOut: process.platform === "win32" ? ["ssh"] : [] },
		ctx,
	);
	t.after(() => server.close(ctx));
	const by = await owner(server, ctx);
	const make = (name) =>
		server.host.root(
			async (root) =>
				(
					await makeWorkspace(
						await root.get(Things, {}),
						SessionWorkspace,
						{
							name,
							workspace: await (await root.get(Things, {})).pi({}, root),
							input: {},
							by: { kind: "person", person: by.person },
						},
						root,
					)
				).workspace,
			ctx,
		);
	const change = (method, args) =>
		server.host.root(async (root) => (await root.get(Workspace, { workspace: PI_WORKSPACE }))[method](args, root), ctx);
	const [one, two, three] = [await make("一"), await make("二"), await make("三")];
	const text = { role: "user", at: day(0), text: "虚构灯塔", author: me };
	for (const session of [one, two]) {
		box.library.append(session, { conversation: "1", after: 0, through: 1, messages: [{ entry: 1, ...text }] }, me);
		box.survey(session);
	}
	const runtime = await server.host.registry(ServerRuntime, ctx);
	const sessions = retentionSessions(() => runtime.value);
	box.runner = new RetentionRunner({ library: box.library, link: box.link, runtime: () => runtime.value, ctx });
	assert.equal(await sessions.single(ctx), true);
	await change("archiveWorkspace", { workspace: one, archived: true });
	assert.deepEqual(
		await sessions.archived([one, two, three, id(9)], ctx),
		new Map([
			[one, true],
			[two, false],
			[three, false],
		]),
	);
	box.runner.wake();
	await settle();
	assert.deepEqual(received, []);
	assert.equal(box.library.retention.entry(one).phase, "active");

	// 已归档的会话也可以彻底删除。没有档案的会话不记录。
	await change("removeWorkspace", { workspace: one });
	await change("removeWorkspace", { workspace: three });
	await eventually(() => received.length === 2);
	await eventually(() => box.library.retention.entry(one) === undefined);
	assert.equal(box.library.retention.entry(two).phase, "active");
	assert.equal((await sessions.archived([one, two, three], ctx)).size, 1);
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 1);
	assert.equal(box.runner.problem, "");

	// 还原期间，宿主仍可读取但拒绝写入。此前收到的删除通知留到还原结束后处理。
	await box.runner.stop();
	box.runner = undefined;
	await change("removeWorkspace", { workspace: two });
	await eventually(() => received.length === 3);
	const things = (run) => server.host.root(async (root) => run(await root.get(Things, {}), root), ctx);
	const { restore } = await things((api, root) => api.beginRestore({ kind: "pi.backup.backup" }, root));
	assert.equal(await sessions.archived([two], ctx), undefined);
	box.runner = new RetentionRunner({ library: box.library, link: box.link, runtime: () => runtime.value, ctx });
	await eventually(() => /还原/.test(box.runner.problem));
	assert.equal(box.library.retention.entry(two).phase, "active");
	await things((api, root) => api.endRestore({ restore }, root));
	box.skip(601_000);
	box.runner.wake();
	await eventually(() => box.library.retention.entry(two) === undefined);
	assert.equal(box.runner.problem, "");
	await box.runner.stop();
	box.runner = undefined;
	assert.deepEqual(server.errors, []);
});

test("真实 Roam：会话先从宿主消失再发出通知，清理重试重复通知；数据还原后旧通知失效", async (t) => {
	const box = await desk(t);
	const root = await mkdtemp(join(tmpdir(), "retention-restore-"));
	let server;
	t.after(async () => {
		await box.runner?.stop();
		await server?.close(ctx);
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const received = [];
	const visible = [];
	let failures = 0;
	let sessions, runtime;
	const facet = defineFacet((_host, self) => {
		self.contribute(SessionRemoved, async (session) => {
			visible.push((await sessions.archived([session], ctx)).has(session));
			received.push(session);
			box.library.retention.receive(session);
			if (failures-- > 0) throw new Error("清理失败");
		});
	});
	const open = async (name) => {
		const options = { facets: [{ name: "test.removed", facet }], leaveOut: process.platform === "win32" ? ["ssh"] : [] };
		server = await testServer({ ...options, dataDir: join(root, name) }, ctx);
		const registry = await server.host.registry(ServerRuntime, ctx);
		runtime = () => registry.value;
		sessions = retentionSessions(runtime);
	};
	const change = (method, args) =>
		server.host.root(async (api) => (await api.get(Workspace, { workspace: PI_WORKSPACE }))[method](args, api), ctx);
	await open("data");
	const by = await owner(server, ctx);
	const [live, archived] = await server.host.root(async (api) => {
		const things = await api.get(Things, {});
		const workspace = await things.pi({}, api);
		const args = (name) => ({ name, workspace, input: {}, by: { kind: "person", person: by.person } });
		const make = async (name) => (await makeWorkspace(things, SessionWorkspace, args(name), api)).workspace;
		return [await make("一"), await make("二")];
	}, ctx);
	// 会话创建完成之前，宿主拒绝归档。
	await eventually(() =>
		change("archiveWorkspace", { workspace: archived, archived: true }).then(
			() => true,
			(error) => assert.match(error.message, /still being made/),
		),
	);
	for (const session of [live, archived]) {
		const messages = [{ entry: 1, role: "user", at: day(0), text: "虚构灯塔", author: me }];
		box.library.append(session, { conversation: "1", after: 0, through: 1, messages }, me);
		box.survey(session);
	}
	await server.stop(ctx);
	await cp(join(root, "data"), join(root, "restored"), { recursive: true });

	// 删除时档案插件没有处理通知。首次清理失败，由宿主重试。
	await open("data");
	box.now = day(1);
	failures = 1;
	await change("removeWorkspace", { workspace: live });
	await eventually(() => received.length === 2);
	await change("removeWorkspace", { workspace: archived });
	await eventually(() => received.length === 3);
	assert.deepEqual(received, [live, live, archived]);
	assert.deepEqual(visible, [false, false, false]);
	await server.stop(ctx);

	// 换成删除前的数据，两个会话重新出现，已归档的仍是归档状态。
	await open("restored");
	const entry = (session) => box.library.retention.entry(session);
	box.now = day(2);
	assert.deepEqual(
		await sessions.archived([live, archived], ctx),
		new Map([
			[live, false],
			[archived, true],
		]),
	);
	box.runner = new RetentionRunner({ library: box.library, link: box.link, runtime, ctx });
	await eventually(() => box.runner.pending === 2);
	assert.ok(entry(live).removed && entry(archived).removed);
	await settle();
	box.skip(601_000);
	box.runner.wake();
	await eventually(() => !entry(live).removed && !entry(archived).removed);
	await eventually(() => box.runner.pending === 0);
	assert.deepEqual(
		[live, archived].map((session) => entry(session).phase),
		["active", "active"],
	);

	// 到期前再次删除，按新的通知移除。到期后才删除的保留。
	// 两轮检查的间隔为上一轮用时的 20 倍，宿主或磁盘偶尔停顿时会超过等待上限。
	// 上一步的结果出现时该轮检查已结束，此时拨快时钟越过间隔，再由通知唤醒运行中的调度器。
	box.skip(601_000);
	await change("removeWorkspace", { workspace: live });
	await eventually(() => entry(live) === undefined);
	box.now = day(60);
	box.skip(601_000);
	await change("removeWorkspace", { workspace: archived });
	await eventually(() => entry(archived).phase === "unresolved");
	assert.equal(box.library.search({ query: "灯塔", limit: 30 }).messages.length, 1);
	await box.runner.stop();
	assert.deepEqual(server.errors, []);
});
