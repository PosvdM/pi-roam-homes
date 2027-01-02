// 在真实页面中检查编年史和信使共存时的全局设置界面。入口列表、只读继承和插件重载都依赖完整的 Pi Roam，因此使用整页测试。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, PI_WORKSPACE, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, openPage, owner, PHONE, TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { directory, init } from "../packages/core/config.ts";
import { readSnapshot } from "../services/homes/server.mjs";
import { startSeededHomes, TITLE_SESSION_ID } from "./browse-page-fixtures.mjs";
import { callThing, createRecentSession, enableHomesChronicle } from "./browse-page-harness.mjs";
import { makeProject } from "./homes-roam.mjs";
import {
	clearTrace,
	MOCK_LIVE_COURIER_SERVER,
	mockEdgeChronicleServer,
	mockEdgeCourierServer,
	mockFreshChronicleServer,
	mockFreshCourierServer,
	mockHomesChronicleServer,
	mockHomesCourierServer,
	mockLiveChronicleServer,
	PRIVATE_CHRONICLE_AROUND,
	PRIVATE_CHRONICLE_HIT,
	PRIVATE_COURIER_BODY,
	PRIVATE_COURIER_TITLE,
	readTrace,
	services,
	settingsHelper,
	shortenPoll,
	waitUntil,
} from "./settings-page-fixtures.mjs";

let root;
let traces;
let modeFiles;
let liveGateDir;
let placeFile;

before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-settings-"));
	await mkdir(join(root, "transfer"));
	liveGateDir = join(root, "live-gate");
	await mkdir(liveGateDir);
	placeFile = join(root, "places.json");
	traces = {
		homesChronicle: join(root, "trace-homes-chronicle.jsonl"),
		homesCourier: join(root, "trace-homes-courier.jsonl"),
		freshChronicle: join(root, "trace-fresh-chronicle.jsonl"),
		freshCourier: join(root, "trace-fresh-courier.jsonl"),
	};
	modeFiles = {
		edgeChronicle: join(root, "mode-edge-chronicle.txt"),
		edgeCourier: join(root, "mode-edge-courier.txt"),
		freshChronicle: join(root, "mode-fresh-chronicle.json"),
		freshCourier: join(root, "mode-fresh-courier.json"),
	};
	// 使用副本，避免测试期间的构建替换正在加载的文件。
	for (const { name } of services) {
		const built = resolve(import.meta.dirname, "../dist", name);
		for (const prefix of ["", "homes-", "homes-fresh-", "homes-edge-", "homes-live-"]) {
			await cp(built, join(root, `${prefix}${name}`), { recursive: true });
		}
		await shortenPoll(join(root, `homes-live-${name}`, "core", "sync-status.ts"));
	}
	await writeFile(join(root, "homes-chronicle", "server.ts"), mockHomesChronicleServer(traces.homesChronicle, placeFile));
	await writeFile(join(root, "homes-courier", "server.ts"), mockHomesCourierServer(traces.homesCourier));
	await writeFile(
		join(root, "homes-fresh-chronicle", "server.ts"),
		mockFreshChronicleServer(traces.freshChronicle, modeFiles.freshChronicle),
	);
	await writeFile(
		join(root, "homes-fresh-courier", "server.ts"),
		mockFreshCourierServer(traces.freshCourier, modeFiles.freshCourier),
	);
	await writeFile(join(root, "homes-edge-chronicle", "server.ts"), mockEdgeChronicleServer(modeFiles.edgeChronicle));
	await writeFile(join(root, "homes-edge-courier", "server.ts"), mockEdgeCourierServer(modeFiles.edgeCourier));
	await writeFile(join(root, "homes-live-chronicle", "server.ts"), mockLiveChronicleServer(liveGateDir));
	await writeFile(join(root, "homes-live-courier", "server.ts"), MOCK_LIVE_COURIER_SERVER);
});

