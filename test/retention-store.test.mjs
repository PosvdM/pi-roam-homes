// 永久收录的本机状态：真实的归档数据库和回环地址上的 Homes 服务，时钟由测试控制。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Library } from "../packages/chronicle/library.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, startHomes } from "../services/homes/server.mjs";

const DAY = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const day = (n) => start + n * DAY;
const id = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const me = "owner";
const gone = async () => true;

async function desk(t) {
	const root = await mkdtemp(join(tmpdir(), "retention-"));
	const data = join(root, "service");
	await mkdir(data);
	const service = await startHomes({ dir: data, port: 0 });
	const dir = join(root, "desk");
	configureHub(dir, { url: service.url, device: "desk", token: registerDevice(data, "desk") });
	const self = {
		now: day(0),
		library: undefined,
		get retention() {
			return self.library.retention;
		},
		async open(enabled = true) {
			await self.library?.close();
			self.library = new Library(openHub("chronicle", dir), enabled ? { now: () => self.now } : undefined);
			await self.library.start();
		},
		/** 在第 n 天收录一条消息，不读取活动时间。 */
		say(n, entry, { session = id(1), text = "虚构灯塔" } = {}) {
			self.now = Math.max(self.now, day(n));
			const batch = { conversation: "1", after: self.library.cursor(session, "1", true), through: entry };
			const messages = [{ entry, role: "user", at: day(n), text, author: me }];
			assert.equal(self.library.append(session, { ...batch, messages }, me), entry);
		},
		/** 在第 n 天读取活动时间，`days` 是起点之后各次活动的时间。 */
		survey(n, through, days = [], session = id(1)) {
			self.now = day(n);
			const from = self.library.surveyFrom(session, true);
			if (from === null) return null;
			const times = days.map(day).filter((at) => at > from.since);
			const gaps = times.slice(1).map((at, i) => at - times[i]);
			const activity = times.length ? { first: times[0], last: times.at(-1), gap: Math.max(0, ...gaps) } : null;
			return self.library.surveyed(session, { ...from, through, activity }, true);
		},
		phase: (session = id(1)) => self.retention.entries().find((entry) => entry.session === session)?.phase,
		actions: () => self.retention.actions().map(({ action }) => action),
		cached: () => self.library.search({ query: "灯塔", limit: 30 }).messages.length,
		/** 数据库中的状态和删除通知的行数。 */
		stored() {
			const db = new DatabaseSync(join(dir, "homes.sqlite"), { readOnly: true });
			const count = (table) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
			const rows = { states: count("retention"), removals: count("retention_removals") };
			db.close();
			return rows;
		},
		pages: () => readSnapshot(data).chronicle,
	};
	t.after(async () => {
		await self.library?.close();
		await service.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	await self.open();
	self.library.setDefaults({ archive: true, read: false });
	return self;
}

test("满期后重新读取活动时间才转为永久，状态和待执行的操作重启后仍在", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	assert.equal(d.survey(0, 1, [0]), true);
	assert.deepEqual(d.retention.entries(), [
		{ session: id(1), phase: "active", last: day(0), due: day(14), doubt: false, scanned: true, removed: false, action: "none" },
	]);
	d.now = day(20);
	await d.open();
	// 仅时间经过不转为永久：其间可能有尚未读取的活动。
	assert.equal(d.phase(), "active");
	d.survey(20, 1);
	assert.equal(d.phase(), "permanent");
	await d.open();
	assert.deepEqual(d.retention.actions(), [{ session: id(1), action: "keep" }]);
	d.retention.acknowledge(id(1), "review");
	assert.deepEqual(d.actions(), ["keep"]);
	d.retention.acknowledge(id(1), "keep");
	assert.deepEqual(d.actions(), []);
	// 续聊和修改天数不影响永久档案，也不再读取活动时间。
	d.say(21, 2);
	assert.equal(d.survey(21, 2, [21]), null);
	d.retention.setDays(3650);
	assert.equal(d.phase(), "permanent");
});

test("升级前已有档案的会话，首次读取后按最后一次活动判断", async (t) => {
	const d = await desk(t);
	await d.open(false);
	d.say(0, 1);
	d.say(30, 2);
	await d.open();
	assert.deepEqual(d.retention.entries(), []);
	d.now = day(31);
	assert.deepEqual(d.library.surveyFrom(id(1), true), { after: 0, since: 0 });
	d.survey(31, 2, [0, 30]);
	assert.equal(d.phase(), "active");
	assert.equal(d.retention.entries()[0].due, day(44));
	// 未启用的版本写入的新消息没有上报时间，下次读取时补上。
	await d.open(false);
	d.say(40, 3);
	await d.open();
	d.survey(50, 3, [0, 30, 40]);
	assert.equal(d.phase(), "active");
	assert.equal(d.retention.entries()[0].last, day(40));
});

test("没有档案或没有授权的会话不记录状态", async (t) => {
	const d = await desk(t);
	assert.equal(d.library.surveyFrom(id(1), true), null);
	d.retention.receive(id(1));
	d.retention.check(id(1), { presence: "live", current: true });
	assert.equal(d.retention.preserve(id(1)), false);
	d.say(0, 1);
	assert.equal(d.library.surveyFrom(id(1), false), null);
	const forged = { after: 0, since: 0, through: 1, activity: null };
	assert.equal(d.library.surveyed(id(1), forged, false), false);
	d.library.grant({ session: id(1), archive: "off", read: false });
	assert.equal(d.library.surveyFrom(id(1), true), null);
	assert.deepEqual(d.retention.entries(), []);
	await d.retention.replay(gone);
	assert.deepEqual(d.actions(), []);
});

test("起点过时的读取结果不保存", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	const from = d.library.surveyFrom(id(1), true);
	assert.equal(d.survey(0, 1, [0]), true);
	assert.equal(d.library.surveyed(id(1), { ...from, through: 9, activity: null }, true), false);
	assert.deepEqual(d.library.surveyFrom(id(1), true), { after: 1, since: day(0) });
});

