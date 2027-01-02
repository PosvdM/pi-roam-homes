// 收录状态、页内永久收录与删除、等待天数设置的整页测试。
// 页面和契约取自正式构建产物，服务端为模拟实现，不覆盖正式服务端的事务、同步和来源核对。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { admin, method, obj, str, viewer, withTicks } from "@earendil-works/pi-roam/v1";
import { Around, Defaults, Grant, messages, Overview, Query, Results } from "../packages/chronicle/contract.ts";
import { chronicle } from "../packages/chronicle/plugin.ts";
import { copyBuiltChronicle } from "./browse-page-fixtures.mjs";
import {
	Browse,
	callThing,
	createTempWorkspace,
	ctx,
	DESKTOP,
	openBrowsePage,
	owner,
	PHONE,
	person,
	targetPath,
	thingsStore,
	waitUntil,
} from "./browse-page-harness.mjs";
import {
	createRetentionStore,
	DUE,
	LEGACY_ID,
	OPS,
	OWN_DEVICE,
	OWN_TEXT,
	PEER_DEVICE,
	PEER_TEXT,
	REMOVING_ID,
	retentionOps,
	SHARED_ID,
	UNKNOWN_ID,
	UNRESOLVED_ID,
} from "./retention-page-fixtures.mjs";

/** 已发布的 Archive 第 2 版契约。 */
const session = str({ min: 1, max: 100 });
const ArchiveV2 = chronicle.thing("archive", {
	version: 2,
	seed: { name: "Chronicle", input: {} },
	methods: {
		search: method(Query, Results),
		read: method(Around, Results),
		status: method(obj({}), Overview),
		grant: method(Grant, Overview),
		defaults: method(Defaults, Overview),
		inherit: method(obj({ session }), Overview),
		rescan: method(obj({}), Overview),
		forget: method(obj({ session }), Overview),
		sync: method(obj({}), Overview),
	},
	ticks: {
		query: { label: messages.message("search"), gives: ["search", "read"], atLeast: viewer },
		manage: {
			label: messages.message("manage"),
			for: "people",
			gives: ["status", "grant", "defaults", "inherit", "rescan", "forget", "sync"],
			atLeast: admin,
		},
	},
});
let workspace;
let seq = 0;

before(async () => {
	workspace = await createTempWorkspace("retention-page-");
});
after(async () => {
	await workspace?.cleanup();
});

/** 以模拟服务端打开页面，并返回本组测试共用的操作。 */
async function open(t, options) {
	seq += 1;
	const stateDir = join(workspace.dir, `state-${seq}`);
	await mkdir(stateDir);
	const store = await createRetentionStore(stateDir);
	const plugin = await copyBuiltChronicle(
		resolve(import.meta.dirname, "../dist/chronicle"),
		join(workspace.dir, `chronicle-${seq}`),
	);
	await writeFile(join(plugin, "server.ts"), store.server);
	const h = await openBrowsePage(t, { plugins: [plugin], ownServer: "测试使用模拟的编年史服务端", ...options });
	return { ...(await retentionOps(h)), store };
}

