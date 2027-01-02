import assert from "node:assert/strict";
import test from "node:test";
import { homesIndicator, isLive, lagOf, lagText, pollInterval } from "../packages/core/sync-status.ts";

const now = Date.UTC(2026, 8, 10);
const minute = 60_000;
const live = {
	device: "desk",
	devices: [{ device: "desk", online: true, lastSeen: now }],
	lastSync: now,
	status: "ready",
	transport: "homes",
};

test("设置页的设备状态要求近期同步成功且本机在线", () => {
	assert.equal(isLive(live, now), true);
	assert.equal(homesIndicator(live, now).key, "homesOnline");
	for (const devices of [undefined, [], [{ device: "desk", online: false }], [{ device: "laptop", online: true }]]) {
		const status = { ...live, devices };
		assert.equal(isLive(status, now), false);
		assert.equal(homesIndicator(status, now).key, "homesUnknown");
	}
	assert.equal(isLive({ ...live, lastSync: 0 }, now), false);
	assert.equal(isLive({ ...live, status: "error" }, now), false);
	assert.equal(isLive(live, now + 2 * minute - 1), true);
	assert.equal(isLive(live, now + 2 * minute), false);
	assert.equal(homesIndicator(live, now + 2 * minute).key, "homesDelayed");
	assert.equal(homesIndicator({ ...live, status: "error" }, now + 2 * minute).key, "homesAttention");
});

test("同步延迟按分钟、小时、天取整，旧模式使用绝对时间", () => {
	const text = (...args) => args;
	assert.deepEqual(lagOf(0, now), { kind: "none" });
	assert.deepEqual(lagText(text, { ...live, lastSync: 0 }, now), ["never"]);
	assert.deepEqual(lagText(text, live, now - minute), ["syncedNow"]);
	assert.deepEqual(lagText(text, live, now + minute), ["syncedMinutes", 1]);
	assert.deepEqual(lagText(text, live, now + 60 * minute - 1), ["syncedMinutes", 59]);
	assert.deepEqual(lagText(text, live, now + 60 * minute), ["syncedHours", 1]);
	assert.deepEqual(lagText(text, live, now + 24 * 60 * minute), ["syncedDays", 1]);
	assert.deepEqual(lagText(text, { ...live, transport: "folder" }, now), ["syncedAt", now]);
});

test("同步和补录期间每三秒刷新，其余时间只在 Homes 模式轮询", () => {
	assert.equal(pollInterval(undefined), undefined);
	for (const transport of ["homes", "github", "folder", undefined]) {
		const status = { ...live, transport };
		assert.equal(pollInterval(status), transport === "homes" ? 30_000 : undefined);
		assert.equal(pollInterval(status, true), 3000);
		assert.equal(pollInterval({ ...status, status: "syncing" }), 3000);
	}
});