after(async () => {
	if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function assertConfirmOrder(b, selector, first) {
	const buttons = JSON.stringify(`${selector} button`);
	const rows = await b.evaluate(`Array.from(document.querySelectorAll(${buttons}), button => ({
		action: button.hasAttribute('data-homes-accept') ? 'accept' : 'cancel',
		top: button.getBoundingClientRect().top,
		tabIndex: button.tabIndex,
		type: button.type,
		focused: button === document.activeElement,
	}))`);
	assert.deepEqual(
		rows.map((row) => row.action),
		first === "accept" ? ["accept", "cancel"] : ["cancel", "accept"],
		`${selector} DOM 顺序`,
	);
	assert.ok(rows[0].top < rows[1].top, `${selector} 按钮上下位置应与 DOM 顺序一致`);
	assert.ok(!rows.some((row) => row.focused), `${selector} 行内确认不应抢焦点`);
	assert.ok(
		rows.every((row) => row.tabIndex === 0 && row.type === "button"),
		`${selector} 应使用自然焦点顺序的普通按钮`,
	);
}

test("手机设置页同时列出编年史和信使，未初始化、旧模式与首次启用表现符合预期", async (t) => {
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, name)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试会写入设备配置并重载插件",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const {
		entries,
		list,
		waitStatus,
		fits,
		noModal,
		checked,
		unchecked,
		isDisabled,
		foldExpanded,
		openFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
		shoot,
	} = await settingsHelper(page);

	await list();
	await fits();
	await shoot("list");
	for (const { name, row } of entries) {
		await list();
		await b.click(row);
		await waitStatus(name, "disabled");
		await b.wait(`document.querySelector('[data-homes-status="muted"]')?.checkVisibility()`);
		await b.wait(`document.querySelector('[data-homes-refresh]')?.checkVisibility()`);
		assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0, "未初始化时不应显示首次启用");
		assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-fold]').length"), 0, "未初始化时不应显示折叠区");
		assert.match(await b.evaluate("document.body.innerText"), /configuration\.md|README|setup\.mjs/i);
		await noModal();
		await fits();
		await shoot(`${name}-disabled`);
	}

	// 插件只在启动时读取设备配置。构建会忽略注释，因此增加一个导出来触发重载。
	for (const { name } of services) {
		const dir = directory(name, server.dataDir, server.home);
		assert.ok(!relative(server.home, dir).startsWith(".."), "配置只能写入测试目录");
		init(name, dir, "demo-phone", { folder: join(root, "transfer") });
		await appendFile(join(root, name, "server.ts"), "\nexport const reloaded = true;\n");
	}
	const { steps } = await server.apply(ctx);
	const { hosts } = steps.find(({ name }) => name === "server");
	assert.deepEqual(
		hosts.map(({ report }) => [report.plugins.changed.toSorted(), report.failed]),
		[[services.map(({ name }) => name), []]],
	);

	for (const { name, row, folds } of entries) {
		await list();
		await b.click(row);
		await waitStatus(name, "ready");
		await b.wait(`document.querySelector('[data-homes-status="good"]')?.checkVisibility()`);
		assert.match(await b.evaluate("document.body.innerText"), /demo-phone/);
		// 默认全部折叠，且全新配置提供首次启用入口。
		for (const id of folds) assert.equal(await foldExpanded(id), "false", `${name} 折叠区 ${id} 默认应收起`);
		await b.wait(`document.querySelector('[data-homes-enable]')?.checkVisibility()`);
		await shoot(`${name}-ready`);

		// 旧模式未声明 transport/devices，展开同步与设备区也不伪造 Homes 状态；-sync-lag 仅在 Homes 下显示。
		await openFold("sync");
		assert.equal(await b.evaluate(`document.querySelectorAll('[data-${name}-transport]').length`), 0);
		assert.equal(await b.evaluate(`document.querySelectorAll('[data-${name}-devices]').length`), 0);
		assert.equal(await b.evaluate(`document.querySelectorAll('[data-${name}-sync-lag]').length`), 0);
		if (name === "courier") await b.wait(`document.querySelector('[data-courier-queue="0"]')?.checkVisibility()`);
		await fits();

		// 首次启用：先展开说明并取消，再确认开启全部基础能力。
		await b.click("[data-homes-enable]");
		await assertConfirmOrder(b, await waitConfirm(), "accept");
		await cancelConfirm();
		await b.wait(`document.querySelector('[data-homes-enable]')?.checkVisibility()`);
		await b.click("[data-homes-enable]");
		await waitConfirm();
		await acceptConfirm();
		await b.wait("!document.querySelector('[data-homes-enable]')");

		await openFold("advanced");
		if (name === "chronicle") {
			await checked("[data-chronicle-global-archive]");
			await checked("[data-chronicle-global-read]");
			await b.wait("document.querySelector('[data-chronicle-rescan-all]')?.checkVisibility()");
		} else {
			await checked("[data-courier-topics]");
			await checked("[data-courier-notify]");
			// 关闭按任务分信时一并关闭新来信提醒。
			await b.click("[data-courier-topics]");
			await assertConfirmOrder(b, await waitConfirm('[data-courier-topics-confirm="off"]'), "cancel");
			await acceptConfirm('[data-courier-topics-confirm="off"]');
			await unchecked("[data-courier-topics]");
			await unchecked("[data-courier-notify]");
			assert.equal(await isDisabled("[data-courier-notify]"), true, "无授权目标时应禁用提醒开关");
		}
		await noModal();
		await fits();
		await shoot(`${name}-enabled`);
	}
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("手机与桌面设置页在 Homes 模式下折叠隐私内容、支持多区展开、行内确认与中英文切换", async (t) => {
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试使用模拟 Homes 状态的服务端插件副本",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const {
		pi,
		entries,
		isDisabled,
		list,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		checked,
		unchecked,
		rowValue,
		foldExpanded,
		openFold,
		closeFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
		shoot,
		replaceInput,
		typeSession,
		setLocale,
	} = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史 Homes 模式：首屏收起隐私、延迟不误报在线、刷新仅读状态、未完成扫描提示、多区同时展开、搜索与上下文原地展示、草稿保留、行内确认取消/失效/确认、桌面与手机适配。
	await clearTrace(traces.homesChronicle);
	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "ready");
	await b.wait(`document.querySelector('[data-homes-status="warning"]')?.checkVisibility()`);
	const chronicleDelayedStatus = await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''");
	assert.match(chronicleDelayedStatus, /同步延迟|Sync delayed/i, "同步延迟时状态行应显示同步延迟");
	assert.doesNotMatch(chronicleDelayedStatus, /Homes 在线|Homes online/i, "同步延迟时不应显示 Homes 在线");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0, "已有部分授权不应视为新用户");
	for (const id of chronicleEntry.folds) assert.equal(await foldExpanded(id), "false", `编年史 ${id} 默认应收起`);

	const collapsedChronicleText = await b.evaluate("document.body.innerText");
	assert.match(collapsedChronicleText, /desk-main/);
	assert.doesNotMatch(collapsedChronicleText, /homes\.json|homes\.sqlite|Bearer /i);
	assert.doesNotMatch(
		collapsedChronicleText,
		new RegExp(`22222222|${PRIVATE_CHRONICLE_HIT}|${PRIVATE_CHRONICLE_AROUND}|laptop-work-long-device-name-01`),
		"首屏折叠时不应暴露会话 ID、档案正文或设备列表详情",
	);
	await noModal();
	await fits();
	await shoot("chronicle-homes");

	// 顶部刷新按钮只调用 status，不触发 sync 或写入。
	await clearTrace(traces.homesChronicle);
	await clickRefresh(traces.homesChronicle);
	const chronicleRefreshTrace = await readTrace(traces.homesChronicle);
	assert.ok(
		chronicleRefreshTrace.some((e) => e.method === "status"),
		"刷新应调用 status",
	);
	assert.equal(chronicleRefreshTrace.filter((e) => e.method !== "status").length, 0, "刷新不应触发 sync 或写操作");

	// 全局归档关闭时，存在提交被拒的手动授权会话，首屏显示扫描进度与重试按钮，中英文案不误称“不含手动授权”；重试完成后进度移入高级设置。
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText?.includes('扫描进度')`);
	const progressZhFailed = await b.evaluate(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText ?? ''`);
	assert.match(progressZhFailed, /含提交被拒的会话/);
	assert.doesNotMatch(progressZhFailed, /不含手动授权|全局扫描进度/);
	await setLocale("en");
	await b.wait(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText?.includes('Scan progress')`);
	const progressEnFailed = await b.evaluate(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText ?? ''`);
	assert.match(progressEnFailed, /including refused submissions/);
	assert.doesNotMatch(progressEnFailed, /excluding manual grants|global defaults only|Global scan progress/i);
	assert.doesNotMatch(await b.evaluate("document.querySelector('[data-chronicle-status]')?.innerText ?? ''"), /[\u4e00-\u9fff]/);
	await b.click("[data-chronicle-rescan]");
	await b.wait("!document.querySelector('[data-chronicle-rescan]')");
	await openFold("advanced");
	await b.wait(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText?.includes('Scan finished.')`);
	const progressEnDone = await b.evaluate(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText ?? ''`);
	assert.doesNotMatch(progressEnDone, /excluding manual grants|global defaults only/i);
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText?.includes('本轮扫描已完成')`);
	const progressZhDone = await b.evaluate(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText ?? ''`);
	assert.doesNotMatch(progressZhDone, /不含手动授权|全局扫描进度/);
	await fits();

	// 多区同时展开：同步延迟时设备列表按未知显示且不展示在线台数，点击立即同步后恢复明确在线与离线状态。
	await openFold("sync");
	assert.equal(await foldExpanded("advanced"), "true", "展开其他折叠区不应关闭已展开区域");
	await b.wait(`document.querySelector('[data-chronicle-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-queue="3"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="delayed"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-device-item="desk-main"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-device-item="laptop-work-long-device-name-01"]')?.checkVisibility()`);
	assert.match(await rowValue('[data-chronicle-device-item="desk-main"]'), /^(?:未知|Unknown)$/i, "同步延迟时设备行不应显示为在线");
	assert.match(
		await rowValue('[data-chronicle-device-item="laptop-work-long-device-name-01"]'),
		/^(?:未知|Unknown)$/i,
		"同步延迟时其他设备行应显示未知",
	);
	const syncChronicleText = await b.evaluate("document.body.innerText");
	assert.match(syncChronicleText, /Homes/);
	assert.match(syncChronicleText, /laptop-work-long-device-name-01/);
	assert.doesNotMatch(syncChronicleText, /台在线|devices online/i, "不可确认实时状态时不应显示在线台数");
	assert.match(syncChronicleText, /清除已有的拒收提示|clears existing refusal notices/i);
	assert.doesNotMatch(syncChronicleText, /homes\.json|homes\.sqlite|Bearer /i);
	await clearTrace(traces.homesChronicle);
	await b.click("[data-chronicle-sync]");
	await b.wait(`document.querySelector('[data-chronicle-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="fresh"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-homes-status="good"]')?.checkVisibility()`);
	assert.match(await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"), /Homes 在线|Homes online/i);
	assert.match(await rowValue('[data-chronicle-device-item="desk-main"]'), /^(?:在线|Online)$/i);
	assert.match(await rowValue('[data-chronicle-device-item="laptop-work-long-device-name-01"]'), /^(?:离线|Offline)$/i);
	assert.match(await b.evaluate("document.body.innerText"), /台在线|devices online/i, "实时在线时应显示在线台数");
	assert.ok(
		(await readTrace(traces.homesChronicle)).some((e) => e.method === "sync"),
		"立即同步应调用 sync",
	);
	await fits();

	// 搜索档案与上下文原地展开，不使用抽屉或弹窗。
	await openFold("search");
	await replaceInput("[data-chronicle-query]", "灯塔");
	await b.click("[data-chronicle-search]");
	await b.wait(`document.querySelector('[data-chronicle-results]')?.innerText?.includes(${JSON.stringify(PRIVATE_CHRONICLE_HIT)})`);
	await b.click("[data-chronicle-around-toggle]");
	await b.wait(
		`document.querySelector('[data-chronicle-around]')?.innerText?.includes(${JSON.stringify(PRIVATE_CHRONICLE_AROUND)})`,
	);
	await noModal();
	await fits();

	// 会话授权与排除：仅新消息中英文不附带标题说明、草稿跨折叠保留、先排除敏感会话、以及目标变化时旧确认失效。
	await openFold("sessions");
	const newGrantSession = "22222222-2222-4222-8222-222222222222";
	await openFold(`session-${newGrantSession}`);
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('不附带会话标题')`);
	await setLocale("en");
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('without session titles')`);
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('不附带会话标题')`);
	// 本机没有此会话时无法确认来源，不提供永久禁录，改为引导到来源设备的阅读页。
	await b.wait(`document.querySelector('[data-chronicle-grant] [data-chronicle-located="missing"]')?.checkVisibility()`);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-chronicle-forget]').length"), 0);
	await closeFold(`session-${newGrantSession}`);

	// 永久禁录只用于在本机找到的会话，确认中写明本机来源。
	const { workspace: localSession } = await server.host.root(
		async (host) =>
			makeWorkspace(
				await host.get(Things, {}),
				SessionWorkspace,
				{ name: "本机待禁录会话", workspace: pi, input: {}, by: { kind: "person", person: page.as.person } },
				host,
			),
		ctx,
	);
	await clearTrace(traces.homesChronicle);
	await typeSession("[data-chronicle-session]", "77777777-7777-4777-8777-777777777777");
	assert.equal(await isDisabled("[data-chronicle-add-forget]"), true, "本机找不到的会话不能直接按 ID 永久禁录");
	await typeSession("[data-chronicle-session]", localSession);
	await b.wait("!document.querySelector('[data-chronicle-add-forget]')?.matches(':disabled, [aria-disabled=\"true\"]')");
	await b.click("[data-chronicle-add-forget]");
	await assertConfirmOrder(b, await waitConfirm("[data-chronicle-forget-confirm]"), "cancel");
	assert.match(
		await b.evaluate("document.querySelector('[data-chronicle-forget-confirm]')?.innerText ?? ''"),
		new RegExp(`来源：本机（desk-main） · 会话 ${localSession}[\\s\\S]*不删除 Pi 中的原会话`),
	);
	await cancelConfirm("[data-chronicle-forget-confirm]");
	await b.click("[data-chronicle-add-save]");
	await openFold(`session-${localSession}`);
	await b.click("[data-chronicle-forget]");
	await assertConfirmOrder(b, await waitConfirm("[data-chronicle-forget-confirm]"), "cancel");
	await cancelConfirm("[data-chronicle-forget-confirm]");
	assert.equal((await readTrace(traces.homesChronicle)).filter((e) => e.method === "forget").length, 0, "取消后不应禁录");
	await b.click("[data-chronicle-forget]");
	await waitConfirm("[data-chronicle-forget-confirm]");
	await acceptConfirm("[data-chronicle-forget-confirm]");
	await b.wait(`!document.querySelector('[data-chronicle-grant="${localSession}"]')`);
	assert.deepEqual(
		(await readTrace(traces.homesChronicle)).filter((e) => e.method === "forget"),
		[{ method: "forget", args: { session: localSession } }],
	);
	await setLocale(null);

	const excludedSession = "11111111-1111-4111-8111-111111111111";
	await typeSession("[data-chronicle-session]", excludedSession);
	await closeFold("sessions");
	await openFold("sessions");
	assert.equal(
		await b.evaluate("document.querySelector('[data-chronicle-session]')?.value"),
		excludedSession,
		"收起再展开应保留草稿",
	);
	await b.click("[data-chronicle-add-save]");
	await b.wait(`document.querySelector('[data-chronicle-grant="${excludedSession}"]')?.checkVisibility()`);

	// 添加自定义授权时弹出页内确认；修改输入目标后旧确认自动失效。
	const customSession = "44444444-4444-4444-8444-444444444444";
	const changedSession = "55555555-5555-4555-8555-555555555555";
	await typeSession("[data-chronicle-session]", customSession);
	await openFold("customize");
	await b.click('[data-chronicle-mode="new"]');
	await b.click("[data-chronicle-add-save]");
	await waitConfirm("[data-chronicle-access-confirm]");
	await typeSession("[data-chronicle-session]", changedSession);
	await b.wait("!document.querySelector('[data-chronicle-access-confirm]')");
	await closeFold("customize");

	// 高级设置全局归档：取消时不写入，确认时提示明文与 Git 历史风险，且与默认检索独立。
	await clearTrace(traces.homesChronicle);
	await unchecked("[data-chronicle-global-archive]");
	await b.click("[data-chronicle-global-archive]");
	await waitConfirm('[data-chronicle-global-confirm="archive"]');
	const archiveConfirmText = await b.evaluate(
		`document.querySelector('[data-chronicle-global-confirm="archive"]')?.innerText ?? ''`,
	);
	assert.match(archiveConfirmText, /可读明文|readable plaintext/i);
	assert.match(archiveConfirmText, /Git/);
	await cancelConfirm('[data-chronicle-global-confirm="archive"]');
	await unchecked("[data-chronicle-global-archive]");
	assert.equal(
		(await readTrace(traces.homesChronicle)).filter((e) => e.method === "defaults").length,
		0,
		"取消行内确认不应调用 defaults",
	);
	await b.click("[data-chronicle-global-archive]");
	await waitConfirm('[data-chronicle-global-confirm="archive"]');
	await acceptConfirm('[data-chronicle-global-confirm="archive"]');
	await checked("[data-chronicle-global-archive]");
	await unchecked("[data-chronicle-global-read]");

	// 桌面视口适配检查。
	await b.size(DESKTOP);
	await fits();
	await noModal();
	await b.size(PHONE);
	await fits();

	// 2. 信使 Homes 模式：首屏收起信件与主题隐私、延迟不误报在线、刷新仅读状态/列表、多区展开、手动同步警告、提醒与改绑行内确认及失效、桌面适配。
	await clearTrace(traces.homesCourier);
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await b.wait(`document.querySelector('[data-homes-status="warning"]')?.checkVisibility()`);
	const courierDelayedStatus = await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''");
	assert.match(courierDelayedStatus, /同步延迟|Sync delayed/i, "信使同步延迟时状态行应显示同步延迟");
	assert.doesNotMatch(courierDelayedStatus, /Homes 在线|Homes online/i, "信使同步延迟时不应显示 Homes 在线");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0, "已启用按任务分信不应视为新用户");
	for (const id of ["letters", "topics", "sync", "advanced"]) {
		assert.equal(await foldExpanded(id), "false", `信使 ${id} 默认应收起`);
	}
	const collapsedCourierText = await b.evaluate("document.body.innerText");
	assert.match(collapsedCourierText, /desk-main/);
	assert.doesNotMatch(collapsedCourierText, /homes\.json|homes\.sqlite|Bearer /i);
	assert.doesNotMatch(
		collapsedCourierText,
		new RegExp(`${PRIVATE_COURIER_TITLE}|${PRIVATE_COURIER_BODY}|aaaaaaaa|11111111`),
		"首屏折叠时不应暴露信件正文、主题标题或会话 ID",
	);
	await noModal();
	await fits();
	await shoot("courier-homes");

	// 刷新按钮只调用 status 与 list，不调用 sync 或写操作。
	await clearTrace(traces.homesCourier);
	await clickRefresh(traces.homesCourier);
	const courierRefreshTrace = await readTrace(traces.homesCourier);
	assert.ok(
		courierRefreshTrace.some((e) => e.method === "status"),
		"信使刷新应调用 status",
	);
	assert.equal(
		courierRefreshTrace.filter((e) => e.method !== "status" && e.method !== "list").length,
		0,
		"信使刷新不应调用 sync 或写入",
	);

	// 展开同步与设备，同步延迟时设备行显示未知且不展示在线台数；点击立即同步后恢复明确在线与离线状态。
	await openFold("sync");
	await b.wait(`document.querySelector('[data-courier-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-queue="2"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="delayed"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-device-item="desk-main"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-device-item="laptop-work-long-device-name-01"]')?.checkVisibility()`);
	assert.match(
		await rowValue('[data-courier-device-item="desk-main"]'),
		/^(?:未知|Unknown)$/i,
		"信使同步延迟时设备行不应显示为在线",
	);
	assert.match(
		await rowValue('[data-courier-device-item="laptop-work-long-device-name-01"]'),
		/^(?:未知|Unknown)$/i,
		"信使同步延迟时其他设备行应显示未知",
	);
	const syncCourierText = await b.evaluate("document.body.innerText");
	assert.doesNotMatch(syncCourierText, /台在线|devices online/i, "信使不可确认实时状态时不应显示在线台数");
	assert.match(syncCourierText, /清除已有的拒收提示|clears notices about rejected items/i);
	assert.doesNotMatch(syncCourierText, /homes\.json|homes\.sqlite|Bearer /i);
	await clearTrace(traces.homesCourier);
	await b.click("[data-courier-sync]");
	await b.wait(`document.querySelector('[data-courier-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="fresh"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-homes-status="good"]')?.checkVisibility()`);
	assert.match(await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"), /Homes 在线|Homes online/i);
	assert.match(await rowValue('[data-courier-device-item="desk-main"]'), /^(?:在线|Online)$/i);
	assert.match(await rowValue('[data-courier-device-item="laptop-work-long-device-name-01"]'), /^(?:离线|Offline)$/i);
	assert.match(await b.evaluate("document.body.innerText"), /台在线|devices online/i, "信使实时在线时应显示在线台数");
	assert.ok(
		(await readTrace(traces.homesCourier)).some((e) => e.method === "sync"),
		"信使立即同步应调用 sync",
	);

	// 同时展开最近信件（多区共存）并展开单封信件正文。
	await openFold("letters");
	assert.equal(await foldExpanded("sync"), "true");
	const letterId = "laptop-work-long-device-name-01/letter-1";
	await b.wait(`document.querySelector('[data-courier-letter="${letterId}"]')?.checkVisibility()`);
	await b.click(`[data-courier-letter="${letterId}"] button`);
	await b.wait(
		`document.querySelector('[data-courier-letter="${letterId}"]')?.innerText?.includes(${JSON.stringify(PRIVATE_COURIER_BODY)})`,
	);
	await noModal();

	// 高级设置：新来信提醒先取消（无写入），再确认开启。
	await openFold("advanced");
	await clearTrace(traces.homesCourier);
	await unchecked("[data-courier-notify]");
	await b.click("[data-courier-notify]");
	await waitConfirm("[data-courier-notify-confirm]");
	await cancelConfirm("[data-courier-notify-confirm]");
	await unchecked("[data-courier-notify]");
	assert.equal((await readTrace(traces.homesCourier)).filter((e) => e.method === "route").length, 0, "取消提醒确认不应写入");
	await b.click("[data-courier-notify]");
	await waitConfirm("[data-courier-notify-confirm]");
	await acceptConfirm("[data-courier-notify-confirm]");
	await checked("[data-courier-notify]");

	// 任务主题：展开改绑，输入修改清除旧确认，取消不写入，确认完成改绑。
	await openFold("topics");
	const topicId = "desk-main/11111111-1111-4111-8111-111111111111";
	const nextSession = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const altSession = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
	await b.click(`[data-courier-topic="${topicId}"]`);
	await b.wait("document.querySelector('[data-courier-topic-session]')?.checkVisibility()");
	await typeSession("[data-courier-topic-session]", nextSession);
	await b.click("[data-courier-topic-save]");
	await assertConfirmOrder(b, await waitConfirm("[data-courier-topic-confirm]"), "cancel");
	const rebindConfirmText = await b.evaluate("document.querySelector('[data-courier-topic-confirm]')?.innerText ?? ''");
	assert.match(rebindConfirmText, /旧信不会唤醒|existing mail will not wake/i);
	// 修改目标会话后旧确认失效。
	await typeSession("[data-courier-topic-session]", altSession);
	await b.wait("!document.querySelector('[data-courier-topic-confirm]')");
	// 重新输入目标，先取消（无 link 写入），再确认完成改绑。
	await clearTrace(traces.homesCourier);
	await typeSession("[data-courier-topic-session]", nextSession);
	await b.click("[data-courier-topic-save]");
	await waitConfirm("[data-courier-topic-confirm]");
	await cancelConfirm("[data-courier-topic-confirm]");
	assert.equal((await readTrace(traces.homesCourier)).filter((e) => e.method === "link").length, 0, "取消改绑不应调用 link");
	await b.click("[data-courier-topic-save]");
	await waitConfirm("[data-courier-topic-confirm]");
	await acceptConfirm("[data-courier-topic-confirm]");
	await b.wait("!document.querySelector('[data-courier-topic-session]')?.checkVisibility()");
	await b.wait(`document.querySelector('[data-courier-topic="${topicId}"]')?.innerText?.includes('bbbbbbbb')`);

	// 英文界面与桌面视口检查。
	await setLocale("en");
	await b.wait("document.querySelector('[data-homes-status]')?.innerText?.includes('Homes online')");
	assert.doesNotMatch(
		await b.evaluate("document.querySelector('[data-courier-status]')?.innerText ?? ''"),
		/[\u4e00-\u9fff]/,
		"英文状态下顶部状态行不应残留中文",
	);
	await b.size(DESKTOP);
	await fits();
	await noModal();
	await setLocale(null);
	await b.size(PHONE);

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("编年史核实会话时只查询当前会话，失败、超时和迟到的结果不会开放永久禁录", async (t) => {
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: DESKTOP,
			ownServer: "测试使用模拟 Homes 状态的服务端插件副本",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const ui = await settingsHelper(page);
	const { isDisabled, replaceInput, openFold, waitConfirm } = ui;
	const trace = traces.homesChronicle;
	const places = {};
	const place = async (session, state) => {
		places[session] = state;
		// 先写入另一个文件再替换，避免模拟服务端读到不完整的内容。
		await writeFile(`${placeFile}.new`, JSON.stringify(places));
		await rename(`${placeFile}.new`, placeFile);
	};
	const calls = async (method) => (await readTrace(trace)).filter((each) => each.method === method).map(({ args }) => args);
	const answered = (session) =>
		waitUntil(async () => (await calls("located")).some((each) => each.session === session), "等待模拟服务端返回核实结果");
	const addForget = "[data-chronicle-add-forget]";
	const confirm = "[data-chronicle-forget-confirm]";
	const located = (state, within = "") =>
		b.wait(`document.querySelector('${within} [data-chronicle-located="${state}"]')?.checkVisibility()`);
	const usable = (selector) =>
		b.wait(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el) && !el.matches(':disabled, [aria-disabled="true"]'); })()`,
		);
	const type = (value) => replaceInput("[data-chronicle-session]", value);
	const pause = () => b.evaluate("new Promise((done) => setTimeout(done, 300))");
	const id = (digit) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
	const [slow, other, broken, stuck, unread] = ["a", "b", "c", "d", "e"].map(id);
	t.after(() => rm(placeFile, { force: true }));

	await clearTrace(trace);
	await ui.openThing(ui.entries[0]);
	await ui.waitStatus("chronicle", "ready");
	await ui.setLocale("zh-Hans");
	await openFold("sessions");
	// 已列出的会话只在展开时核实，每次展开核实一次，刷新状态不重复查询。
	const grants = ["22222222-2222-4222-8222-222222222222", unread];
	await type(unread);
	await located("missing");
	await b.click("[data-chronicle-add-save]");
	await b.wait(`document.querySelector('[data-chronicle-grant="${unread}"]')?.checkVisibility()`);
	await pause();
	await clearTrace(trace);
	await ui.clickRefresh(trace);
	await pause();
	assert.deepEqual(await calls("locate"), [], "没有展开会话时不应核实");
	const entry = `[data-chronicle-grant="${grants[0]}"]`;
	await place(grants[0], "throw");
	await openFold(`session-${grants[0]}`);
	await located("unknown", entry);
	await ui.clickRefresh(trace);
	await pause();
	assert.deepEqual(await calls("locate"), [{ session: grants[0] }]);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-chronicle-forget]').length"), 0, "核实失败时不应显示禁录");
	await place(grants[0], "archived");
	await b.click(`${entry} [data-chronicle-locate]`);
	await usable("[data-chronicle-forget]");
	// 收起后再展开须重新核实，不沿用之前的结果。
	await b.click("[data-chronicle-forget]");
	await waitConfirm(confirm);
	await ui.closeFold(`session-${grants[0]}`);
	await place(grants[0], "other");
	await openFold(`session-${grants[0]}`);
	await located("other", entry);
	assert.equal(await b.evaluate(`document.querySelectorAll('[data-chronicle-forget], ${confirm}').length`), 0);
	await ui.closeFold(`session-${grants[0]}`);

	// 输入不完整时不查询。切换 ID 后，前一个会话迟到的结果不影响当前会话。
	await clearTrace(trace);
	await type(slow.slice(0, 20));
	await pause();
	assert.deepEqual(await calls("locate"), []);
	await place(slow, "hold");
	await type(slow);
	await waitUntil(async () => (await calls("locate")).length === 1, "等待第一次核实发出");
	assert.equal(await isDisabled(addForget), true, "核实完成前不能禁录");
	await type(other);
	await located("missing");
	await place(slow, "archived");
	await answered(slow);
	await pause();
	await located("missing");
	assert.equal(await isDisabled(addForget), true);
	// 换回原会话时重新核实；确认显示后再换 ID，原确认取消，换回后也不恢复。
	await type(slow);
	await usable(addForget);
	assert.deepEqual(await calls("locate"), [{ session: slow }, { session: other }, { session: slow }]);
	await b.click(addForget);
	await waitConfirm(confirm);
	await type(other);
	await b.wait(`!document.querySelector('${confirm}')`);
	await located("missing");
	await type(slow);
	await usable(addForget);
	assert.equal(await b.evaluate(`document.querySelectorAll('${confirm}').length`), 0);

	// 调用被拒绝时为无法核实，可以重新核对。
	await place(broken, "throw");
	await type(broken);
	await located("unknown");
	assert.equal(await isDisabled(addForget), true);
	await ui.setLocale("en");
	await b.wait(`document.querySelector('[data-chronicle-located]')?.innerText.startsWith("Can't verify")`);
	assert.match(await b.evaluate("document.querySelector('[data-chronicle-locate]')?.innerText"), /Check again/);
	assert.doesNotMatch(
		await b.evaluate("document.querySelector('[data-chronicle-session]').labels[0].innerText"),
		/[\u4e00-\u9fff]/,
	);
	await place(broken, "archived");
	await b.click("[data-chronicle-locate]");
	await usable(addForget);
	await b.wait("document.querySelector('[data-chronicle-session]').labels[0].innerText.includes('is on this Pi and archived')");

	// 一直没有回应时按超时处理，之后才返回的结果不再生效。
	await place(stuck, "hold");
	await type(stuck);
	await located("unknown");
	assert.equal((await calls("located")).filter((each) => each.session === stuck).length, 0);
	await place(stuck, "archived");
	await answered(stuck);
	await pause();
	await located("unknown");
	assert.equal(await isDisabled(addForget), true);
	assert.deepEqual(await calls("forget"), []);
	await ui.setLocale(null);
	await ui.fits();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("首次启用入口仅在单次确认后调用一次全局写入，且加载、刷新、展开、取消与陈旧确认均不误写", async (t) => {
	await writeFile(modeFiles.freshChronicle, "fresh");
	await writeFile(modeFiles.freshCourier, "fresh");
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-fresh-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试全新 Homes 设备的首次启用、零自动授权与陈旧确认防护边界",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const {
		entries,
		list,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		checked,
		unchecked,
		isDisabled,
		foldExpanded,
		openFold,
		closeFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
		typeSession,
	} = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史全新状态：加载、刷新、展开说明、先排除会话并取消均不调用 defaults；另一页改动后点击旧确认不覆盖并刷新到最新状态；恢复后确认仅调用一次 defaults({ archive: true, read: true })。
	await clearTrace(traces.freshChronicle);
	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "ready");
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	await clickRefresh(traces.freshChronicle);
	await b.click("[data-homes-enable]");
	await waitConfirm();
	await b.wait("document.querySelector('[data-chronicle-exclude-first]')?.checkVisibility()");
	const beforeChronicleEnable = await readTrace(traces.freshChronicle);
	assert.equal(
		beforeChronicleEnable.filter((e) => e.method !== "status").length,
		0,
		"加载、刷新与展开首次启用说明均不应执行写操作",
	);

	// 编年史陈旧首次启用确认：模拟另一页已开启单独会话授权，在轮询前点确认不得写入 defaults，页面须更新到最新状态并给出变更提示。
	const remoteChronicleSession = "66666666-6666-4666-8666-666666666666";
	await writeFile(
		modeFiles.freshChronicle,
		JSON.stringify({ grants: [{ session: remoteChronicleSession, archive: "new", read: false }] }),
	);
	await clearTrace(traces.freshChronicle);
	await acceptConfirm();
	await b.wait("!document.querySelector('[data-homes-enable]')");
	const staleChronicleTrace = await readTrace(traces.freshChronicle);
	assert.ok(
		staleChronicleTrace.some((e) => e.method === "status"),
		"编年史陈旧确认写入前应先复核 status",
	);
	assert.equal(
		staleChronicleTrace.filter((e) => e.method === "defaults").length,
		0,
		"另一页变更后点击编年史旧确认不得覆盖写入 defaults",
	);
	await openFold("sessions");
	await b.wait(`document.querySelector('[data-chronicle-grant="${remoteChronicleSession}"]')?.checkVisibility()`);
	await openFold("advanced");
	await unchecked("[data-chronicle-global-archive]");
	await unchecked("[data-chronicle-global-read]");
	await closeFold("advanced");
	await closeFold("sessions");

	// 恢复全新状态，继续验证“先排除敏感会话”并取消后仍可正常一次确认启用。
	await writeFile(modeFiles.freshChronicle, "fresh");
	await clickRefresh(traces.freshChronicle);
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	await b.click("[data-homes-enable]");
	await waitConfirm();
	await b.click("[data-chronicle-exclude-first]");
	await b.wait(`document.querySelector('[data-homes-fold="sessions"]')?.getAttribute('aria-expanded') === 'true'`);
	const excludedSession = "11111111-1111-4111-8111-111111111111";
	await typeSession("[data-chronicle-session]", excludedSession);
	await b.click("[data-chronicle-add-save]");
	await b.wait(`document.querySelector('[data-chronicle-grant="${excludedSession}"]')?.checkVisibility()`);
	await cancelConfirm();
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	assert.equal(
		(await readTrace(traces.freshChronicle)).filter((e) => e.method === "defaults").length,
		0,
		"取消首次启用不应调用 defaults",
	);

	await clearTrace(traces.freshChronicle);
	await b.click("[data-homes-enable]");
	await waitConfirm();
	await acceptConfirm();
	await b.wait("!document.querySelector('[data-homes-enable]')");
	const chronicleDefaultsCalls = (await readTrace(traces.freshChronicle)).filter((e) => e.method === "defaults");
	assert.deepEqual(chronicleDefaultsCalls, [{ method: "defaults", args: { archive: true, read: true } }]);
	assert.equal(await foldExpanded("sessions"), "true");
	await b.wait(`document.querySelector('[data-chronicle-grant="${excludedSession}"]')?.checkVisibility()`);
	await openFold("advanced");
	await checked("[data-chronicle-global-archive]");
	await checked("[data-chronicle-global-read]");
	// 编年史展开区（高级设置）陈旧确认：另一页修改默认配置后点击旧确认不得写入 defaults，并在展开区 [data-error-line] 提示变更。
	await b.click("[data-chronicle-global-read]");
	await b.wait("document.querySelector('[data-chronicle-global-read]')?.getAttribute('aria-checked') === 'false'");
	await b.click("[data-chronicle-global-read]");
	await waitConfirm('[data-chronicle-global-confirm="read"]');
	await writeFile(modeFiles.freshChronicle, JSON.stringify({ defaults: { archive: false, read: false } }));
	await clearTrace(traces.freshChronicle);
	await acceptConfirm('[data-chronicle-global-confirm="read"]');
	await b.wait(
		`Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && /已在别处更改|changed elsewhere/i.test(el.innerText))`,
	);
	const staleAdvancedChronicle = await readTrace(traces.freshChronicle);
	assert.ok(
		staleAdvancedChronicle.some((e) => e.method === "status"),
		"编年史高级设置写入前应先复核 status",
	);
	assert.equal(
		staleAdvancedChronicle.filter((e) => e.method === "defaults").length,
		0,
		"编年史高级设置陈旧确认不得覆盖写入 defaults",
	);
	await unchecked("[data-chronicle-global-archive]");
	await unchecked("[data-chronicle-global-read]");
	await noModal();
	await fits();

	// 2. 信使全新状态：加载、刷新、展开说明与取消均不调用 route；另一页改为固定信箱后点击旧确认不得覆盖且首页显示 [data-error-line] 提示并呈现最新固定信箱；展开区陈旧确认同样拦截并在展开区提示；高级设置单独开启按任务分信保持提醒关闭；恢复后确认仅调用一次 route({ topics: true, session: "", notify: true })。
	await clearTrace(traces.freshCourier);
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	await clickRefresh(traces.freshCourier);
	await b.click("[data-homes-enable]");
	await waitConfirm("[data-courier-start-confirm]");
	const beforeCourierEnable = await readTrace(traces.freshCourier);
	assert.equal(
		beforeCourierEnable.filter((e) => e.method !== "status" && e.method !== "list").length,
		0,
		"信使加载、刷新与展开首次启用说明均不应执行写操作",
	);

	// 信使陈旧首次启用确认：模拟另一页已改为固定信箱，在轮询前点击旧确认不得调用 route，首页显示 [data-error-line]，并更新为最新固定信箱状态。
	const remoteFixedSession = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
	await writeFile(modeFiles.freshCourier, JSON.stringify({ route: { topics: false, session: remoteFixedSession, notify: false } }));
	await clearTrace(traces.freshCourier);
	await acceptConfirm("[data-courier-start-confirm]");
	await b.wait("!document.querySelector('[data-homes-enable]')");
	await b.wait(
		`Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && /已在别处更改|changed elsewhere/i.test(el.innerText))`,
	);
	const staleCourierTrace = await readTrace(traces.freshCourier);
	assert.ok(
		staleCourierTrace.some((e) => e.method === "status"),
		"信使陈旧确认写入前应先复核 status",
	);
	assert.equal(
		staleCourierTrace.filter((e) => e.method === "route").length,
		0,
		"另一页改成固定信箱后点击信使旧确认不得覆盖写入 route",
	);
	await openFold("advanced");
	await unchecked("[data-courier-topics]");
	await unchecked("[data-courier-notify]");
	assert.equal(await b.evaluate("document.querySelector('[data-courier-session]')?.value"), remoteFixedSession);

	// 信使展开区（高级设置）陈旧确认：点击切换按任务分信确认后，模拟另一页改绑了其他固定会话，点击旧确认不得调用 route，并在展开区 [data-error-line] 提示且更新为最新会话。
	const anotherFixedSession = "ffffffff-ffff-4fff-8fff-ffffffffffff";
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="on"]');
	await writeFile(
		modeFiles.freshCourier,
		JSON.stringify({ route: { topics: false, session: anotherFixedSession, notify: false } }),
	);
	await clearTrace(traces.freshCourier);
	await acceptConfirm('[data-courier-topics-confirm="on"]');
	await b.wait(
		`Array.from(document.querySelectorAll('[data-homes-fold="advanced"] ~ div [data-error-line], [data-error-line]')).some((el) => el.checkVisibility() && /已在别处更改|changed elsewhere/i.test(el.innerText))`,
	);
	const staleAdvancedCourier = await readTrace(traces.freshCourier);
	assert.ok(
		staleAdvancedCourier.some((e) => e.method === "status"),
		"信使高级设置写入前应先复核 status",
	);
	assert.equal(staleAdvancedCourier.filter((e) => e.method === "route").length, 0, "信使高级设置陈旧确认不得覆盖写入 route");
	await unchecked("[data-courier-topics]");
	assert.equal(await b.evaluate("document.querySelector('[data-courier-session]')?.value"), anotherFixedSession);
	await closeFold("advanced");

	// 恢复全新状态，先取消首次启用，再验证高级设置单独开启按任务分信（提醒保持关闭且 route 精确），最后再验证首次启用一次开启两项。
	await writeFile(modeFiles.freshCourier, "fresh");
	await clickRefresh(traces.freshCourier);
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	await b.click("[data-homes-enable]");
	await waitConfirm("[data-courier-start-confirm]");
	await cancelConfirm("[data-courier-start-confirm]");
	assert.equal((await readTrace(traces.freshCourier)).filter((e) => e.method === "route").length, 0, "取消启用不应调用 route");

	// 高级设置单独开启按任务分信：成功后仅开启分信、提醒保持关闭且可手动开启。
	await openFold("advanced");
	await clearTrace(traces.freshCourier);
	await unchecked("[data-courier-topics]");
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="on"]');
	await acceptConfirm('[data-courier-topics-confirm="on"]');
	await checked("[data-courier-topics]");
	await unchecked("[data-courier-notify]");
	assert.equal(await isDisabled("[data-courier-notify]"), false, "按任务分信开启后提醒开关应可用");
	assert.deepEqual(
		(await readTrace(traces.freshCourier)).filter((e) => e.method === "route"),
		[{ method: "route", args: { topics: true, session: "", notify: false } }],
		"高级设置单独开启按任务分信应精确写入 notify: false",
	);
	// 关闭按任务分信回到未使用态，验证首次启用入口恢复，再测一次确认开启两项。
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="off"]');
	await acceptConfirm('[data-courier-topics-confirm="off"]');
	await unchecked("[data-courier-topics]");
	await unchecked("[data-courier-notify]");
	await closeFold("advanced");
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");

	await clearTrace(traces.freshCourier);
	await b.click("[data-homes-enable]");
	await waitConfirm("[data-courier-start-confirm]");
	await acceptConfirm("[data-courier-start-confirm]");
	await b.wait("!document.querySelector('[data-homes-enable]')");
	const courierRouteCalls = (await readTrace(traces.freshCourier)).filter((e) => e.method === "route");
	assert.deepEqual(courierRouteCalls, [{ method: "route", args: { topics: true, session: "", notify: true } }]);
	await openFold("advanced");
	await checked("[data-courier-topics]");
	await checked("[data-courier-notify]");
	await noModal();
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("编年史首次启用陈旧确认在另一页变更后应在首页提示设置已更改", async (t) => {
	await writeFile(modeFiles.freshChronicle, "fresh");
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-fresh-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "验证编年史首次启用陈旧确认后首页 [data-error-line] 变更提示",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const { entries, list, waitStatus, waitConfirm, acceptConfirm } = await settingsHelper(page);
	const [chronicleEntry] = entries;

	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "ready");
	await b.click("[data-homes-enable]");
	await waitConfirm();

	const remoteChronicleSession = "66666666-6666-4666-8666-666666666666";
	await writeFile(
		modeFiles.freshChronicle,
		JSON.stringify({ grants: [{ session: remoteChronicleSession, archive: "new", read: false }] }),
	);
	await clearTrace(traces.freshChronicle);
	await acceptConfirm();
	await b.wait("!document.querySelector('[data-homes-enable]')");
	const staleTrace = await readTrace(traces.freshChronicle);
	assert.equal(staleTrace.filter((e) => e.method === "defaults").length, 0, "另一页变更后不得覆盖写入 defaults");
	const errors = await b.evaluate(
		`Array.from(document.querySelectorAll('[data-error-line]')).filter((el) => el.checkVisibility()).map((el) => el.innerText).join('\\n')`,
	);
	assert.match(
		errors,
		/已在别处更改|changed elsewhere/i,
		"编年史首次启用陈旧确认后应在首页 [data-error-line] 提示设置已在别处更改",
	);
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("编年史首次启用确认等待期间若另一页移除已排除会话，确认不得写入 defaults 并须提示重新确认", async (t) => {
	const excludedSession = "77777777-7777-4777-8777-777777777777";
	await writeFile(
		modeFiles.freshChronicle,
		JSON.stringify({ grants: [{ session: excludedSession, archive: "off", read: false }] }),
	);
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-fresh-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "验证编年史已有排除会话时首次启用确认期间排除被他页移除的防护",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const { entries, list, waitStatus, waitConfirm, acceptConfirm } = await settingsHelper(page);
	const [chronicleEntry] = entries;

	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "ready");
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	await b.click("[data-homes-enable]");
	await waitConfirm();

	// 另一页先移除了原先排除的敏感会话，此时继续点击旧确认不得直接开启全局归档。
	await writeFile(modeFiles.freshChronicle, "fresh");
	await clearTrace(traces.freshChronicle);
	await acceptConfirm();
	const staleTrace = await readTrace(traces.freshChronicle);
	assert.ok(
		staleTrace.some((e) => e.method === "status"),
		"写入前应先复核最新 status",
	);
	assert.equal(
		staleTrace.filter((e) => e.method === "defaults").length,
		0,
		"另一页移除已排除会话后，旧的首次启用确认不得调用 defaults",
	);
	await b.wait("document.querySelector('[data-homes-enable]')?.checkVisibility()");
	const errors = await b.evaluate(
		`Array.from(document.querySelectorAll('[data-error-line]')).filter((el) => el.checkVisibility()).map((el) => el.innerText).join('\\n')`,
	);
	assert.match(
		errors,
		/已在别处更改|排除|重新确认|changed elsewhere|excluded|confirm again/i,
		"另一页移除已排除会话后应在首页 [data-error-line] 提示重新确认",
	);
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("已有固定信箱、状态异常与只读视图下正确显示状态并限制启用和写入操作", async (t) => {
	await writeFile(modeFiles.edgeChronicle, "fatal");
	await writeFile(modeFiles.edgeCourier, "fixed");
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-edge-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试异常状态、已有固定信箱与子工作区只读视图",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const {
		pi,
		entries,
		list,
		openThing,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		unchecked,
		isDisabled,
		rowValue,
		openFold,
		waitConfirm,
		cancelConfirm,
	} = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史：打开失败（device 为空）不显示启用与折叠区；出错（need attention）显示需要处理且设备显示未知；本机未在线显示在线状态未知且设备显示未知。
	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "error");
	await b.wait(`document.querySelector('[data-homes-status="error"]')?.checkVisibility()`);
	assert.match(await b.evaluate("document.body.innerText"), /无法打开档案库/);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-fold]').length"), 0);

	await writeFile(modeFiles.edgeChronicle, "attention");
	await clickRefresh();
	await b.wait(`document.querySelector('[data-homes-status]')?.innerText?.match(/需要处理|Needs attention/i)`);
	assert.doesNotMatch(
		await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"),
		/Homes 在线|Homes online/i,
		"出错时不应显示 Homes 在线",
	);
	await openFold("sync");
	assert.match(await rowValue('[data-chronicle-device-item="edge-main"]'), /^(?:未知|Unknown)$/i, "出错时设备列表不应显示在线");
	assert.doesNotMatch(await b.evaluate("document.body.innerText"), /台在线|devices online/i, "出错时不应显示在线台数");

	await writeFile(modeFiles.edgeChronicle, "ready");
	await clickRefresh();
	await waitStatus("chronicle", "ready");
	await b.wait(`document.querySelector('[data-homes-status="muted"]')?.checkVisibility()`);
	assert.match(
		await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"),
		/在线状态未知|Live status unknown/i,
	);
	assert.match(await rowValue('[data-chronicle-device-item="peer-remote"]'), /^(?:未知|Unknown)$/i);
	assert.doesNotMatch(await b.evaluate("document.body.innerText"), /台在线|devices online/i, "本机未在线时不应显示在线台数");

	// 状态读取失败时单独提示，不当作在线或断网；恢复后提示清除。
	await writeFile(modeFiles.edgeChronicle, "throw");
	await clickRefresh();
	await b.wait(`document.querySelector('[data-homes-status="error"]')?.checkVisibility()`);
	await b.wait(
		`Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && el.innerText.includes('模拟状态读取失败'))`,
	);
	assert.doesNotMatch(
		await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"),
		/Homes 在线|Homes online/i,
	);
	await writeFile(modeFiles.edgeChronicle, "ready");
	await clickRefresh();
	await b.wait(`document.querySelector('[data-homes-status="muted"]')?.checkVisibility()`);
	await noModal();
	await fits();

	// 2. 信使已有固定信箱：不显示首次启用；切换按任务分信时说明会停用固定会话；出错和打开失败时不误报在线。
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	assert.match(await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"), /Homes 在线|Homes online/i);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0, "已有固定信箱不应视为新用户");
	await openFold("advanced");
	await unchecked("[data-courier-topics]");
	assert.equal(await b.evaluate("document.querySelector('[data-courier-session]')?.value"), "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="on"]');
	assert.match(
		await b.evaluate(`document.querySelector('[data-courier-topics-confirm="on"]')?.innerText ?? ''`),
		/固定会话将失去权限|fixed session loses access/i,
	);
	await cancelConfirm('[data-courier-topics-confirm="on"]');

	await writeFile(modeFiles.edgeCourier, "attention");
	await clickRefresh();
	await b.wait(`document.querySelector('[data-homes-status]')?.innerText?.match(/需要处理|Needs attention/i)`);
	assert.doesNotMatch(
		await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"),
		/Homes 在线|Homes online/i,
		"信使出错时不应显示 Homes 在线",
	);
	await openFold("sync");
	assert.match(await rowValue('[data-courier-device-item="edge-main"]'), /^(?:未知|Unknown)$/i, "信使出错时设备列表不应显示在线");
	assert.doesNotMatch(await b.evaluate("document.body.innerText"), /台在线|devices online/i, "信使出错时不应显示在线台数");

	await writeFile(modeFiles.edgeCourier, "throw");
	await clickRefresh();
	await b.wait(`document.querySelector('[data-homes-status="error"]')?.checkVisibility()`);
	await b.wait(
		`Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && el.innerText.includes('模拟信箱状态读取失败'))`,
	);
	await writeFile(modeFiles.edgeCourier, "fatal");
	await clickRefresh();
	await b.wait("document.body.innerText.includes('无法打开信箱')");
	await waitStatus("courier", "error");
	await b.wait(`document.querySelector('[data-homes-status="error"]')?.checkVisibility()`);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-fold]').length"), 0);
	await writeFile(modeFiles.edgeCourier, "fixed");

	// 3. 子会话工作区继承视图为只读（readOnly=true）：可查看折叠详情，不显示写按钮，开关不可操作。
	const by = { kind: "person", person: page.as.person };
	const childSession = await server.host.root(
		async (host) =>
			(
				await makeWorkspace(
					await host.get(Things, {}),
					SessionWorkspace,
					{ name: "只读检查会话", workspace: pi, input: {}, by },
					host,
				)
			).workspace,
		ctx,
	);
	await openThing(chronicleEntry, childSession);
	await b.wait(`document.querySelector('[data-things-thing-settings="above"]') !== null`);
	await waitStatus("chronicle", "ready");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0);
	await openFold("sync");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-chronicle-sync]').length"), 0, "只读视图不应显示立即同步");
	await openFold("advanced");
	assert.equal(await isDisabled("[data-chronicle-global-archive]"), true, "只读视图全局归档开关应禁用");
	assert.equal(await isDisabled("[data-chronicle-global-read]"), true, "只读视图全局检索开关应禁用");
	await openFold("sessions");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-chronicle-add-save]').length"), 0, "只读视图不应显示新增授权");
	await fits();

	await openThing(courierEntry, childSession);
	await b.wait(`document.querySelector('[data-things-thing-settings="above"]') !== null`);
	await waitStatus("courier", "ready");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-homes-enable]').length"), 0);
	await openFold("sync");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-sync]').length"), 0, "只读视图不应显示立即同步");
	await openFold("advanced");
	assert.equal(await isDisabled("[data-courier-topics]"), true, "只读视图按任务分信开关应禁用");
	assert.equal(await isDisabled("[data-courier-notify]"), true, "只读视图提醒开关应禁用");
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-save]').length"), 0, "只读视图不应显示保存按钮");
	await noModal();
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("手机设置页在 Homes 就绪停留期间定期刷新状态，不误报延迟且不打断折叠区、草稿、焦点与行内确认", async (t) => {
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, `homes-live-${name}`)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试使用缩短轮询周期的 Homes 模拟插件副本",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	const {
		entries,
		list,
		waitStatus,
		waitRefreshIdle,
		fits,
		noModal,
		unchecked,
		checked,
		isDisabled,
		waitRowValue,
		openFold,
		waitConfirm,
		acceptConfirm,
		typeSession,
	} = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史：展开多个折叠区，停留超过延迟告警阈值（700ms），保持 Homes 在线、自动看到新在线状态与队列清零，同时保留草稿、焦点与行内确认。
	await list();
	await b.click(chronicleEntry.row);
	await waitStatus("chronicle", "ready");
	await openFold("sync");
	await openFold("sessions");
	await openFold("advanced");
	await b.wait(`document.querySelector('[data-chronicle-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="fresh"]')?.checkVisibility()`);
	const draftSession = "11111111-1111-4111-8111-111111111111";
	await typeSession("[data-chronicle-session]", draftSession);
	await unchecked("[data-chronicle-global-archive]");
	await b.click("[data-chronicle-global-archive]");
	await waitConfirm('[data-chronicle-global-confirm="archive"]');
	// 重新聚焦到草稿输入框，验证多轮定期刷新既不关闭行内确认也不抢走焦点。
	await b.evaluate("document.querySelector('[data-chronicle-session]')?.focus()");
	// 等待超过延迟告警阈值（700 毫秒），覆盖多轮 200 毫秒的定期刷新。
	await sleep(1000);
	assert.equal(
		await b.evaluate("document.querySelector('[data-chronicle-sync-lag]')?.getAttribute('data-chronicle-sync-lag')"),
		"fresh",
	);
	assert.match(await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"), /Homes 在线|Homes online/i);
	await waitRowValue('[data-chronicle-device-item="laptop-live"]', /^(?:在线|Online)$/i);
	await b.wait(`document.querySelector('[data-chronicle-queue="0"]')?.checkVisibility()`);
	assert.ok(
		await b.evaluate(`Boolean(document.querySelector('[data-chronicle-global-confirm="archive"] [data-homes-confirm]'))`),
		"定期刷新不应关闭行内确认",
	);
	assert.equal(await b.evaluate("document.querySelector('[data-chronicle-session]')?.value"), draftSession, "定期刷新不应清空草稿");
	assert.equal(
		await b.evaluate("document.activeElement === document.querySelector('[data-chronicle-session]')"),
		true,
		"定期刷新不应抢走输入框焦点",
	);
	await acceptConfirm('[data-chronicle-global-confirm="archive"]');
	await checked("[data-chronicle-global-archive]");
	assert.equal(await b.evaluate("document.querySelector('[data-chronicle-session]')?.value"), draftSession);

	// 确定性防乱序验证：先暂停定期轮询，挂起一条手动刷新发起的旧 status 响应（不含 draftSession），待写入成功渲染后再释放，验证不会回退状态。
	const holdFile = join(liveGateDir, "hold");
	const heldFile = join(liveGateDir, "held");
	const releaseFile = join(liveGateDir, "release");
	const releasedFile = join(liveGateDir, "released");
	for (const file of [holdFile, heldFile, releaseFile, releasedFile]) await rm(file, { force: true });
	await b.evaluate(`(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
	})()`);
	await sleep(60);
	await writeFile(holdFile, "hold");
	try {
		await b.click("[data-homes-refresh]");
		await waitUntil(() => existsSync(heldFile), "等待旧 status 请求被挂起");
		assert.equal(await isDisabled("[data-homes-refresh]"), true, "旧 status 未返回时刷新按钮应处于 aria-disabled 状态");
		await b.click("[data-chronicle-add-save]");
		await b.wait(`document.querySelector('[data-chronicle-grant="${draftSession}"]')?.checkVisibility()`);
		assert.equal(await isDisabled("[data-homes-refresh]"), true, "写入完成后旧 status 仍应在途未返回");
		await writeFile(releaseFile, "release");
		await waitUntil(() => existsSync(releasedFile), "等待挂起的旧 status 响应释放");
		await waitRefreshIdle();
		assert.equal(
			await b.evaluate(`Boolean(document.querySelector('[data-chronicle-grant="${draftSession}"]')?.checkVisibility())`),
			true,
			"晚到的旧 status 响应不应覆盖已写入的排除会话",
		);
	} finally {
		if (!existsSync(releaseFile)) await writeFile(releaseFile, "release");
	}
	await noModal();
	await fits();

	// 页面不可见时暂停轮询，恢复可见时立即刷新。
	const readCount = () =>
		b.evaluate(
			`Number((document.body.innerText.match(/(?:跳过疑似含凭据的消息（本机）|Possible credentials skipped here)\\s*(\\d+)/) ?? [])[1] ?? NaN)`,
		);
	const hiddenStart = await readCount();
	assert.ok(Number.isFinite(hiddenStart) && hiddenStart >= 2);
	await sleep(550);
	assert.equal(await readCount(), hiddenStart, "页面不可见时不应继续轮询");
	await b.evaluate(`(() => {
		delete document.visibilityState;
		document.dispatchEvent(new Event("visibilitychange"));
	})()`);
	await b.wait(
		`Number((document.body.innerText.match(/(?:跳过疑似含凭据的消息（本机）|Possible credentials skipped here)\\s*(\\d+)/) ?? [])[1] ?? 0) > ${hiddenStart}`,
	);
	assert.equal(
		await b.evaluate("document.querySelector('[data-chronicle-sync-lag]')?.getAttribute('data-chronicle-sync-lag')"),
		"fresh",
	);

	// 2. 信使：展开多个折叠区，停留超过延迟告警阈值，定期刷新 status 与 list，保持 Homes 在线、看到新在线状态与新来信，且不打断换绑草稿、焦点与行内确认。
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await openFold("sync");
	await openFold("topics");
	await openFold("letters");
	await b.wait(`document.querySelector('[data-courier-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="fresh"]')?.checkVisibility()`);
	const topicId = "desk-main/11111111-1111-4111-8111-111111111111";
	const nextSession = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	await b.click(`[data-courier-topic="${topicId}"]`);
	await b.wait("document.querySelector('[data-courier-topic-session]')?.checkVisibility()");
	await typeSession("[data-courier-topic-session]", nextSession);
	await b.click("[data-courier-topic-save]");
	await waitConfirm("[data-courier-topic-confirm]");
	await b.evaluate("document.querySelector('[data-courier-topic-session]')?.focus()");
	await sleep(1000);
	assert.ok(
		await b.evaluate("Boolean(document.querySelector('[data-courier-topic-confirm] [data-homes-confirm]'))"),
		"定期刷新不应关闭换绑行内确认",
	);
	assert.equal(
		await b.evaluate("document.querySelector('[data-courier-topic-session]')?.value"),
		nextSession,
		"定期刷新不应清空换绑草稿",
	);
	assert.equal(
		await b.evaluate("document.activeElement === document.querySelector('[data-courier-topic-session]')"),
		true,
		"定期刷新不应抢走换绑输入框焦点",
	);
	await acceptConfirm("[data-courier-topic-confirm]");
	await b.wait("!document.querySelector('[data-courier-topic-session]')?.checkVisibility()");
	assert.equal(
		await b.evaluate("document.querySelector('[data-courier-sync-lag]')?.getAttribute('data-courier-sync-lag')"),
		"fresh",
	);
	assert.match(await b.evaluate("document.querySelector('[data-homes-status]')?.innerText ?? ''"), /Homes 在线|Homes online/i);
	await waitRowValue('[data-courier-device-item="laptop-live"]', /^(?:在线|Online)$/i);
	await b.wait(`document.querySelector('[data-courier-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-letter="laptop-live/live-1"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-topic="${topicId}"]')?.innerText?.includes('bbbbbbbb')`);
	await noModal();
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("正式服务端：在 Pi 中归档的会话可从添加入口和已有条目永久禁录，恢复后不再收录，无法核实的 ID 不能禁录", async (t) => {
	const own = "desk-alpha";
	const homes = await startSeededHomes(join(root, "formal-homes"), "http://127.0.0.1:9", { retention: true });
	t.after(() => homes.close());
	const copies = services.map(({ name }) => join(root, `formal-${name}`));
	for (const [i, { name }] of services.entries()) {
		await cp(resolve(import.meta.dirname, "../dist", name), copies[i], { recursive: true });
	}
	const page = await openPage(
		{
			plugins: [...copies, TEST_MODEL_PROVIDER],
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer: "测试会接入独立的 Homes 服务并归档、删除会话",
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { browser: b, server } = page;
	await enableHomesChronicle(server, copies[0], homes, own, homes.totalSessions);
	const me = await owner(server, ctx);
	const manage = (method, args = {}) => callThing(server, me, Archive, "manage", method, args);
	const listed = async () => (await callThing(server, me, Browse, "view", "sessions", { device: own, limit: 50 })).sessions;
	const client = await server.client(me, ctx);
	t.after(() => client.close(ctx));
	const move = (method, args) =>
		client.root(async (host) => {
			const held = await host.get(Workspace, { workspace: PI_WORKSPACE });
			return withTicks(held, "move")[method](args, host);
		}, ctx);
	const archive = (workspace, archived) => move("archiveWorkspace", { workspace, archived });
	const things = (run) => server.host.root(async (host) => run(await host.get(Things, {}), host), ctx);
	const forgotten = () => readSnapshot(join(root, "formal-homes", "homes-server")).retention.forgotten.length;
	const make = (name) => createRecentSession(server, { name, prompt: `${name}的提问`, reply: `${name}的回答` });

	const added = await make("归档后按 ID 禁录");
	const granted = await make("归档后从授权条目禁录");
	const excluded = await make("归档后从排除条目禁录");
	const vanished = await make("确认期间被删除");
	const live = await make("确认期间被归档");
	await manage("grant", { session: granted, archive: "all", read: false });
	await manage("grant", { session: excluded, archive: "off", read: false });
	await waitUntil(async () => (await listed()).some((row) => row.session === granted && row.count === 2), "等待已授权会话收录");
	const project = await makeProject({ server }, "formal-project");
	const shelved = await makeProject({ server }, "formal-shelved");
	const removed = await make("已彻底删除");
	await move("removeWorkspace", { workspace: removed });
	for (const workspace of [added, granted, excluded, vanished, shelved]) await archive(workspace, true);

	const ui = await settingsHelper(page);
	const { openThing, waitStatus, openFold, closeFold, isDisabled, replaceInput, waitConfirm, acceptConfirm, cancelConfirm } = ui;
	const [entry] = ui.entries;
	const addForget = "[data-chronicle-add-forget]";
	const confirm = "[data-chronicle-forget-confirm]";
	const textOf = (selector) => b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
	const gone = (selector) => b.wait(`!document.querySelector(${JSON.stringify(selector)})`);
	const enabled = (selector) =>
		b.wait(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el) && !el.matches(':disabled, [aria-disabled="true"]'); })()`,
		);
	const located = (state) => b.wait(`document.querySelector('[data-chronicle-located="${state}"]')?.checkVisibility()`);
	const type = (value) => replaceInput("[data-chronicle-session]", value);
	await openThing(entry);
	await waitStatus("chronicle", "ready");
	await ui.setLocale("zh-Hans");
	await openFold("sessions");

	// 按 ID 添加：已归档的会话核实后可以直接禁录。
	await type(added);
	await enabled(addForget);
	await b.wait("document.querySelector('[data-chronicle-session]')?.labels[0].innerText.includes('已在 Pi 中归档')");
	await b.click(addForget);
	await assertConfirmOrder(b, await waitConfirm(confirm), "cancel");
	assert.match(await textOf(confirm), new RegExp(`来源：本机（${own}） · 会话 ${added}`));
	await cancelConfirm(confirm);
	assert.equal(forgotten(), 0, "取消后不应禁录");
	await b.click(addForget);
	await waitConfirm(confirm);
	await acceptConfirm(confirm);
	await waitUntil(() => forgotten() === 1, "等待第一个禁录标记");

	// 已有授权和排除条目。
	for (const [i, session] of [granted, excluded].entries()) {
		await openFold(`session-${session}`);
		await enabled("[data-chronicle-forget]");
		await b.click("[data-chronicle-forget]");
		await waitConfirm(confirm);
		assert.match(await textOf(confirm), new RegExp(session));
		await acceptConfirm(confirm);
		await gone(`[data-chronicle-grant="${session}"]`);
		await waitUntil(() => forgotten() === i + 2, "等待条目的禁录标记");
	}

	// 只在其他设备有档案、已彻底删除的会话，以及未归档和已归档的其他工作区都不能禁录。
	for (const [session, state] of [
		[TITLE_SESSION_ID, "missing"],
		[removed, "missing"],
		[project, "other"],
		[shelved, "other"],
	]) {
		await type(session);
		await located(state);
		assert.equal(await isDisabled(addForget), true, state);
	}

	// 还原备份期间无法核实，结束后由用户重新核对。
	const { restore } = await things((api, host) => api.beginRestore({ kind: "pi.backup.backup" }, host));
	try {
		await type(vanished);
		await located("unknown");
		assert.equal(await isDisabled(addForget), true);
		await b.click("[data-chronicle-locate]");
		await located("unknown");
		assert.equal(await isDisabled(addForget), true);
	} finally {
		await things((api, host) => api.endRestore({ restore }, host));
	}
	await b.click("[data-chronicle-locate]");
	await enabled(addForget);

	// 核实后才开始还原：调用被宿主拒绝，不沿用之前的结果，原确认也取消。
	await b.click(addForget);
	await waitConfirm(confirm);
	const again = await things((api, host) => api.beginRestore({ kind: "pi.backup.backup" }, host));
	try {
		await b.click(`${confirm} [data-homes-accept]`);
		await located("unknown");
		await gone(confirm);
		assert.equal(await isDisabled(addForget), true);
	} finally {
		await things((api, host) => api.endRestore({ restore: again.restore }, host));
	}
	await b.click("[data-chronicle-locate]");
	await enabled(addForget);
	assert.equal(forgotten(), 3);

	// 确认显示后原会话被彻底删除，服务端重新核实并拒绝。
	await b.click(addForget);
	await waitConfirm(confirm);
	await move("removeWorkspace", { workspace: vanished });
	await b.click(`${confirm} [data-homes-accept]`);
	await b.wait(
		"[...document.querySelectorAll('[data-error-line]')].some((el) => el.checkVisibility() && /未找到本机会话/.test(el.innerText))",
	);
	await located("missing");
	await gone(confirm);
	assert.equal(await isDisabled(addForget), true);
	assert.equal(forgotten(), 3);

	// 确认显示后会话被归档，原确认取消，重新核实后才能再次操作。
	await type(live);
	await enabled(addForget);
	await b.click(addForget);
	await waitConfirm(confirm);
	await archive(live, true);
	await gone(confirm);
	await enabled(addForget);
	assert.equal(await b.evaluate(`document.querySelectorAll('${confirm}').length`), 0, "核实后不应自动恢复确认");
	await closeFold("sessions");
	assert.equal(forgotten(), 3);

	// 恢复会话并开启自动归档，已禁录的会话不再收录。对照会话用于确认扫描已经生效。
	for (const session of [added, granted, excluded, live]) await archive(session, false);
	await manage("defaults", { archive: true, read: false });
	await manage("rescan");
	await waitUntil(async () => {
		const { progress } = await manage("status");
		return !progress.running && (await listed()).some((row) => row.session === live && row.count === 2);
	}, "等待对照会话补录");
	const sessions = (await listed()).map((row) => row.session);
	for (const session of [added, granted, excluded]) assert.ok(!sessions.includes(session), "已禁录的会话不应重新收录");
	await openFold("sessions");
	await type(added);
	await enabled(addForget);
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});