test("所有者在来源设备上永久收录和删除，取消不写入，同 ID 的其他设备档案不受影响", async (t) => {
	const p = await open(t, { as: owner, viewport: DESKTOP });
	const { b, store } = p;
	await p.list();
	await p.setLocale("zh-Hans");
	assert.equal(await p.count("[data-chronicle-row-status]"), 0, "列表默认关闭收录状态显示");
	await p.setShowStatus(true);
	await p.has(p.rowOf(OWN_DEVICE, SHARED_ID), "尚未永久收录");
	assert.match(await p.textOf(p.rowOf(PEER_DEVICE, SHARED_ID)), /· 永久收录/);
	assert.equal(await p.count(OPS), 0, "列表只显示状态");

	await p.read(OWN_DEVICE, SHARED_ID);
	assert.match(await p.textOf("[data-chronicle-retention]"), /尚未永久收录 · 如无新消息，预计 2031年3月4日.* 永久收录/);
	const keepText = await p.ask("keep");
	assert.match(keepText, new RegExp(`来源：本机（${OWN_DEVICE}） · 会话 ${SHARED_ID}`));
	assert.match(keepText, /即使从 Pi 中删除原会话，档案也会保留/);
	assert.match(keepText, /GitHub/);
	await p.cancel("keep");
	assert.deepEqual(await store.calls(), [], "取消后不应写入");

	await p.ask("keep");
	await p.accept("keep");
	await p.shown('[data-chronicle-curate-notice="kept"]');
	await p.shown('[data-chronicle-retention="permanent"]');
	assert.match(await p.textOf("[data-chronicle-retention]"), /永久收录 · 等待同步/, "尚未确认时不应显示为已同步");
	assert.equal(await p.count("[data-chronicle-keep]"), 0, "已永久收录后不再显示该操作");
	assert.deepEqual(await store.calls(), [{ method: "keep", args: { device: OWN_DEVICE, session: SHARED_ID, revision: "rev-1" } }]);

	await p.setLocale("en");
	await p.has("[data-chronicle-retention]", "Kept permanently · waiting to sync");
	const removeEnglish = await p.ask("remove");
	assert.match(removeEnglish, /Source: this device \(desk-main\)/);
	assert.match(removeEnglish, /original session in Pi is not/);
	assert.doesNotMatch(removeEnglish.replaceAll("本机待收录会话", ""), /[\u4e00-\u9fff]/);
	await p.cancel("remove");
	await p.setLocale("zh-Hans");
	const removeText = await p.ask("remove");
	assert.match(removeText, /只删除档案，不删除 Pi 中的原会话。此会话今后不再收录/);
	assert.match(removeText, /其他副本、备份和 Git 历史无法抹除/);
	assert.match(removeText, /无法撤销/);
	await p.accept("remove");
	await p.shown('[data-chronicle-blank="removed"]');
	assert.doesNotMatch(await b.evaluate("document.body.innerText"), new RegExp(`${OWN_TEXT}|本机待收录会话`));
	assert.equal(await p.count(OPS), 0);
	assert.deepEqual((await store.calls()).at(-1), {
		method: "remove",
		args: { device: OWN_DEVICE, session: SHARED_ID, revision: "rev-2" },
	});

	await p.back();
	await p.shown(p.rowOf(PEER_DEVICE, SHARED_ID));
	assert.equal(await p.count(p.rowOf(OWN_DEVICE, SHARED_ID)), 0);
	await p.read(PEER_DEVICE, SHARED_ID);
	assert.match(await p.textOf("[data-chronicle-messages]"), new RegExp(PEER_TEXT));
	await p.noUnexpectedModal();
	p.assertNoCleanErrors();
});

test("其他设备、旧传输、未核实和缺少状态的会话按已知信息显示，不提供越权操作", async (t) => {
	const p = await open(t, { as: owner, viewport: DESKTOP });
	await p.list();
	await p.setLocale("zh-Hans");
	await p.setShowStatus(true);
	await p.has(p.rowOf(PEER_DEVICE, LEGACY_ID), "永久状态未确认");
	await p.has(p.rowOf(OWN_DEVICE, UNKNOWN_ID), "永久状态未确认");

	await p.has(p.rowOf(OWN_DEVICE, REMOVING_ID), "· 等待移除");
	assert.doesNotMatch(await p.textOf(p.rowOf(OWN_DEVICE, REMOVING_ID)), /永久/);

	const cases = [
		{ at: [OWN_DEVICE, REMOVING_ID], text: "等待移除 · 原会话已从 Pi 中删除，核实后移除档案", ops: 0 },
		{ at: [PEER_DEVICE, SHARED_ID], text: `永久收录 · 请在来源设备 ${PEER_DEVICE} 上操作`, ops: 0 },
		{ at: [PEER_DEVICE, LEGACY_ID], text: `永久状态未确认 · 请在来源设备 ${PEER_DEVICE} 上操作`, ops: 0 },
		{ at: [OWN_DEVICE, LEGACY_ID], text: "永久收录 · 仅在本机记录", ops: 1 },
		{ at: [OWN_DEVICE, UNRESOLVED_ID], text: "尚未永久收录 · 等待核实，可手动永久收录", ops: 2 },
		{ at: [OWN_DEVICE, UNKNOWN_ID], text: "永久状态未确认", ops: 0 },
	];
	for (const { at, text, ops } of cases) {
		await p.read(...at);
		await p.has("[data-chronicle-retention]", text);
		assert.doesNotMatch(await p.textOf("[data-chronicle-retention]"), /Homes 已确认/);
		assert.equal(await p.count(OPS), ops, text);
		await p.back();
	}

	// 到预计时间后仍未转为永久，不再显示日期，也不等服务端返回新状态。
	const dueIn = (ms) =>
		p.store.change((state) => {
			state.rows.find((row) => row.device === OWN_DEVICE && row.session === SHARED_ID).retention.due = Date.now() + ms;
		});
	const state = "[data-chronicle-retention='active']";
	await dueIn(-1000);
	await p.read(OWN_DEVICE, SHARED_ID);
	await p.has(state, "尚未永久收录 · 等待核实，可手动永久收录");
	assert.doesNotMatch(await p.textOf(state), /预计|\d/);
	assert.equal(await p.count(OPS), 2);
	await dueIn(4000);
	await p.poll();
	await p.has(state, "预计");
	await p.has(state, "等待核实，可手动永久收录");
	await p.setLocale("en");
	await p.has(state, "Not permanent yet · waiting for verification; you can keep it permanently now");
	assert.deepEqual(await p.store.calls(), []);

	// 所有者绕过页面直接调用时，同样不能收录等待移除的档案，也不能操作其他设备的档案。
	const before = await p.store.load();
	const me = await owner(p.server, ctx);
	const call = (method, device, session) =>
		callThing(p.server, me, Browse, "curate", method, { device, session, revision: "rev-1" });
	assert.deepEqual(await call("keep", OWN_DEVICE, REMOVING_ID), { status: "stale" });
	for (const method of ["keep", "remove"]) await assert.rejects(() => call(method, PEER_DEVICE, SHARED_ID), /来源设备/);
	assert.deepEqual(await p.store.load(), before);
	p.assertNoCleanErrors();
});

