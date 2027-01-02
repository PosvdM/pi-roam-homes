// 正式编年史插件与独立 Homes 服务下的收录管理整页测试。插件取自未改动的构建产物，会话由脚本模型产生。
// 不覆盖自动到期判定。
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { withTicks } from "@earendil-works/pi-roam/v1";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { Library } from "../packages/chronicle/library.ts";
import { directory } from "../packages/core/config.ts";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import {
	ALPHA_ONLY_MARKER,
	BETA_ONLY_MARKER,
	copyBuiltChronicle,
	SHARED_SESSION_ID,
	startSeededHomes,
} from "./browse-page-fixtures.mjs";
import {
	Archive,
	Browse,
	callThing,
	createRecentSession,
	createTempWorkspace,
	ctx,
	DESKTOP,
	enableHomesChronicle,
	openBrowsePage,
	owner,
	PHONE,
	startLoopbackTrap,
	TEST_MODEL_PROVIDER,
	targetPath,
	waitUntil,
} from "./browse-page-harness.mjs";
import { OPS, retentionOps } from "./retention-page-fixtures.mjs";

const OWN = "desk-alpha";
const PEER = "laptop-beta";
let workspace;
let trap;
let seq = 0;

before(async () => {
	workspace = await createTempWorkspace("retention-homes-");
	trap = await startLoopbackTrap();
});
after(async () => {
	await trap?.close();
	await workspace?.cleanup();
});

/** 每个测试使用单独的 Homes 服务，删除档案不影响其他测试。 */
async function seed(t, options) {
	seq += 1;
	const homes = await startSeededHomes(join(workspace.dir, `homes-${seq}`), trap.origin, options);
	t.after(() => homes.close());
	return homes;
}

/** `prepare` 在插件首次打开本机档案库之前执行。 */
async function open(t, viewport, { homes, device = OWN, prepare } = {}) {
	homes ??= await seed(t);
	seq += 1;
	const plugin = await copyBuiltChronicle(
		resolve(import.meta.dirname, "../dist/chronicle"),
		join(workspace.dir, `chronicle-${seq}`),
	);
	const h = await openBrowsePage(t, {
		plugins: [plugin, TEST_MODEL_PROVIDER],
		as: owner,
		viewport,
		ownServer: "测试会接入独立的 Homes 服务并修改档案",
	});
	await prepare?.(directory("chronicle", h.server.dataDir, h.server.home), homes);
	await enableHomesChronicle(h.server, plugin, homes, device, homes.totalSessions);
	const me = await owner(h.server, ctx);
	return {
		...(await retentionOps(h)),
		homes,
		/** 设置 `RETENTION_SHOTS` 时保存界面预览。 */
		shoot: async (name) => {
			if (process.env.RETENTION_SHOTS) await h.browser.screenshot(join(process.env.RETENTION_SHOTS, `${name}.png`));
		},
		browseCall: (method, args) => callThing(h.server, me, Browse, "view", method, args),
		manage: (method, args) => callThing(h.server, me, Archive, "manage", method, args),
		/** 原会话在 Pi 中的消息条目。 */
		chat: async (session) => {
			const client = await h.server.client(me, ctx);
			try {
				return await client.root(async (root) => {
					const conversation = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
					return (await withTicks(conversation, "read").entries({ limit: 20 }, root)).items.map((entry) => entry.kind);
				}, ctx);
			} finally {
				await client.close(ctx);
			}
		},
	};
}

