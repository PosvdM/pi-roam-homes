import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activityOf,
	DEFAULT_RETENTION_DAYS,
	dueAt,
	isRetentionDays,
	MAX_RETENTION_DAYS,
	MIN_RETENTION_DAYS,
	NEW_RETENTION,
	retentionDecision,
} from "../packages/chronicle/retention-clock.ts";

const DAY = 86_400_000;
const start = Date.UTC(2026, 0, 1);
/** 第 n 天的时间，可以是小数。 */
const day = (n) => start + n * DAY;

const said = (...days) => ({ kind: "activity", continuous: true, ...activityOf(days.map(day)) });
const broken = (...days) => ({ ...said(...days), continuous: false });
const scanned = { kind: "scanned" };
const check = (presence = "live", current = true) => ({ kind: "check", presence, current });
const removed = (n, owned = true) => ({ kind: "removed", at: n === null ? null : day(n), owned });
const preserve = { kind: "preserve" };
const forget = { kind: "forget" };

/** 逐个处理事件，状态每次都经过 JSON 往返，相当于每步之后重启。 */
function session(state = NEW_RETENTION) {
	const self = {
		state,
		at(n, event, more = {}) {
			const facts = { now: day(n), days: 14, recorded: true, ...more };
			const before = JSON.stringify(self.state);
			const next = retentionDecision(self.state, event, facts);
			assert.equal(JSON.stringify(self.state), before, "不得修改传入的状态");
			self.state = JSON.parse(JSON.stringify(next.state));
			return next.effect;
		},
		get phase() {
			return self.state.phase;
		},
	};
	return self;
}
/** 已完成首次扫描，最后一次活动在第 n 天。 */
function active(n = 1) {
	const s = session();
	assert.equal(s.at(n, said(n)), "none");
	assert.equal(s.at(n, scanned), "none");
	assert.equal(s.phase, "active");
	return s;
}

test("天数范围和活动摘要", () => {
	assert.deepEqual([MIN_RETENTION_DAYS, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS], [1, 14, 3650]);
	for (const ok of [1, 14, 3650]) assert.ok(isRetentionDays(ok));
	for (const bad of [0, -1, 1.5, 3651, Number.NaN, Infinity, "14", null, undefined]) assert.ok(!isRetentionDays(bad));
	assert.equal(activityOf([]), undefined);
	assert.deepEqual(activityOf([5]), { first: 5, last: 5, gap: 0 });
	assert.deepEqual(activityOf([9, 1, 3]), { first: 1, last: 9, gap: 6 });
	for (const bad of [0, -1, 1.5, Number.NaN, 8.64e15 + 1]) assert.deepEqual(activityOf([5, bad]), { first: 0, last: 0, gap: 0 });
});

test("定时检查在满期的那一毫秒转为永久，此后不可逆转", () => {
	const s = active(1);
	assert.equal(s.at(15 - 1 / DAY, check()), "none");
	assert.equal(s.at(15, check()), "keep");
	assert.equal(s.phase, "permanent");
	const before = s.state;
	assert.equal(s.at(16, check(), { days: 3650 }), "none");
	assert.equal(s.at(16, said(16)), "none");
	assert.equal(s.at(17, check("missing")), "none");
	assert.equal(s.at(17, scanned), "none");
	assert.equal(s.at(17, preserve), "none");
	assert.equal(s.at(18, removed(18)), "keep");
	assert.equal(s.at(19, removed(18)), "keep");
	assert.deepEqual(s.state, before);
});

test("新活动重新计时，离线、重启和检查本身不影响计时", () => {
	const s = active(1);
	for (const n of [5, 10, 14]) assert.equal(s.at(n, check()), "none");
	assert.equal(s.at(14.5, said(14.5)), "none");
	assert.equal(s.at(28, check()), "none");
	assert.equal(s.at(28, check("unknown")), "none");
	assert.equal(s.at(28.5, check()), "keep");
});

test("较晚上报的活动按发生时间计时", () => {
	const s = active(1);
	assert.equal(s.at(12, said(3)), "none");
	assert.equal(s.at(17, check()), "keep");
});