test("预计时间的计时：已过期不再计时，临界时更新一次，很远的时间不溢出，改期和离开会话时清除", async (t) => {
	const p = await open(t, { as: owner, viewport: DESKTOP });
	const { b } = p;
	const state = "[data-chronicle-retention='active']";
	const dueAt = (due) =>
		p.store.change((each) => {
			each.rows.find((row) => row.device === OWN_DEVICE && row.session === SHARED_ID).retention.due = due;
		});
	const wait = (ms) => b.evaluate(`new Promise((done) => setTimeout(done, ${ms}))`);
	// 记录页面设置和清除的定时器。回调前停顿 2 毫秒，模拟较慢的设备：同一毫秒内的重复更新会被 React 忽略，掩盖持续更新。
	const watch = () =>
		b.evaluate(`(() => {
			const { setTimeout: set, clearTimeout: clear } = window;
			const timers = (window.__timers = new Map());
			window.setTimeout = (run, ms, ...args) => {
				const id = set(() => {
					timers.get(id).open = false;
					for (const start = performance.now(); performance.now() - start < 2; );
					run(...args);
				}, ms);
				timers.set(id, { ms: Number(ms) || 0, open: true });
				return id;
			};
			window.clearTimeout = (id) => { if (timers.has(id)) timers.get(id).open = false; clear(id); };
		})()`);
	const timers = () => b.evaluate("[...window.__timers.values()]");
	const longest = 2 ** 31 - 1;
	const far = async () => (await timers()).filter(({ ms }) => ms === longest);
	/** 半秒内新设的定时器数量。持续更新时会有上百个。 */
	const busy = async () => {
		const before = (await timers()).length;
		await wait(500);
		return (await timers()).length - before;
	};
	await p.list();
	await p.setLocale("zh-Hans");
	await watch();

	await dueAt(Date.now() - 1000);
	await p.read(OWN_DEVICE, SHARED_ID);
	await p.has(state, "等待核实");
	const idle = await busy();
	assert.ok(idle < 20, `过期后半秒内设置了 ${idle} 个定时器`);

	// 改为很远的时间：只设一个不超过上限的定时器，不会立即触发。
	await dueAt(DUE);
	await p.poll();
	await p.has(state, "预计");
	assert.ok((await busy()) < 20);
	assert.deepEqual(await far(), [{ ms: longest, open: true }]);
	await p.has(state, "预计");

	// 提前后清除旧定时器，到时更新一次，之后不再计时。
	await dueAt(Date.now() + 2500);
	await p.poll();
	await b.wait("[...window.__timers.values()].every(({ ms, open }) => ms !== 2147483647 || !open)");
	await p.has(state, "预计");
	await p.has(state, "等待核实");
	assert.ok((await busy()) < 20);

	// 到时之前推迟，原来的时间不再生效。
	const near = Date.now() + 2500;
	await dueAt(near);
	await p.poll();
	await p.has(state, "预计");
	await dueAt(DUE);
	await p.poll();
	await b.wait("[...window.__timers.values()].some(({ ms, open }) => ms === 2147483647 && open)");
	await wait(Math.max(near - Date.now(), 0) + 300);
	await p.has(state, "预计");

	// 离开会话后清除，打开其他会话时按该会话的状态显示。
	await p.back();
	assert.ok((await far()).every(({ open }) => !open));
	await p.read(OWN_DEVICE, LEGACY_ID);
	await p.has("[data-chronicle-retention]", "永久收录 · 仅在本机记录");
	assert.ok((await far()).every(({ open }) => !open));
	assert.ok((await busy()) < 20);
	p.assertNoCleanErrors();
});