test("正式服务端：手动永久收录，取消删除不改动，确认删除后正文和列表消失且不再补录，原会话保留", async (t) => {
	const p = await open(t, DESKTOP);
	const { b } = p;
	const prompt = "星港日志正文-REAL-701";
	const reply = "星港日志回复-REAL-702";
	const session = await createRecentSession(p.server, { name: "星港日志", prompt, reply });
	const original = await p.chat(session);
	const target = { device: OWN, session };
	const detail = () => p.browseCall("messages", { ...target, direction: "older" });
	await p.manage("grant", { session, archive: "all", read: false });
	await waitUntil(async () => {
		const { messages, retention } = await detail();
		return messages.length === 2 && retention?.phase === "active" && retention.due !== undefined;
	}, "等待会话收录并核实最后活动");

	await p.list();
	await p.setLocale("zh-Hans");
	await p.setShowStatus(true);
	await p.has(p.rowOf(OWN, session), "尚未永久收录");
	await p.read(OWN, session);
	await p.has("[data-chronicle-messages]", reply);
	assert.match(await p.textOf("[data-chronicle-retention]"), /尚未永久收录 · 如无新消息，预计 .+ 永久收录/);

	// 取消删除后，档案和版本均不变。
	const before = await detail();
	await p.ask("remove");
	await p.cancel("remove");
	assert.deepEqual(await detail(), before);

	// 页面读取后收录设置改变，旧版本被拒绝，刷新后须重新确认。
	await p.manage("setRetention", { ...(await p.manage("retention", {})), days: 20 });
	await p.ask("keep");
	await p.accept("keep");
	await p.shown('[data-chronicle-curate-notice="stale"]');
	assert.equal((await detail()).retention.phase, "active", "版本过期时不应永久收录");
	await b.wait(`document.querySelector('[data-chronicle-keep]')?.getAttribute('aria-disabled') !== 'true'`);
	await p.ask("keep");
	await p.accept("keep");
	await p.shown('[data-chronicle-curate-notice="kept"]');
	await p.has('[data-chronicle-retention="permanent"]', "永久收录 · 仅在本机记录");
	assert.equal((await detail()).retention.phase, "permanent");
	await p.list();
	await p.setShowStatus(true);
	await p.has(p.rowOf(OWN, session), "· 永久收录");
	await p.read(OWN, session);
	await p.shown('[data-chronicle-retention="permanent"]');
	assert.equal(await p.count("[data-chronicle-keep]"), 0);

	// 永久档案同样可以明确删除。
	await p.ask("remove");
	await p.shoot("desktop-remove");
	await p.accept("remove");
	await p.shown('[data-chronicle-blank="removed"]');
	assert.ok(!(await b.evaluate("document.body.innerText")).includes(reply), "删除后正文应消失");
	assert.deepEqual((await detail()).messages, []);
	await p.back();
	await p.shown(p.rowOf(PEER, SHARED_SESSION_ID));
	assert.equal(await p.count(p.rowOf(OWN, session)), 0);

	// 禁录到达 Homes 后，服务端也拒绝再次写入。
	await waitUntil(async () => {
		const { status, pending } = await p.manage("status", {});
		return status === "ready" && pending === 0;
	}, "等待禁录标记发出");
	const again = await fetch(`${p.homes.url}${homesPaths.chronicle}`, {
		method: "POST",
		headers: { authorization: `Bearer ${p.homes.tokens[OWN]}`, "content-type": "application/json", "x-homes-checkpoint": "0" },
		body: JSON.stringify({
			key: "after-remove",
			data: {
				kind: "page",
				session,
				conversation: "conv-again",
				messages: [{ entry: 1, at: 1_760_000_000_000, role: "user", text: "不应写入" }],
			},
		}),
	});
	assert.equal(again.status, 409);
	assert.equal((await again.json()).error, "forgotten");

	// 开启自动归档并重新扫描，已删除的会话不再补录。同时新建的会话用于确认扫描已经生效。
	const other = await createRecentSession(p.server, { name: "对照会话", prompt: "对照正文", reply: "对照回复" });
	await p.manage("defaults", { archive: true, read: false });
	await p.manage("rescan", {});
	await waitUntil(async () => {
		const { progress } = await p.manage("status", {});
		const { sessions } = await p.browseCall("sessions", { limit: 50 });
		return !progress.running && sessions.some((row) => row.session === other && row.count === 2);
	}, "等待对照会话补录完成");
	assert.deepEqual((await detail()).messages, []);
	await p.list();
	await p.shown(p.rowOf(OWN, other));
	assert.equal(await p.count(p.rowOf(OWN, session)), 0);

	// 原会话仍可打开，内容不变。
	assert.deepEqual(await p.chat(session), original);
	await p.page.open(`/w/${p.pi}/${session}`);
	await p.has("body", reply);
	assert.ok((await b.evaluate("document.body.innerText")).includes(prompt));
	p.assertNoCleanErrors();
});