test("先满期再续聊时先转为永久，连续证据可以来自一批之内", () => {
	const s = active(1);
	assert.equal(s.at(15, said(15)), "keep");
	assert.equal(s.state.last, day(15));

	assert.equal(active(1).at(15, said(15 - 1 / DAY)), "none");
	// 插件停用期间第 12 天和第 30 天有消息。
	assert.equal(active(1).at(30, said(12, 30)), "keep");
	assert.equal(active(1).at(30, said(12, 20, 30)), "none");
});

test("连续活动的判定与分批方式无关", () => {
	for (const days of [
		[3, 9, 20, 33],
		[3, 9, 23, 24],
		[14, 27, 41],
		[2, 15.5, 29.5],
	]) {
		const results = [];
		for (let mask = 0; mask < 2 ** (days.length - 1); mask++) {
			const s = active(1);
			let batch = [];
			days.forEach((n, i) => {
				batch.push(n);
				if (i < days.length - 1 && !(mask & (2 ** i))) return;
				s.at(days.at(-1), said(...batch));
				batch = [];
			});
			results.push(s.phase);
		}
		assert.equal(new Set(results).size, 1, `${days}：${results}`);
	}
});

test("排队的输入早于已记录的回答时，只计其后的间隔", () => {
	const s = active(5);
	assert.equal(s.at(18.9, said(4, 18.9)), "none");
	assert.equal(s.state.doubt, false);
	assert.equal(active(5).at(19, said(4, 19)), "keep");
});

test("首次补录不计历史间隔，扫描完成后按最后一次活动判断", () => {
	const old = session();
	assert.equal(old.at(100, said(1, 2, 40)), "none");
	assert.equal(old.at(100, said(80)), "none");
	assert.equal(old.at(100, check()), "none", "扫描未完成时不判断");
	assert.equal(old.at(100, scanned), "keep");

	const recent = session();
	assert.equal(recent.at(100, said(1, 40, 95)), "none");
	assert.equal(recent.at(100, scanned), "none");
	assert.equal(recent.state.doubt, false);
	assert.equal(recent.at(109, check()), "keep");
});

test("没有活动记录或没有档案时不转为永久", () => {
	const upgraded = session();
	assert.equal(upgraded.at(100, check()), "none");
	assert.equal(upgraded.at(100, scanned), "none");
	assert.equal(upgraded.at(200, check()), "none");
	assert.equal(upgraded.phase, "active");
	assert.equal(upgraded.at(201, removed(201)), "review", "活动时间未知，不能自动删除");

	const filtered = session();
	const none = { recorded: false };
	filtered.at(1, said(1), none);
	assert.equal(filtered.at(1, scanned, none), "none");
	assert.equal(filtered.at(30, check(), none), "none");
	assert.equal(filtered.at(31, said(31), none), "none");
	assert.equal(filtered.state.doubt, false);
	assert.equal(filtered.at(31, preserve, none), "none");
	assert.equal(filtered.at(32, removed(32), none), "none");
	assert.equal(filtered.phase, "active");
	assert.equal(filtered.at(45, check()), "keep", "正文被过滤的活动也参与计时");
});

test("未到期时删除原会话才移除档案，临界值保留", () => {
	const s = active(1);
	assert.equal(s.at(15 - 1 / DAY, removed(15 - 1 / DAY)), "forget");
	assert.equal(s.phase, "forgotten");

	const due = active(1);
	assert.equal(due.at(15, removed(15)), "review");
	assert.equal(due.phase, "unresolved");
});

test("较晚处理的删除按收到时间判断", () => {
	assert.equal(active(1).at(60, removed(10)), "forget");
	assert.equal(active(1).at(60, removed(20)), "review");
});

test("删除事件的时间、归属或扫描状态不可靠时保留档案", () => {
	const s = active(1);
	for (const event of [
		removed(3, false),
		removed(null),
		{ kind: "removed", at: 0, owned: true },
		{ kind: "removed", at: Number.NaN, owned: true },
		removed(9),
	]) {
		const one = session(s.state);
		assert.equal(one.at(3, event), "review");
		assert.equal(one.phase, "unresolved");
	}
	assert.equal(session(s.state).at(Number.NaN, removed(3)), "review");
	const partial = session();
	partial.at(1, said(1));
	assert.equal(partial.at(2, removed(2)), "review", "补录未完成");
});