test("未到期时删除原会话，重启后仍按收到通知的时间判断，到期前的重复通知不改变结果", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	d.survey(0, 1, [0]);
	d.now = day(13);
	d.retention.receive(id(1));
	d.now = day(14) - 1;
	d.retention.receive(id(1));
	d.now = day(30);
	await d.open();
	// 宿主尚未确认删除，或确认失败时不处理。
	await d.retention.replay(async () => false);
	await d.retention.replay(async () => {
		throw new Error("宿主未就绪");
	});
	assert.equal(d.phase(), "active");
	await d.retention.replay(gone);
	assert.deepEqual(d.retention.actions(), [{ session: id(1), action: "forget" }]);
	// 记录结论不会删除档案，由调用方执行。
	assert.equal(d.cached(), 1);
	await d.open();
	await d.retention.replay(gone);
	assert.deepEqual(d.actions(), ["forget"]);
	assert.equal(d.retention.preserve(id(1)), false);
	for (const { session } of d.retention.actions()) d.library.forget(session);
	d.library.forget(id(1));
	assert.equal(d.cached(), 0);
	assert.deepEqual(d.actions(), []);
	await d.open();
	assert.deepEqual(d.retention.entries(), []);
	assert.equal(d.library.cursor(id(1), "1", true), null);
	assert.equal(d.library.surveyFrom(id(1), true), null);
});

test("到期后再次收到通知时无法确定是哪次删除，已决定但未执行的删除也改为待核实", async (t) => {
	const d = await desk(t);
	for (const n of [1, 2]) {
		d.say(0, 1, { session: id(n) });
		d.survey(0, 1, [0], id(n));
	}
	d.now = day(13);
	d.retention.receive(id(2));
	await d.retention.replay(gone);
	assert.equal(d.phase(id(2)), "forgotten");
	d.retention.receive(id(1));
	for (const at of [day(14), day(5)]) {
		d.now = at;
		for (const n of [1, 2]) d.retention.receive(id(n));
	}
	await d.open();
	await d.retention.replay(gone);
	assert.deepEqual(
		[1, 2].map((n) => d.phase(id(n))),
		["unresolved", "unresolved"],
	);
	assert.deepEqual(d.actions(), ["review", "review"]);
	assert.equal(d.cached(), 2);
});