test("档案变化后旧确认失效或被拒绝，刷新后须重新确认，失败和迟到的结果不会误导", async (t) => {
	const p = await open(t, { as: owner, viewport: DESKTOP });
	const { b, store } = p;
	const own = (state) => state.rows.find((row) => row.device === OWN_DEVICE && row.session === SHARED_ID);
	const add = (entry, text) =>
		store.change((state) => {
			const row = own(state);
			row.rev += 1;
			row.messages.push({ conversation: "conv-1", entry, at: row.messages.at(-1).at + 1, role: "user", text });
		});
	await p.list();
	await p.setLocale("zh-Hans");
	await p.read(OWN_DEVICE, SHARED_ID);

	// 服务端报错时显示原因，重新读取状态后仍可再次操作。
	await store.change((state) => {
		state.failure = "模拟写入失败";
	});
	await p.ask("keep");
	await p.accept("keep");
	await p.has('[data-chronicle-curate-notice="failed"]', "模拟写入失败");
	await p.gone("[data-chronicle-curate-confirm]");
	await p.shown('[data-chronicle-retention="active"]');
	const failed = { method: "keep", args: { device: OWN_DEVICE, session: SHARED_ID, revision: "rev-1" } };
	assert.deepEqual(await store.calls(), [failed], "失败后不应自动重试");
	await store.change((state) => {
		delete state.failure;
	});

	// 确认期间刷新到新消息，确认自动取消。
	await p.ask("remove");
	await add(3, "确认期间的新消息");
	await p.poll();
	await p.shown('[data-chronicle-curate-notice="expired"]');
	await p.has("[data-chronicle-messages]", "确认期间的新消息");
	assert.equal(await p.count("[data-chronicle-curate-confirm]"), 0);
	assert.deepEqual(await store.calls(), [failed]);

	// 确认期间变为等待移除：两种确认都取消，操作隐藏。版本未变时同样如此。
	const original = own(await store.load()).retention;
	for (const [kind, step] of [
		["keep", 0],
		["remove", 1],
	]) {
		await p.ask(kind);
		await store.change((state) => {
			const row = own(state);
			row.rev += step;
			row.retention = { phase: "removing", sync: "unknown", transport: "homes" };
		});
		await p.poll();
		await p.shown('[data-chronicle-retention="removing"]');
		await p.shown('[data-chronicle-curate-notice="expired"]');
		assert.equal(await p.count("[data-chronicle-curate-confirm]"), 0);
		assert.equal(await p.count(OPS), 0);
		await store.change((state) => {
			const row = own(state);
			row.rev -= step;
			row.retention = original;
		});
		await p.poll();
		await p.shown('[data-chronicle-retention="active"]');
		assert.equal(await p.count("[data-chronicle-curate-confirm]"), 0, "恢复后须重新确认");
	}
	await p.setLocale("en");
	await p.back();
	await p.setShowStatus(true);
	await p.has(p.rowOf(OWN_DEVICE, REMOVING_ID), "Waiting to be removed");
	await p.read(OWN_DEVICE, REMOVING_ID);
	await p.has(
		"[data-chronicle-retention]",
		"Waiting to be removed · the original session was deleted from Pi; the archive will be removed after verification",
	);
	await p.back();
	await p.setLocale("zh-Hans");
	await p.read(OWN_DEVICE, SHARED_ID);
	assert.deepEqual(await store.calls(), [failed]);

	// 页面尚未刷新时确认，服务端拒绝后只刷新，不自动重试。
	await p.ask("remove");
	await add(4, "提交前的新消息");
	await p.accept("remove");
	await p.shown('[data-chronicle-curate-notice="stale"]');
	await p.has("[data-chronicle-messages]", "提交前的新消息");
	await p.gone("[data-chronicle-curate-confirm]");
	assert.deepEqual(await store.calls(), [
		failed,
		{ method: "remove", args: { device: OWN_DEVICE, session: SHARED_ID, revision: "rev-2" } },
	]);

	// 删除前发出的读取在删除后才返回，不能重新显示档案。
	await store.hold();
	await p.poll();
	await waitUntil(() => existsSync(store.held), "等待旧读取挂起");
	await p.ask("remove");
	await p.accept("remove");
	await p.shown('[data-chronicle-blank="removed"]');
	await store.release();
	await waitUntil(() => existsSync(store.returned), "等待旧读取返回");
	await p.poll();
	await b.evaluate("new Promise((done) => setTimeout(done, 300))");
	await p.shown('[data-chronicle-blank="removed"]');
	assert.doesNotMatch(await b.evaluate("document.body.innerText"), new RegExp(OWN_TEXT));
	await p.back();
	await p.shown(p.rowOf(PEER_DEVICE, SHARED_ID));
	assert.equal(await p.count(p.rowOf(OWN_DEVICE, SHARED_ID)), 0);

	// 档案已在别处删除。
	await p.read(OWN_DEVICE, UNRESOLVED_ID);
	await p.ask("keep");
	await store.change((state) => {
		state.rows = state.rows.filter((row) => row.session !== UNRESOLVED_ID);
	});
	await p.accept("keep");
	await p.shown('[data-chronicle-blank="gone"]');
	assert.equal(await p.count(OPS), 0);
	p.assertNoCleanErrors();
});