test("正式服务端：删除本机档案不影响其他设备同 ID 的档案", async (t) => {
	const p = await open(t, DESKTOP);
	await p.list();
	await p.setLocale("zh-Hans");
	await p.read(PEER, SHARED_SESSION_ID);
	await p.has("[data-chronicle-retention]", `永久状态未确认 · 请在来源设备 ${PEER} 上操作`);
	assert.equal(await p.count(OPS), 0);
	await p.back();

	// 本机 Pi 中没有这个会话，只有从服务端取回的本机来源档案。
	await p.read(OWN, SHARED_SESSION_ID);
	await p.has("[data-chronicle-retention]", "尚未永久收录 · 等待核实，可手动永久收录");
	await p.ask("remove");
	await p.accept("remove");
	await p.shown('[data-chronicle-blank="removed"]');
	assert.ok(!(await p.b.evaluate("document.body.innerText")).includes(ALPHA_ONLY_MARKER));
	await p.back();
	await p.shown(p.rowOf(PEER, SHARED_SESSION_ID));
	assert.equal(await p.count(p.rowOf(OWN, SHARED_SESSION_ID)), 0);
	await p.read(PEER, SHARED_SESSION_ID);
	await p.has("[data-chronicle-messages]", BETA_ONLY_MARKER);
	assert.equal(await p.count(OPS), 0);
	p.assertNoCleanErrors();
});

test("正式服务端：已激活的 Homes 确认后，来源设备和其他设备才显示永久收录", async (t) => {
	const homes = await seed(t, { retention: true });
	const p = await open(t, DESKTOP, { homes });
	await p.list();
	await p.setLocale("zh-Hans");
	await p.read(OWN, SHARED_SESSION_ID);
	await p.ask("keep");
	await p.accept("keep");
	await p.shown('[data-chronicle-retention="permanent"]');
	await waitUntil(async () => {
		const { retention } = await p.browseCall("messages", { device: OWN, session: SHARED_SESSION_ID, direction: "older" });
		return retention?.sync === "confirmed";
	}, "等待 Homes 确认永久标记");
	await p.poll();
	await p.has("[data-chronicle-retention]", "永久收录 · Homes 已确认");
	assert.doesNotMatch(await p.textOf("[data-chronicle-retention]"), /GitHub|备份/);
	p.assertNoCleanErrors();

	const other = await open(t, DESKTOP, { homes, device: PEER });
	await waitUntil(async () => {
		const { retention } = await other.browseCall("messages", { device: OWN, session: SHARED_SESSION_ID, direction: "older" });
		return retention?.sync === "confirmed";
	}, "等待另一设备取得永久标记");
	await other.list();
	await other.setLocale("zh-Hans");
	await other.setShowStatus(true);
	await other.has(other.rowOf(OWN, SHARED_SESSION_ID), "· 永久收录");
	assert.match(await other.textOf(other.rowOf(PEER, SHARED_SESSION_ID)), /· 尚未永久收录/);
	await other.read(OWN, SHARED_SESSION_ID);
	await other.has("[data-chronicle-retention]", `永久收录 · 请在来源设备 ${OWN} 上操作`);
	assert.equal(await other.count(OPS), 0);
	other.assertNoCleanErrors();
});