test("待核实的结论不因重复通知、修改天数或迟到的事件改变，所有者仍可处理", () => {
	const s = active(1);
	s.at(20, removed(20));
	const before = s.state;
	assert.equal(s.at(21, removed(20), { days: 3650 }), "none");
	assert.equal(s.at(21, said(21)), "none");
	assert.equal(s.at(60, check()), "none");
	assert.deepEqual(s.state, before);
	assert.equal(session(before).at(60, preserve), "keep");
	assert.equal(session(before).at(60, forget), "forget");
});

test("收到删除通知后又确认会话存在时，通知视为过时", () => {
	const s = active(1);
	s.at(8, check());
	assert.equal(s.at(8, removed(5)), "review");
	assert.equal(s.phase, "active");
	assert.equal(s.at(9, said(9)), "none");
	assert.equal(s.at(9, removed(5)), "review");
	assert.equal(s.at(23, check()), "keep");
});

test("归档、恢复、缺失和未知状态都不触发删除", () => {
	const s = active(1);
	assert.equal(s.at(3, check("archived")), "none");
	assert.equal(s.at(30, check("archived", false)), "none");
	assert.equal(s.at(30, check("unknown")), "none");
	assert.equal(s.at(30, check("missing")), "review");
	assert.equal(s.phase, "active");
	assert.equal(session(s.state).at(30, check("archived")), "keep", "确认没有遗漏时，归档期间同样到期");
	assert.equal(session(s.state).at(30, check("live")), "keep", "恢复后按原时间计算");
	assert.equal(s.at(30, check("live", false)), "none", "可能有未扫描的活动");
	assert.equal(s.at(30, said(29)), "keep");
});

test("切换对话等不连续的活动不证明到期，可能漏过到期时不自动删除", () => {
	const s = active(1);
	assert.equal(s.at(20, broken(20)), "review");
	assert.equal(s.phase, "active");
	assert.equal(session(s.state).at(21, removed(21)), "review");
	assert.equal(s.at(21, broken(21)), "none", "只提示一次");
	assert.equal(s.at(35, check()), "keep");

	const short = active(1);
	assert.equal(short.at(20, broken(10, 20)), "none");
	assert.equal(short.at(21, broken(0.5, 15)), "none", "另一对话的旧活动");
	assert.equal(short.state.last, day(20));
	assert.equal(short.at(21, removed(21)), "forget");
});

test("修改天数立即按新值判断，不影响已永久的会话", () => {
	const s = active(1);
	assert.equal(s.at(8, check(), { days: 30 }), "none");
	assert.equal(session(s.state).at(20, check(), { days: 30 }), "none");
	assert.equal(session(s.state).at(20, removed(20), { days: 30 }), "forget");
	assert.equal(s.at(8, check(), { days: 7 }), "keep");
	assert.equal(s.at(9, removed(9), { days: 3650 }), "keep");

	assert.equal(active(1).at(2, check(), { days: 1 }), "keep");
	assert.equal(active(1).at(3650, check(), { days: 3650 }), "none");
	assert.equal(active(1).at(3651, check(), { days: 3650 }), "keep");
});

test("天数无效时不转为永久，也不自动删除", () => {
	for (const days of [0, -14, 1.5, 3651, Number.NaN, "14", undefined]) {
		const s = active(1);
		assert.equal(s.at(100, check(), { days }), "none");
		assert.equal(session(s.state).at(100, removed(100), { days }), "review");
		assert.equal(s.at(101, said(101), { days }), "review");
		assert.equal(s.at(102, removed(102)), "review");
	}
});

test("时间无效或在未来的活动按当前时间计时，此后不自动删除", () => {
	for (const bad of [
		{ kind: "activity", continuous: true, ...activityOf([0]) },
		said(400),
		{ kind: "activity", continuous: true, first: day(9), last: day(5), gap: 0 },
		{ kind: "activity", continuous: true, first: day(4), last: day(5), gap: 30 * DAY },
		{ kind: "activity", continuous: true, first: day(4), last: day(5), gap: Number.NaN },
	]) {
		const s = active(1);
		assert.equal(s.at(10, bad), "review");
		assert.equal(s.state.last, day(10));
		assert.equal(session(s.state).at(11, removed(11)), "review");
		assert.equal(s.at(23.9, check()), "none");
		assert.equal(s.at(24, check()), "keep");
	}
});