test("手机上状态和确认完整可见，可反悔后再操作", async (t) => {
	const p = await open(t, { as: owner, viewport: PHONE });
	await p.list();
	await p.fitsViewport();
	for (const locale of ["zh-Hans", "en"]) {
		await p.setLocale(locale);
		await p.read(OWN_DEVICE, SHARED_ID);
		await p.fitsViewport();
		for (const kind of ["keep", "remove"]) {
			await p.ask(kind);
			if (process.env.RETENTION_SHOTS) await p.b.screenshot(join(process.env.RETENTION_SHOTS, `${locale}-${kind}.png`));
			await p.cancel(kind);
		}
		await p.back();
	}
	assert.deepEqual(await p.store.calls(), []);
	await p.read(OWN_DEVICE, SHARED_ID);
	await p.ask("keep");
	await p.accept("keep");
	await p.shown('[data-chronicle-retention="permanent"]');
	p.assertNoCleanErrors();
});

test("非所有者管理员看不到操作，直接调用也被拒绝", async (t) => {
	const p = await open(t, {
		as: async (server, c) => {
			const { pi } = await thingsStore(server.host, c);
			return person(server, { name: "虚构管理员", in: [pi], role: "admin" }, c);
		},
		viewport: DESKTOP,
	});
	await p.page.open(targetPath([p.pi], { kind: "thing", workspace: p.pi, thing: p.browse }));
	await p.shown('[data-chronicle-blank="denied"]');
	assert.equal(await p.count(OPS), 0);
	assert.doesNotMatch(await p.b.evaluate("document.body.innerText"), new RegExp(`${OWN_TEXT}|${OWN_DEVICE}`));
	const client = await p.server.client(p.page.as, ctx);
	try {
		for (const method of ["keep", "remove"]) {
			await assert.rejects(
				() =>
					client.root(async (root) => {
						const held = await root.get(Browse.contract, { workspace: p.pi, thing: p.browse });
						return withTicks(held, "curate")[method]({ device: OWN_DEVICE, session: SHARED_ID, revision: "rev-1" }, root);
					}, ctx),
				/所有者/,
			);
		}
	} finally {
		await client.close(ctx);
	}
	assert.deepEqual(await p.store.calls(), []);
	p.assertNoCleanErrors();
});