test("确认会话仍存在后从授权起点重新读取，不撤销永久收录和禁录", async (t) => {
	const d = await desk(t);
	for (const n of [1, 2, 3]) {
		d.say(0, 9, { session: id(n) });
		d.survey(0, 9, [0], id(n));
		d.retention.receive(id(n));
	}
	d.retention.preserve(id(2));
	d.library.forget(id(3));
	d.now = day(1);
	for (const n of [1, 2, 3]) d.retention.returned(id(n));
	assert.deepEqual(
		[1, 2, 3].map((n) => d.phase(id(n))),
		["active", "permanent", undefined],
	);
	assert.deepEqual(d.stored(), { states: 2, removals: 0 });
	assert.equal(d.library.surveyFrom(id(3), true), null);
	// 还原后条目减少，又写入了编号用过的新消息。
	assert.deepEqual(d.library.surveyFrom(id(1), true), { after: 0, since: day(0) });
	d.survey(6, 6, [5]);
	const { last, doubt, phase } = d.retention.entry(id(1));
	assert.deepEqual({ last, doubt, phase }, { last: day(5), doubt: false, phase: "active" });
	// 确认存在之前的通知不再有效。
	d.now = day(7);
	d.retention.receive(id(1));
	await d.retention.replay(gone);
	assert.equal(d.phase(), "forgotten");
});

test("仅收录新消息的会话还原后，从原来的起点重新读取", async (t) => {
	const d = await desk(t);
	d.library.grant({ session: id(1), archive: "new", read: false }, 50);
	d.now = day(0);
	const messages = [{ entry: 60, role: "user", at: day(0), text: "虚构灯塔", author: me }];
	d.library.append(id(1), { conversation: "1", after: d.library.cursor(id(1), "1"), through: 60, messages }, me);
	const read = (n, through, activity) => {
		d.now = day(n);
		return d.library.surveyed(id(1), { ...d.library.surveyFrom(id(1)), through, activity });
	};
	assert.equal(read(0, 60, { first: day(0), last: day(0), gap: 0 }), true);
	d.retention.returned(id(1));
	assert.deepEqual(d.library.surveyFrom(id(1)), { after: 50, since: day(0) });
	assert.equal(read(1, 55, null), true);
	assert.equal(d.retention.entry(id(1)).doubt, false);
	// 还原后的条目还没有到起点，期间的活动时间不明。
	d.retention.returned(id(1));
	assert.equal(read(2, 20, null), true);
	assert.deepEqual([d.retention.entry(id(1)).doubt, d.retention.entry(id(1)).last], [true, day(2)]);
});

test("到期后、永久后或从未读取活动时间时删除原会话，档案都保留", async (t) => {
	const d = await desk(t);
	for (const n of [1, 2, 3]) d.say(0, 1, { session: id(n) });
	d.survey(0, 1, [0], id(1));
	d.survey(0, 1, [0], id(2));
	assert.equal(d.retention.preserve(id(2)), true);
	d.now = day(14);
	for (const n of [1, 2, 3]) d.retention.receive(id(n));
	await d.retention.replay(gone);
	assert.deepEqual(
		d.retention.entries().map(({ phase }) => phase),
		["unresolved", "permanent", "unresolved"],
	);
	assert.deepEqual(d.actions(), ["review", "keep", "review"]);
	assert.equal(d.cached(), 3);
	// 所有者仍可选择保留或删除。
	assert.equal(d.retention.preserve(id(1)), true);
	assert.deepEqual(d.actions(), ["keep", "keep", "review"]);
	d.library.forget(id(3));
	assert.equal(d.cached(), 2);
});

test("手动删除优先于永久收录和尚未处理的删除通知", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	d.retention.preserve(id(1));
	d.retention.receive(id(1));
	d.library.forget(id(1));
	assert.deepEqual(d.stored(), { states: 0, removals: 0 });
	await d.retention.replay(gone);
	assert.deepEqual(d.retention.entries(), []);
	assert.deepEqual(d.actions(), []);
	assert.equal(d.retention.preserve(id(1)), false);
});