test("正式服务端：重启前已决定移除的档案显示为等待移除，没有操作，直接调用也不能永久收录", async (t) => {
	const session = "abcdef00-1234-4777-8888-000000000003";
	const text = "潮汐记录正文-REAL-711";
	// 用正式的本机库记下删除结论，在执行移除前关闭，相当于此时退出 Pi。此 Homes 未激活永久收录，结论会一直等待。
	const prepare = async (dir, homes) => {
		configureHub(dir, { url: homes.url, device: OWN, token: homes.tokens[OWN] });
		const library = new Library(openHub("chronicle", dir), { now: Date.now });
		try {
			await library.start();
			const at = Date.now() - 1000;
			library.grant({ session, archive: "all", read: false });
			library.append(session, { messages: [{ entry: 1, role: "user", text, at }], conversation: "1", after: 0, through: 1 });
			const activity = { first: at, last: at, gap: 0 };
			assert.ok(library.surveyed(session, { ...library.surveyFrom(session), through: 1, activity }));
			library.retention.receive(session);
			await library.retention.replay(async () => true);
			assert.equal(library.retention.entry(session).phase, "forgotten");
			await waitUntil(() => library.status().pending === 0, "等待档案发送");
		} finally {
			await library.close();
		}
	};
	const p = await open(t, DESKTOP, { prepare });
	const target = { device: OWN, session };
	const detail = () => p.browseCall("messages", { ...target, direction: "older" });
	const { retention } = await detail();
	assert.deepEqual([retention.phase, retention.local, retention.sync], ["removing", true, "unknown"]);
	await p.list();
	await p.setLocale("zh-Hans");
	await p.setShowStatus(true);
	await p.has(p.rowOf(OWN, session), "· 等待移除");
	await p.read(OWN, session);
	await p.has("[data-chronicle-messages]", text);
	await p.has('[data-chronicle-retention="removing"]', "等待移除 · 原会话已从 Pi 中删除，核实后移除档案");
	assert.equal(await p.count(OPS), 0);
	const me = await owner(p.server, ctx);
	const kept = await callThing(p.server, me, Browse, "curate", "keep", { ...target, revision: retention.revision });
	assert.deepEqual(kept, { status: "stale" });
	assert.equal((await detail()).retention.phase, "removing");
	p.assertNoCleanErrors();
});

test("正式服务端：手机上调短天数须确认，取消不写入，设置在别处改变时拒绝覆盖", async (t) => {
	const p = await open(t, PHONE);
	const { b } = p;
	const confirm = "[data-chronicle-retention-confirm]";
	const days = (value) => p.shown(`[data-chronicle-retention-days="${value}"]`);
	const openSettings = async () => {
		await p.page.open(targetPath([p.pi], { kind: "thing", workspace: p.pi, thing: p.archive }, { kind: "settings" }));
		await p.shown('[data-homes-fold="advanced"]');
		await b.click('[data-homes-fold="advanced"]');
	};
	const save = async (value) => {
		await p.replaceInput("[data-chronicle-retention-days]", value);
		await b.click("[data-chronicle-retention-save]");
	};
	const initial = await p.manage("retention", {});
	assert.equal(initial.days, 14);
	await openSettings();
	await p.setLocale("zh-Hans");
	await days(14);
	await save("7");
	await p.shown(`${confirm} [data-homes-accept]`);
	assert.match(await p.textOf(confirm), /缩短为 7 天[\s\S]*可能立即永久收录/);
	await p.noUnexpectedModal();
	await p.fitsViewport();
	await p.shoot("phone-days");
	await b.click(`${confirm} [data-homes-cancel]`);
	await p.gone(confirm);
	assert.deepEqual(await p.manage("retention", {}), initial, "取消后不应写入");

	await b.click("[data-chronicle-retention-save]");
	await p.shown(`${confirm} [data-homes-accept]`);
	await b.click(`${confirm} [data-homes-accept]`);
	await days(7);
	assert.equal((await p.manage("retention", {})).days, 7);

	// 别处改为 30 天后，页面上基于 7 天的修改被拒绝，并显示最新天数。
	await p.replaceInput("[data-chronicle-retention-days]", "10");
	await p.manage("setRetention", { ...(await p.manage("retention", {})), days: 30 });
	await b.click("[data-chronicle-retention-save]");
	await b.wait(
		`[...document.querySelectorAll('[data-error-line]')].some((el) => el.checkVisibility() && /收录设置已变化/.test(el.innerText))`,
	);
	await days(30);
	assert.equal((await p.manage("retention", {})).days, 30);
	await openSettings();
	await days(30);
	p.assertNoCleanErrors();
});
