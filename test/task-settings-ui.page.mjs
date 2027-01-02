// 在真实浏览器中验证信使跨设备任务设置页：任务支持能力、旧模式、开关双向撤销、授权开关行为、失败不误显示与权限隔离。
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, openPage, owner, PHONE, person, targetPath, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Inbox } from "../packages/courier/contract.ts";
import {
	clearTrace,
	mockFreshChronicleServer,
	mockFreshCourierServer,
	readTrace,
	services,
	settingsHelper,
	waitUntil,
} from "./settings-page-fixtures.mjs";

const PEER = "laptop-peer";
const LONG_PEER = "studio-with-a-very-long-device-name-0001";

let root;
let traceCourier;
let modeCourier;
let modeChronicle;

before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-task-settings-"));
	traceCourier = join(root, "trace-courier.jsonl");
	modeCourier = join(root, "mode-courier.json");
	modeChronicle = join(root, "mode-chronicle.json");
	for (const { name } of services) {
		await cp(resolve(import.meta.dirname, "../dist", name), join(root, name), { recursive: true });
	}
	await writeFile(
		join(root, "chronicle", "server.ts"),
		mockFreshChronicleServer(join(root, "trace-chronicle.jsonl"), modeChronicle),
	);
	await writeFile(join(root, "courier", "server.ts"), mockFreshCourierServer(traceCourier, modeCourier));
});