test("无法扫描的会话只有确认没有遗漏时才到期", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	d.now = day(20);
	d.retention.check(id(1), { presence: "archived", current: true });
	assert.deepEqual(d.retention.entries(), []);
	d.survey(0, 1, [0]);
	for (const [n, presence, current] of [
		[13, "archived", true],
		[20, "archived", false],
		[20, "unknown", true],
		[20, "missing", true],
	]) {
		d.now = day(n);
		d.retention.check(id(1), { presence, current });
		assert.equal(d.phase(), "active");
	}
	d.retention.check(id(1), { presence: "archived", current: true });
	assert.equal(d.phase(), "permanent");
});

test("天数的改动及其时间重启后仍有效，此前已到期的档案不会被删除", async (t) => {
	const d = await desk(t);
	for (const n of [1, 2]) d.say(0, 1, { session: id(n) });
	d.say(10, 1, { session: id(3) });
	for (const n of [1, 2]) d.survey(0, 1, [0], id(n));
	d.survey(10, 1, [10], id(3));
	assert.equal(d.retention.days, 14);
	for (const bad of [0, 1.5, 3651, Number.NaN, "7"]) assert.throws(() => d.retention.setDays(bad));
	d.now = day(15);
	d.retention.setDays(30);
	await d.open();
	assert.equal(d.retention.days, 30);
	assert.deepEqual(
		d.retention.entries().map(({ due }) => due),
		[day(14), day(14), day(40)],
	);
	d.now = day(16);
	for (const n of [1, 3]) d.retention.receive(id(n));
	await d.retention.replay(gone);
	d.survey(16, 1, [0], id(2));
	assert.deepEqual(
		d.retention.actions().map(({ action }) => action),
		["review", "keep", "forget"],
	);
});

test("重新授权为仅新消息时不读取旧消息，期间可能漏掉的活动按时间不明处理", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	d.survey(0, 1, [0]);
	d.library.grant({ session: id(1), archive: "off", read: false });
	d.now = day(5);
	d.library.grant({ session: id(1), archive: "new", read: false }, 50);
	assert.deepEqual(d.library.surveyFrom(id(1)), { after: 50, since: day(0) });
	d.survey(5, 50);
	assert.deepEqual(d.retention.entries(), [
		{ session: id(1), phase: "active", last: day(5), due: day(19), doubt: true, scanned: true, removed: false, action: "review" },
	]);
	assert.deepEqual(d.actions(), ["review"]);
	// 起点之后已连续读取，不再重复推迟。
	d.survey(6, 50);
	assert.equal(d.retention.entries()[0].last, day(5));
	d.now = day(7);
	d.retention.receive(id(1));
	await d.retention.replay(gone);
	assert.equal(d.phase(), "unresolved");
});

test("会话数据还原到较早的状态后，按时间不明处理", async (t) => {
	const d = await desk(t);
	d.say(0, 9);
	d.survey(0, 9, [0]);
	d.survey(13, 4);
	assert.deepEqual(d.library.surveyFrom(id(1), true), { after: 4, since: day(13) });
	assert.equal(d.retention.entries()[0].doubt, true);
	d.survey(20, 4);
	assert.equal(d.phase(), "active");
});

test("未启用时不建立状态，已有状态不影响旧版本读写；状态不发送给服务", async (t) => {
	const d = await desk(t);
	d.say(0, 1);
	d.survey(0, 1, [0]);
	await d.open(false);
	assert.equal(d.library.retention, undefined);
	assert.equal(d.library.surveyFrom(id(1), true), null);
	d.say(1, 2);
	await d.library.sync();
	d.library.forget(id(1));
	await d.library.sync();
	await d.open();
	assert.deepEqual(d.retention.entries(), []);
	assert.deepEqual(d.actions(), []);
	d.say(2, 1, { session: id(2) });
	d.survey(2, 1, [2], id(2));
	d.retention.preserve(id(2));
	await d.library.sync();
	const stored = d.pages();
	assert.ok(stored.some(({ data }) => data.session === id(2)));
	assert.ok(stored.every(({ data }) => ["page", "forget"].includes(data.kind)));
	assert.doesNotMatch(JSON.stringify(stored), /permanent|activity|known|retention/);
});