test("时钟回拨时不作判断，期间的活动从时钟恢复后计时", () => {
	const s = active(10);
	s.at(20, check());
	for (const now of [5, Number.NaN]) {
		assert.equal(session(s.state).at(now, check()), "review");
		assert.equal(session(s.state).at(now, scanned), "review");
	}
	assert.equal(session(s.state).at(12, removed(12)), "review", "回拨后的时间不能证明未到期");
	assert.equal(s.at(5, said(5)), "review");
	assert.equal(s.at(5, said(5.1)), "none");
	assert.equal(s.at(25, check()), "none", "不能按回拨前的活动转为永久");
	assert.equal(s.at(38.9, check()), "none");
	assert.equal(s.at(39, check()), "keep");
});

test("小幅校时不算回拨", () => {
	const minute = 1 / 1440;
	const s = active(10);
	assert.equal(s.at(10 - minute, said(10 + minute)), "none");
	assert.equal(s.state.last, day(10));
	assert.equal(s.state.seen, day(10), "确认时间不倒退");
	assert.equal(s.at(10 - 2 * minute, removed(10 - 2 * minute)), "forget");

	const due = active(1);
	due.at(15, check("live", false));
	assert.equal(due.at(15 - minute, removed(15 - minute)), "review", "以已确认的较晚时间为准");
});

test("所有者可以立即永久收录，手动删除优先于永久且不可撤销", () => {
	const s = session();
	s.at(1, said(1));
	assert.equal(s.at(1, preserve), "keep");
	assert.equal(s.at(2, removed(2)), "keep");
	assert.equal(s.at(3, forget), "forget");
	const before = s.state;
	for (const event of [forget, preserve, said(4), scanned, check(), check("missing"), removed(4)])
		assert.equal(s.at(4, event), "none");
	assert.deepEqual(s.state, before);
	assert.equal(session().at(1, forget, { recorded: false }), "forget", "未收录的会话也可以禁录");
});

test("是否到期按当时生效的天数判断", () => {
	// 第 10 天从 14 天改为 30 天，第 40 天改为 7 天。
	const past = [
		{ days: 14, until: day(10) },
		{ days: 30, until: day(40) },
	];
	const facts = { days: 7, past };
	assert.equal(dueAt(day(-5), facts), day(9));
	// 第 10 天整已改用 30 天，不再按 14 天到期。
	assert.equal(dueAt(day(-4), facts), day(26));
	assert.equal(dueAt(day(5), facts), day(35));
	// 改短时已超过新的天数，从改动时起算到期。
	assert.equal(dueAt(day(20), facts), day(40));
	assert.equal(dueAt(day(38), facts), day(45));
	assert.equal(dueAt(day(0), { days: 0 }), undefined);
	assert.equal(dueAt(day(0), { days: 0, past: [{ days: 14, until: day(20) }] }), day(14));
});

test("延长天数后，此前已到期的会话仍转为永久，且不因删除原会话而移除档案", () => {
	const longer = { days: 30, past: [{ days: 14, until: day(16) }] };
	assert.equal(active(1).at(17, check(), longer), "keep");
	assert.equal(active(1).at(17, said(17), longer), "keep");
	const gone = active(1);
	assert.equal(gone.at(17, removed(17), longer), "review");
	assert.equal(gone.phase, "unresolved");
	// 改动时尚未到期的会话按新的天数计算。
	assert.equal(active(3).at(18, check(), longer), "none");
	assert.equal(active(3).at(18, removed(18), longer), "forget");
});

test("一批之内的长间隔不知道在改动天数之前还是之后时，只标为待核实", () => {
	const changed = { days: 30, past: [{ days: 14, until: day(20) }] };
	const unclear = active(1);
	assert.equal(unclear.at(40, said(2, 22, 35), changed), "review");
	assert.equal(unclear.state.doubt, true);
	assert.equal(active(1).at(60, said(2, 35, 50), changed), "keep");
	assert.equal(active(1).at(40, said(2, 12, 25, 35), changed), "none");
	// 改动之后的间隔只按新的天数判断。
	assert.equal(active(21).at(50, said(22, 45), changed), "none");
});