test("高级设置中的天数：调短须确认，越界和冲突不写入，调长直接保存", async (t) => {
	const p = await open(t, { as: owner, viewport: PHONE });
	const { b, store } = p;
	const input = "[data-chronicle-retention-days]";
	const confirm = "[data-chronicle-retention-confirm]";
	const days = (value) => p.shown(`[data-chronicle-retention-days="${value}"]`);
	const visibleError = (pattern) =>
		b.wait(
			`[...document.querySelectorAll('[data-error-line]')].some((el) => el.checkVisibility() && ${pattern}.test(el.innerText))`,
		);
	const save = async (value) => {
		await p.replaceInput(input, value);
		await b.click("[data-chronicle-retention-save]");
	};
	await p.page.open(targetPath([p.pi], { kind: "thing", workspace: p.pi, thing: p.archive }, { kind: "settings" }));
	await p.shown('[data-homes-fold="advanced"]');
	await p.setLocale("zh-Hans");
	assert.equal(await p.count(input), 0, "天数只在展开高级设置后显示");
	await b.click('[data-homes-fold="advanced"]');
	await days(14);
	assert.equal(await b.evaluate(`document.querySelector('${input}').value`), "14");
	assert.equal(await p.count("[data-chronicle-retention-save]"), 0, "未修改时不显示保存");
	assert.match(
		await b.evaluate(`document.querySelector('${input}').labels[0].innerText`),
		/编年史收录的本机会话[\s\S]*在 Pi 中归档的会话不会自动永久收录/,
	);

	for (const value of ["0", "3651", "1.5", "-3", "abc"]) {
		await save(value);
		await visibleError("/请输入 1 至 3,?650 的整数/");
	}
	assert.deepEqual(await store.calls(), [], "越界时不应写入");

	await save("7");
	await p.shown(`${confirm} [data-homes-accept]`);
	assert.match(await p.textOf(confirm), /缩短为 7 天[\s\S]*可能立即永久收录。之后调长天数不会撤销[\s\S]*GitHub/);
	await p.noUnexpectedModal();
	await p.fitsViewport();
	await b.click(`${confirm} [data-homes-cancel]`);
	await p.gone(confirm);
	assert.deepEqual(await store.calls(), [], "取消后不应写入");
	await b.click("[data-chronicle-retention-save]");
	await p.shown(`${confirm} [data-homes-accept]`);
	// 修改输入后，原确认失效。
	await p.replaceInput(input, "5");
	await p.gone(confirm);
	await b.click("[data-chronicle-retention-save]");
	await p.shown(`${confirm} [data-homes-accept]`);
	await b.click(`${confirm} [data-homes-accept]`);
	await days(5);
	await p.gone(confirm);
	assert.deepEqual(await store.calls(), [{ method: "setRetention", args: { days: 5, revision: "days-1" } }]);

	// 别处已更改：拒绝写入，显示最新值，保留输入，由用户重新保存。
	await p.replaceInput(input, "30");
	await store.change((state) => {
		state.days = 20;
		state.daysRev += 1;
	});
	await b.click("[data-chronicle-retention-save]");
	await visibleError("/已在别处更改/");
	await days(20);
	assert.equal(await b.evaluate(`document.querySelector('${input}').value`), "30");
	await b.click("[data-chronicle-retention-save]");
	await days(30);
	assert.deepEqual(
		(await store.calls()).map(({ args }) => args),
		[
			{ days: 5, revision: "days-1" },
			{ days: 30, revision: "days-2" },
			{ days: 30, revision: "days-3" },
		],
	);
	await p.setLocale("en");
	await p.has("body", "Days without new messages");
	await p.fitsViewport();

	// 仍持有第 2 版契约的一方可以继续使用原有方法，但没有天数设置。
	const client = await p.server.client(p.page.as, ctx);
	try {
		await client.root(async (root) => {
			const held = await root.get(ArchiveV2.contract, { workspace: p.pi, thing: p.archive });
			const manage = withTicks(held, "manage");
			assert.equal((await manage.status({}, root)).device, OWN_DEVICE);
			assert.equal(manage.setRetention, undefined);
		}, ctx);
	} finally {
		await client.close(ctx);
	}
	p.assertNoCleanErrors();
});