after(async () => {
	if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const taskSwitch = (direction, peer) => `[data-courier-task-${direction}="${peer}"]`;
const taskConfirm = (direction) => `[data-courier-task-confirm="${direction}"]`;
const setCourier = (patch) => writeFile(modeCourier, typeof patch === "string" ? patch : JSON.stringify(patch));
const policyCalls = async () => (await readTrace(traceCourier)).filter((e) => e.method === "taskPolicy").map((e) => e.args);

const visibleErrors = (b) =>
	b.evaluate(
		`Array.from(document.querySelectorAll('[data-error-line]')).filter((el) => el.checkVisibility()).map((el) => el.innerText.trim()).join('\\n')`,
	);

const waitError = (b, pattern) =>
	b.wait(
		`Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}).test(el.innerText))`,
	);

const waitChecked = (b, selector, value) =>
	b.wait(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-checked') === ${JSON.stringify(String(value))}`);

const switchRowText = (b, selector) =>
	b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.closest('li')?.innerText ?? ''`);

async function assertConfirmCancelFirst(b, selector) {
	const buttons = JSON.stringify(`${selector} button`);
	const rows = await b.evaluate(`Array.from(document.querySelectorAll(${buttons}), (button) => ({
		action: button.hasAttribute('data-homes-accept') ? 'accept' : 'cancel',
		top: button.getBoundingClientRect().top,
		tabIndex: button.tabIndex,
		type: button.type,
		focused: button === document.activeElement,
	}))`);
	assert.deepEqual(
		rows.map((row) => row.action),
		["cancel", "accept"],
		`${selector} 应为取消在上、确认在下`,
	);
	assert.ok(rows[0].top < rows[1].top, `${selector} 按钮上下位置应与 DOM 顺序一致`);
	assert.ok(!rows.some((row) => row.focused), `${selector} 行内确认不应抢焦点`);
	assert.ok(
		rows.every((row) => row.tabIndex === 0 && row.type === "button"),
		`${selector} 应使用自然焦点顺序的普通按钮`,
	);
}

async function refreshTaskAccess(clickRefresh) {
	const before = (await readTrace(traceCourier)).filter((e) => e.method === "taskAccess").length;
	await clickRefresh(traceCourier);
	await waitUntil(
		async () => (await readTrace(traceCourier)).filter((e) => e.method === "taskAccess").length > before,
		"等待刷新后重新读取 taskAccess",
	);
}

async function openOwnerCourier(t, ownServer) {
	const page = await openPage(
		{
			plugins: services.map(({ name }) => join(root, name)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport: PHONE,
			ownServer,
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const helper = await settingsHelper(page);
	return { page, b: page.browser, server: page.server, helper, courierEntry: helper.entries[1] };
}

async function openAsRole(t, name, role, ownServer) {
	const page = await openPage(
		{
			plugins: services.map(({ name: svc }) => join(root, svc)),
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: async (srv, c) => {
				const { pi } = await thingsStore(srv.host, c);
				return person(srv, { name, in: [pi], role }, c);
			},
			viewport: PHONE,
			ownServer,
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	const { pi } = await thingsStore(page.server.host, ctx);
	const thing = await page.server.host.root(
		async (host) => until((await host.get(OneThing, { kind: Inbox.name })).thing, (id) => id !== "", host),
		ctx,
	);
	await page.open(targetPath([pi], { kind: "thing", workspace: pi, thing }, { kind: "settings" }));
	return page;
}

test("手机与桌面设置页：跨设备任务默认全关、行内确认、双方匹配、直接关闭、陈旧确认与中英文切换", async (t) => {
	await writeFile(modeChronicle, "fresh");
	await setCourier({
		peers: [PEER, LONG_PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: true },
	});
	const { b, server, helper, courierEntry } = await openOwnerCourier(t, "验证跨设备任务授权主流程与中英文及视口适配");
	const {
		list,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		checked,
		unchecked,
		openFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
		setLocale,
	} = helper;

	// 高级设置默认折叠，加载和顶部刷新均不调用 taskAccess。
	await clearTrace(traceCourier);
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await clickRefresh(traceCourier);
	assert.equal((await readTrace(traceCourier)).filter((e) => e.method === "taskAccess").length, 0, "折叠时不应调用 taskAccess");

	// 展开高级设置后读取 taskAccess，两台设备（含长设备名）默认全关。
	await openFold("advanced");
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("send", PEER))})?.checkVisibility()`);
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("receive", LONG_PEER))})?.checkVisibility()`);
	for (const peer of [PEER, LONG_PEER]) {
		await unchecked(taskSwitch("send", peer));
		await unchecked(taskSwitch("receive", peer));
	}
	await fits();
	await noModal();

	// 开启派发必须先经行内确认，取消不写入。
	await clearTrace(traceCourier);
	await b.click(taskSwitch("send", PEER));
	await assertConfirmCancelFirst(b, await waitConfirm(taskConfirm("send")));
	assert.match(
		await b.evaluate(`document.querySelector(${JSON.stringify(taskConfirm("send"))})?.innerText ?? ''`),
		/不能使用终端、文件或其他工具|no terminal, files or other tools/i,
	);
	assert.equal((await policyCalls()).length, 0, "展开确认前不应写入 taskPolicy");
	await cancelConfirm(taskConfirm("send"));
	await unchecked(taskSwitch("send", PEER));
	assert.equal((await policyCalls()).length, 0, "取消确认不应写入 taskPolicy");

	// 确认开启派发：对端未同意接收时显示等待对端。
	await b.click(taskSwitch("send", PEER));
	await waitConfirm(taskConfirm("send"));
	await acceptConfirm(taskConfirm("send"));
	await waitChecked(b, taskSwitch("send", PEER), true);
	assert.deepEqual(await policyCalls(), [{ peer: PEER, send: true, receive: false, revision: "" }]);
	assert.match(
		await switchRowText(b, taskSwitch("send", PEER)),
		/还需在 laptop-peer 上允许接收|laptop-peer also has to allow receiving/i,
	);
	assert.equal(await visibleErrors(b), "");

	// 模拟对端双方同意，接着开启本机接收：因已有派发授权，确认文案须提示未完成任务会停止；确认后两方向均为“双方已同意”。
	await setCourier({ _task: { remote: { [PEER]: { send: true, receive: true } } } });
	await b.click(taskSwitch("receive", PEER));
	await assertConfirmCancelFirst(b, await waitConfirm(taskConfirm("receive")));
	const receiveConfirmText = await b.evaluate(`document.querySelector(${JSON.stringify(taskConfirm("receive"))})?.innerText ?? ''`);
	assert.match(receiveConfirmText, /未完成的任务会停止|Unfinished tasks with/i);
	assert.match(receiveConfirmText, /不能使用终端、本机文件或其他工具|no terminal, local files or other tools/i);
	await acceptConfirm(taskConfirm("receive"));
	await waitChecked(b, taskSwitch("receive", PEER), true);
	assert.deepEqual((await policyCalls()).at(-1), { peer: PEER, send: true, receive: true, revision: "rev-1" });
	assert.match(await switchRowText(b, taskSwitch("send", PEER)), /双方已同意|Allowed on both devices/i);
	assert.match(await switchRowText(b, taskSwitch("receive", PEER)), /双方已同意|Allowed on both devices/i);

	// 关闭派发开关立即生效，无需二次确认，且携带最新 revision。
	await b.click(taskSwitch("send", PEER));
	await waitChecked(b, taskSwitch("send", PEER), false);
	assert.equal(await b.evaluate(`document.querySelectorAll('[data-courier-task-confirm]').length`), 0);
	assert.deepEqual((await policyCalls()).at(-1), { peer: PEER, send: false, receive: true, revision: "rev-2" });

	// 确认框展开期间点击刷新且后端策略已变化：自动取消旧确认并提示已过期。
	await b.click(taskSwitch("send", LONG_PEER));
	await waitConfirm(taskConfirm("send"));
	await setCourier({ _task: { policies: { [LONG_PEER]: { send: false, receive: false, revision: "remote-rev-8" } } } });
	await refreshTaskAccess(clickRefresh);
	await b.wait(`!document.querySelector(${JSON.stringify(taskConfirm("send"))})`);
	await waitError(b, /原确认已取消|confirmation was cancelled/i);

	// 确认期间另一页改动了该设备策略（revision 改变）：未刷新直接点击旧确认不得调用 taskPolicy，提示设置已在别处更改。
	await b.click(taskSwitch("send", LONG_PEER));
	await waitConfirm(taskConfirm("send"));
	const beforeStale = (await policyCalls()).length;
	await setCourier({ _task: { policies: { [LONG_PEER]: { send: false, receive: true, revision: "remote-rev-9" } } } });
	await acceptConfirm(taskConfirm("send"));
	await waitError(b, /已在别处更改|changed elsewhere/i);
	assert.equal((await policyCalls()).length, beforeStale, "陈旧确认不得覆盖写入 taskPolicy");
	await unchecked(taskSwitch("send", LONG_PEER));
	await checked(taskSwitch("receive", LONG_PEER));

	// 英文界面与桌面视口适配检查。
	await setLocale("en");
	await b.wait(
		`document.querySelector(${JSON.stringify(taskSwitch("receive", PEER))})?.closest('li')?.innerText?.includes('Allowed on both devices')`,
	);
	await b.click(taskSwitch("send", LONG_PEER));
	await waitConfirm(taskConfirm("send"));
	assert.doesNotMatch(
		await b.evaluate(`document.querySelector(${JSON.stringify(taskConfirm("send"))})?.innerText ?? ''`),
		/[\u4e00-\u9fff]/,
		"英文状态下任务确认文案不应残留中文",
	);
	await cancelConfirm(taskConfirm("send"));
	await b.size(DESKTOP);
	await fits();
	await noModal();
	await setLocale(null);
	await b.size(PHONE);

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("关闭按任务分信与新来信提醒的双向影响：立即撤销授权且重开不自动恢复，条件不满足时不可新开但可撤销", async (t) => {
	await writeFile(modeChronicle, "fresh");
	await setCourier("fresh");
	const { b, server, helper, courierEntry } = await openOwnerCourier(t, "验证关闭按任务分信与新来信提醒对任务权限的双向撤销");
	const { list, waitStatus, clickRefresh, fits, noModal, checked, unchecked, isDisabled, openFold, waitConfirm, acceptConfirm } =
		helper;
	const confirmOn = async (direction, peer) => {
		await b.click(taskSwitch(direction, peer));
		await waitConfirm(taskConfirm(direction));
		await acceptConfirm(taskConfirm(direction));
		await waitChecked(b, taskSwitch(direction, peer), true);
	};

	// 首次启用仅开启基础能力，不会自动打开任何设备的跨设备任务权限。
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await b.click("[data-homes-enable]");
	await waitConfirm("[data-courier-start-confirm]");
	await acceptConfirm("[data-courier-start-confirm]");
	await b.wait("!document.querySelector('[data-homes-enable]')");

	await openFold("advanced");
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("send", PEER))})?.checkVisibility()`);
	await checked("[data-courier-topics]");
	await checked("[data-courier-notify]");
	await unchecked(taskSwitch("send", PEER));
	await unchecked(taskSwitch("receive", PEER));
	assert.match(
		await switchRowText(b, "[data-courier-notify]"),
		/跨设备任务会停止|stops cross-device tasks/i,
		"Homes 按任务分信模式下新来信提醒说明应告知关闭会撤销任务授权",
	);

	// 授权派发与接收，并校验单方接收等待文案。
	await confirmOn("send", PEER);
	await confirmOn("receive", PEER);
	assert.match(
		await switchRowText(b, taskSwitch("receive", PEER)),
		/还需在 laptop-peer 上允许向本机派发|laptop-peer also has to allow sending/i,
	);

	// 关闭新来信提醒：立即撤销全部设备任务授权并禁用新开，显示条件提示。
	await b.click("[data-courier-notify]");
	await waitChecked(b, "[data-courier-notify]", false);
	await waitChecked(b, taskSwitch("send", PEER), false);
	await waitChecked(b, taskSwitch("receive", PEER), false);
	assert.equal(await isDisabled(taskSwitch("send", PEER)), true);
	assert.equal(await isDisabled(taskSwitch("receive", PEER)), true);
	await b.wait("document.querySelector('[data-courier-task-note]')?.checkVisibility()");
	assert.match(
		await b.evaluate("document.querySelector('[data-courier-task-note]')?.innerText ?? ''"),
		/按任务分信|新来信提醒|per-task sessions|new-mail alerts/i,
	);

	// 重新开启新来信提醒：授权不会自动恢复。
	await b.click("[data-courier-notify]");
	await waitConfirm("[data-courier-notify-confirm]");
	await acceptConfirm("[data-courier-notify-confirm]");
	await waitChecked(b, "[data-courier-notify]", true);
	await b.wait("!document.querySelector('[data-courier-task-note]')");
	await unchecked(taskSwitch("send", PEER));
	await unchecked(taskSwitch("receive", PEER));
	assert.equal(await isDisabled(taskSwitch("send", PEER)), false);

	// 再次开启派发授权，然后关闭按任务分信：确认说明必须提示停止任务并撤销授权，确认后提醒一并关闭、授权撤销且重开不自动恢复。
	await confirmOn("send", PEER);
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="off"]');
	assert.match(
		await b.evaluate(`document.querySelector('[data-courier-topics-confirm="off"]')?.innerText ?? ''`),
		/重新授权各设备|allow each device/i,
	);
	await acceptConfirm('[data-courier-topics-confirm="off"]');
	await unchecked("[data-courier-topics]");
	await unchecked("[data-courier-notify]");
	await waitChecked(b, taskSwitch("send", PEER), false);
	assert.equal(await isDisabled(taskSwitch("send", PEER)), true);

	// 重新开启按任务分信与提醒后，之前的派发授权仍保持关闭。
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="on"]');
	await acceptConfirm('[data-courier-topics-confirm="on"]');
	await b.click("[data-courier-notify]");
	await waitConfirm("[data-courier-notify-confirm]");
	await acceptConfirm("[data-courier-notify-confirm]");
	await b.wait("!document.querySelector('[data-courier-task-note]')");
	await unchecked(taskSwitch("send", PEER));

	// 条件不满足但存在遗留授权时：未开启方向禁用，已开启方向显示暂时不可用且仍可直接撤销。
	await setCourier({
		peers: [PEER, LONG_PEER],
		route: { topics: true, session: "", notify: false },
		_task: { reset: true, supported: true, policies: { [PEER]: { send: false, receive: true, revision: "legacy-rev-1" } } },
	});
	await refreshTaskAccess(clickRefresh);
	await b.wait("document.querySelector('[data-courier-task-note]')?.checkVisibility()");
	await unchecked(taskSwitch("send", PEER));
	await checked(taskSwitch("receive", PEER));
	assert.equal(await isDisabled(taskSwitch("send", PEER)), true, "条件不满足时不可新开派发");
	assert.equal(await isDisabled(taskSwitch("send", LONG_PEER)), true, "条件不满足时其他设备开关应禁用");
	assert.equal(await isDisabled(taskSwitch("receive", PEER)), false, "条件不满足时已有授权仍应允许撤销");
	assert.match(await switchRowText(b, taskSwitch("receive", PEER)), /暂时不可用|unavailable for now/i);

	await clearTrace(traceCourier);
	await b.click(taskSwitch("receive", PEER));
	await waitChecked(b, taskSwitch("receive", PEER), false);
	assert.deepEqual(await policyCalls(), [{ peer: PEER, send: false, receive: false, revision: "legacy-rev-1" }]);
	assert.equal(await isDisabled(taskSwitch("receive", PEER)), true, "撤销完成后在条件不满足下应恢复禁用");
	await noModal();
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("旧模式、未升级 Homes 服务、无受信设备与读取/写入失败不误显示", async (t) => {
	await writeFile(modeChronicle, "fresh");
	await setCourier({
		transport: "folder",
		devices: undefined,
		peers: [PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: false },
	});
	const { b, server, helper, courierEntry } = await openOwnerCourier(t, "验证旧模式、未升级 Homes、空设备列表与读写失败不误显示");
	const {
		list,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		checked,
		unchecked,
		isDisabled,
		openFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
	} = helper;

	// 1. 旧模式（folder / github）：不调用 taskAccess，显示不支持说明，无报错，且关闭开关不误显示 Homes 任务撤权文案。
	await clearTrace(traceCourier);
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await openFold("advanced");
	await b.wait("document.querySelector('[data-courier-task-note]')?.checkVisibility()");
	await clickRefresh(traceCourier);
	assert.equal((await readTrace(traceCourier)).filter((e) => e.method === "taskAccess").length, 0, "旧模式不应调用 taskAccess");
	assert.equal(
		(await readTrace(traceCourier)).some((e) => e.method === "handoffAccess"),
		false,
	);
	assert.match(await b.evaluate("document.querySelector('[data-courier-task-note]')?.innerText ?? ''"), /Homes/);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-task-send], [data-courier-task-receive]').length"), 0);
	assert.equal(await visibleErrors(b), "");
	assert.doesNotMatch(
		await switchRowText(b, "[data-courier-notify]"),
		/跨设备任务会停止|stops cross-device tasks/i,
		"旧模式下新来信提醒不应误显示 Homes 跨设备任务提示",
	);
	await b.click("[data-courier-topics]");
	await waitConfirm('[data-courier-topics-confirm="off"]');
	assert.doesNotMatch(
		await b.evaluate(`document.querySelector('[data-courier-topics-confirm="off"]')?.innerText ?? ''`),
		/重新授权各设备|allow each device/i,
		"旧模式下关闭按任务分信不应误显示 Homes 跨设备任务提示",
	);
	await cancelConfirm('[data-courier-topics-confirm="off"]');

	// 切换到 github 旧模式同样不调用 taskAccess 且无报错。
	await clearTrace(traceCourier);
	await setCourier({
		transport: "github",
		devices: undefined,
		peers: [PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: false },
	});
	await clickRefresh(traceCourier);
	assert.equal(
		(await readTrace(traceCourier)).filter((e) => e.method === "taskAccess").length,
		0,
		"GitHub 旧模式不应调用 taskAccess",
	);
	assert.match(await b.evaluate("document.querySelector('[data-courier-task-note]')?.innerText ?? ''"), /Homes/);
	assert.equal(await visibleErrors(b), "");

	// 2. Homes 未升级服务（supported: false）：刷新不报错，无遗留授权时不渲染设备开关；有遗留授权时只列出该设备供撤销。
	await setCourier({
		transport: "homes",
		peers: [PEER, LONG_PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: false },
	});
	await refreshTaskAccess(clickRefresh);
	await b.wait("document.querySelector('[data-courier-task-note]')?.checkVisibility()");
	assert.match(
		await b.evaluate("document.querySelector('[data-courier-task-note]')?.innerText ?? ''"),
		/不支持跨设备任务|doesn't support cross-device tasks/i,
	);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-task-send], [data-courier-task-receive]').length"), 0);
	assert.equal(await visibleErrors(b), "", "未升级 Homes 服务刷新不应报错");

	await setCourier({ _task: { supported: false, policies: { [PEER]: { send: false, receive: true, revision: "old-rev-1" } } } });
	await refreshTaskAccess(clickRefresh);
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("receive", PEER))})?.checkVisibility()`);
	assert.equal(
		await b.evaluate(`document.querySelectorAll(${JSON.stringify(taskSwitch("send", LONG_PEER))}).length`),
		0,
		"未升级服务下未授权设备不应显示",
	);
	assert.equal(await isDisabled(taskSwitch("send", PEER)), true);
	assert.equal(await isDisabled(taskSwitch("receive", PEER)), false);
	await b.click(taskSwitch("receive", PEER));
	await b.wait(`!document.querySelector(${JSON.stringify(taskSwitch("receive", PEER))})`);
	assert.equal(await visibleErrors(b), "");

	// 3. 支持任务且已启用但暂无其他设备：显示无设备说明。
	await setCourier({
		transport: "homes",
		peers: [],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: true },
	});
	await refreshTaskAccess(clickRefresh);
	await b.wait("document.querySelector('[data-courier-task-note]')?.checkVisibility()");
	assert.match(
		await b.evaluate("document.querySelector('[data-courier-task-note]')?.innerText ?? ''"),
		/暂无其他设备|No other devices/i,
	);

	// 4. 写入失败不误显示：开启失败保持 false；成功后关闭失败保持 true；读取失败保留已知状态且提示错误，恢复后清除。
	await setCourier({
		transport: "homes",
		peers: [PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: true, taskPolicyError: "模拟开启写入失败" },
	});
	await refreshTaskAccess(clickRefresh);
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("send", PEER))})?.checkVisibility()`);
	await unchecked(taskSwitch("send", PEER));
	await b.click(taskSwitch("send", PEER));
	await waitConfirm(taskConfirm("send"));
	await acceptConfirm(taskConfirm("send"));
	await waitError(b, /模拟开启写入失败/);
	await unchecked(taskSwitch("send", PEER));

	await setCourier({ _task: { taskPolicyError: null } });
	await b.click(taskSwitch("send", PEER));
	await waitConfirm(taskConfirm("send"));
	await acceptConfirm(taskConfirm("send"));
	await waitChecked(b, taskSwitch("send", PEER), true);
	assert.equal(await visibleErrors(b), "");

	await setCourier({ _task: { taskPolicyError: "模拟关闭写入失败" } });
	await b.click(taskSwitch("send", PEER));
	await waitError(b, /模拟关闭写入失败/);
	await checked(taskSwitch("send", PEER));

	await setCourier({ _task: { taskPolicyError: null, taskAccessError: "模拟权限读取失败" } });
	await clickRefresh(traceCourier);
	await waitError(b, /模拟权限读取失败/);
	await checked(taskSwitch("send", PEER));
	await setCourier({ _task: { taskAccessError: null } });
	await refreshTaskAccess(clickRefresh);
	await b.wait(
		`!Array.from(document.querySelectorAll('[data-error-line]')).some((el) => el.checkVisibility() && el.innerText.includes('模拟权限读取失败'))`,
	);

	// 目标状态已在别处变为关闭时，点击旧界面上的关闭不发多余 taskPolicy，仅同步为关闭。
	await clearTrace(traceCourier);
	await setCourier({ _task: { policies: { [PEER]: { send: false, receive: false, revision: "rev-already-off" } } } });
	await b.click(taskSwitch("send", PEER));
	await waitChecked(b, taskSwitch("send", PEER), false);
	assert.equal((await policyCalls()).length, 0, "值未变化时不应重复调用 taskPolicy");
	await noModal();
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("首次读取 taskAccess 失败不误显示开关，只读继承视图禁用开关，非所有者真人无法管理任务权限", async (t) => {
	await writeFile(modeChronicle, "fresh");
	await setCourier({
		transport: "homes",
		peers: [PEER],
		route: { topics: true, session: "", notify: true },
		_task: { reset: true, supported: true, taskAccessError: "首次读取任务权限失败" },
	});
	const { page, b, server, helper, courierEntry } = await openOwnerCourier(t, "验证首次读取失败、只读视图与非所有者页面访问隔离");
	const { pi, list, openThing, waitStatus, clickRefresh, fits, noModal, isDisabled, openFold } = helper;

	// 首次展开即读取失败：显示错误且不误渲染任务开关。
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	await openFold("advanced");
	await waitError(b, /首次读取任务权限失败/);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-task-send], [data-courier-task-receive]').length"), 0);

	// 恢复后进入子会话只读继承视图：开关可见但全部禁用。
	await setCourier({ _task: { taskAccessError: null } });
	await refreshTaskAccess(clickRefresh);
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("send", PEER))})?.checkVisibility()`);
	const childSession = await server.host.root(
		async (host) =>
			(
				await makeWorkspace(
					await host.get(Things, {}),
					SessionWorkspace,
					{ name: "只读任务检查会话", workspace: pi, input: {}, by: { kind: "person", person: page.as.person } },
					host,
				)
			).workspace,
		ctx,
	);
	await openThing(courierEntry, childSession);
	await b.wait(`document.querySelector('[data-things-thing-settings="above"]') !== null`);
	await waitStatus("courier", "ready");
	await openFold("advanced");
	await b.wait(`document.querySelector(${JSON.stringify(taskSwitch("send", PEER))})?.checkVisibility()`);
	assert.equal(await isDisabled(taskSwitch("send", PEER)), true, "只读视图派发开关应禁用");
	assert.equal(await isDisabled(taskSwitch("receive", PEER)), true, "只读视图接收开关应禁用");
	await waitChecked(b, `[data-courier-handoff-send="${PEER}"]`, false);
	for (const direction of ["send", "receive"])
		assert.equal(await isDisabled(`[data-courier-handoff-${direction}="${PEER}"]`), true);
	await noModal();
	await fits();

	// 另一位非所有者真人（即使有 admin 角色）打开信使设置页，服务端拒绝且不暴露任何任务开关。
	const otherPage = await openAsRole(t, "其他管理员", "admin", "验证非所有者管理员无法访问任务权限");
	await otherPage.browser.wait("document.querySelector('[data-homes-status=\"error\"]')?.checkVisibility()");
	await waitError(otherPage.browser, /所有者|forbidden/i);
	assert.equal(
		await otherPage.browser.evaluate("document.querySelectorAll('[data-homes-fold]').length"),
		0,
		"非所有者不应看到设置折叠区",
	);
	assert.equal(
		await otherPage.browser.evaluate("document.querySelectorAll('[data-courier-task-send], [data-courier-task-receive]').length"),
		0,
	);

	// 非所有者访客（viewer）打开信使设置页只看到仅所有者提示。
	const guestPage = await openAsRole(t, "普通访客", "viewer", "验证非所有者访客仅看到限制说明");
	await guestPage.browser.wait("document.body.innerText.includes('仅所有者') || /Only the owner/i.test(document.body.innerText)");
	assert.equal(await guestPage.browser.evaluate("document.querySelectorAll('[data-homes-fold]').length"), 0);

	assert.deepEqual(b.errors, []);
	assert.deepEqual(otherPage.browser.errors, []);
	assert.deepEqual(guestPage.browser.errors, []);
	assert.deepEqual(server.errors, []);
	assert.deepEqual(otherPage.server.errors, []);
	assert.deepEqual(guestPage.server.errors, []);
});

test("自动交接的双向授权与跨设备任务相互独立，旧服务和停用路由不能扩大授权", async (t) => {
	await writeFile(modeChronicle, "fresh");
	const initial = "r".repeat(65);
	const renewed = "s".repeat(65);
	await setCourier({
		peers: [PEER, LONG_PEER],
		route: { topics: true, session: "", notify: true },
		_handoff: { reset: true, policies: { [PEER]: { send: false, receive: false, revision: initial } } },
	});
	const { b, server, helper, courierEntry } = await openOwnerCourier(t, "自动交接的授权须与任务分开存储");
	const {
		list,
		waitStatus,
		clickRefresh,
		fits,
		noModal,
		unchecked,
		checked,
		isDisabled,
		openFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
	} = helper;
	const send = `[data-courier-handoff-send="${PEER}"]`;
	const receive = `[data-courier-handoff-receive="${PEER}"]`;
	const confirm = (direction) => `[data-courier-handoff-confirm="${direction}"]`;
	const calls = async () => (await readTrace(traceCourier)).filter((e) => e.method === "handoffPolicy").map((e) => e.args);
	await clearTrace(traceCourier);
	await list();
	await b.click(courierEntry.row);
	await waitStatus("courier", "ready");
	assert.equal(
		(await readTrace(traceCourier)).some((e) => e.method === "handoffAccess"),
		false,
	);
	await openFold("advanced");
	await waitChecked(b, send, false);
	await unchecked(receive);
	await b.click(`[data-courier-handoff-receive="${LONG_PEER}"]`);
	await assertConfirmCancelFirst(b, await waitConfirm(confirm("receive")));
	assert.match(await b.text(confirm("receive")), /消耗额度|use quota/i);
	assert.match(await b.text(confirm("receive")), /明确授权|explicit authorization/i);
	await fits();
	await noModal();
	await cancelConfirm(confirm("receive"));
	assert.deepEqual(await calls(), []);
	// 用户仍在阅读风险说明时登记版本变化，刷新后必须重新选择设备。
	await b.click(send);
	await waitConfirm(confirm("send"));
	await setCourier({ _handoff: { policies: { [PEER]: { send: false, receive: false, revision: renewed } } } });
	await clickRefresh(traceCourier);
	await waitError(b, /原确认已取消|confirmation was cancelled/i);
	assert.equal(await b.evaluate(`document.querySelector('${confirm("send")}') === null`), true);
	assert.deepEqual(await calls(), []);
	await b.click(send);
	await waitConfirm(confirm("send"));
	assert.match(await b.text(confirm("send")), /交接原文|handoff text/i);
	await acceptConfirm(confirm("send"));
	await waitChecked(b, send, true);
	await unchecked(receive);
	assert.match(await switchRowText(b, send), /等待 Homes|Waiting for Homes/i);
	assert.deepEqual(await policyCalls(), []);
	assert.deepEqual(await calls(), [{ peer: PEER, send: true, receive: false, revision: renewed }]);
	await setCourier({ _handoff: { remote: { [PEER]: { send: true, receive: true } } } });
	await b.click(receive);
	await waitConfirm(confirm("receive"));
	await acceptConfirm(confirm("receive"));
	await waitChecked(b, receive, true);
	for (const row of [send, receive]) assert.match(await switchRowText(b, row), /双方已同意|Allowed on both devices/i);
	await unchecked(taskSwitch("send", PEER));
	await unchecked(taskSwitch("receive", PEER));
	await b.click(taskSwitch("send", PEER));
	await waitConfirm(taskConfirm("send"));
	await acceptConfirm(taskConfirm("send"));
	await waitChecked(b, taskSwitch("send", PEER), true);
	await checked(receive);
	await checked(send);
	// 旧页面上关闭一个方向时，不能顺便把另一方向的同意授予同名新设备。
	await setCourier({ _handoff: { policies: { [PEER]: { send: true, receive: true, revision: renewed } } } });
	await b.click(send);
	await waitError(b, /已在别处更改|changed elsewhere/i);
	assert.equal((await calls()).length, 2);
	await b.click(send);
	await waitChecked(b, send, false);
	assert.deepEqual((await calls()).at(-1), { peer: PEER, send: false, receive: true, revision: renewed });
	await checked(taskSwitch("send", PEER));
	await b.click(send);
	await waitConfirm(confirm("send"));
	await setCourier({ _handoff: { policies: { [PEER]: { send: false, receive: true, revision: "new" } } } });
	await acceptConfirm(confirm("send"));
	await waitError(b, /已在别处更改|changed elsewhere/i);
	assert.equal((await calls()).length, 3);
	await setCourier({ _handoff: { supported: false } });
	await clickRefresh(traceCourier);
	await b.wait("document.querySelector('[data-courier-handoff-note]')?.checkVisibility()");
	assert.equal(await isDisabled(send), true);
	assert.equal(await isDisabled(receive), false);
	await b.click(receive);
	await b.wait(`!document.querySelector('${receive}')`);
	assert.deepEqual((await calls()).at(-1), { peer: PEER, send: false, receive: false, revision: "new" });
	await setCourier({ _handoff: { supported: true, policies: { [PEER]: { send: true, receive: false } } } });
	await clickRefresh(traceCourier);
	await waitChecked(b, send, true);
	assert.match(await switchRowText(b, "[data-courier-notify]"), /自动交接|automatic handoffs/i);
	await b.click("[data-courier-notify]");
	await waitChecked(b, send, false);
	assert.equal(await isDisabled(send), true);
	assert.equal(await isDisabled(receive), true);
	await fits();
	await noModal();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});
