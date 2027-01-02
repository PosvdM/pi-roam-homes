// 基于原生 Pi Roam openPage 的编年史正式页面隔离测试 harness。
// 提供隔离临时目录、回环外联陷阱、真实配置热重载、脚本模型会话、左侧栏位置与安全渲染断言。
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, LocaleChoice, until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	targetPath,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { directory, init } from "../packages/core/config.ts";
import { configureHub } from "../packages/core/hub.ts";

export { Archive, Browse, ctx, DESKTOP, owner, person, PHONE, targetPath, TEST_MODEL_PROVIDER, thingsStore };

/** 页面测试跳过的无关内置插件：保留 coding、commands、chrome、things、sessions 与 sign-in。 */
export const PAGE_LEAVE_OUT = [
	"agent-to-agent",
	"backup",
	"canvas",
	"debug",
	"docs",
	"html-widgets",
	"mcp",
	"model-tools",
	"onboarding",
	"ports",
	"public-address",
	"radius",
	"ssh",
	"subagents",
	"terminals",
	"vcs",
];

const MODAL_SELECTOR = [
	"[data-sheet-frame]",
	"[data-things-confirm]",
	"[data-things-confirm-popover]",
	'[role="dialog"]',
	'[role="alertdialog"]',
	'[aria-modal="true"]',
].join(", ");

/** 创建独立临时目录；支持通过环境变量 BROWSE_TEST_TMP_ROOT 指定工作树内隔离目录。 */
export async function createTempWorkspace(prefix = "browse-page-") {
	const base = process.env.BROWSE_TEST_TMP_ROOT || tmpdir();
	await mkdir(base, { recursive: true });
	const dir = await mkdtemp(join(base, prefix));
	return {
		dir,
		async cleanup() {
			await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		},
	};
}

/** 启动本地回环 HTTP 陷阱服务，用于断言页面绝不加载外部图片、iframe 或脚本资源。 */
export async function startLoopbackTrap() {
	const hits = [];
	const server = createServer((req, res) => {
		hits.push({ method: req.method, url: req.url });
		res.statusCode = 204;
		res.end();
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	const origin = `http://127.0.0.1:${address.port}`;
	return {
		origin,
		requests: () => [...hits],
		reset: () => {
			hits.length = 0;
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

/** 轮询等待异步条件满足。 */
export async function waitUntil(check, label, timeoutMs = 25_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await sleep(40);
	}
	throw new Error(`等待超时：${label}`);
}

/** 在隔离实例中用脚本模型创建真实私人会话并完成一轮问答。 */
export async function createRecentSession(server, { name = "最近会话样本", prompt = "测试问题", reply = "脚本模型回复" } = {}) {
	const by = await owner(server, ctx);
	const { pi } = await thingsStore(server.host, ctx);
	const provider = await testModelProvider(server, { workspace: pi, by, script: [reply] }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const { workspace: session } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				SessionWorkspace,
				{ name, workspace: pi, input: { model }, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	const client = await server.client(by, ctx);
	try {
		await client.root(async (root) => {
			const conv = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
			await withTicks(conv, "send").submit({ parts: [prompt], whenBusy: "steer", requestId: uuidv7() }, root);
		}, ctx);
		await waitUntil(async () => {
			const items = await client.root(async (root) => {
				const conv = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
				return (await withTicks(conv, "read").entries({ limit: 20 }, root)).items;
			}, ctx);
			return items.some((entry) => entry.kind === "pi.assistant");
		}, `等待脚本模型完成会话 ${name} 回复`);
	} finally {
		await client.close(ctx);
	}
	return session;
}

/** 以指定身份调用正式插件的对象方法。 */
export async function callThing(server, by, kind, tick, method, args = {}) {
	const { pi } = await thingsStore(server.host, ctx);
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: kind.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const client = await server.client(by, ctx);
	try {
		return await client.root(async (root) => {
			const held = await root.get(kind.contract, { workspace: pi, thing });
			const api = withTicks(held, tick);
			assert.ok(api, `缺少权限 ${kind.name}.${tick}`);
			return api[method](args, root);
		}, ctx);
	} finally {
		await client.close(ctx);
	}
}

/** 写入隔离测试目录的 Homes 配置并触发正式插件热重载，等待同步拉取完成。 */
export async function enableHomesChronicle(server, pluginCopyDir, homes, device = "desk-alpha", waitSessions = 1) {
	const dir = directory("chronicle", server.dataDir, server.home);
	assert.ok(!relative(server.home, dir).startsWith(".."), "配置只能写入测试隔离目录");
	configureHub(dir, { url: homes.url, device, token: homes.tokens[device] });
	await appendFile(join(pluginCopyDir, "server.ts"), `\nexport const reloadedAt_${Date.now()} = true;\n`);
	await server.apply(ctx);
	const me = await owner(server, ctx);
	await waitUntil(async () => {
		const page = await callThing(server, me, Browse, "view", "sessions", { limit: 50 });
		return page.ready && page.sessions.length >= Math.min(waitSessions, 50) && (waitSessions <= 50 || page.more);
	}, "等待正式编年史插件完成 Homes 同步拉取");
}

/** 写入隔离测试目录的旧模式本地文件夹配置并触发正式插件热重载。 */
export async function enableLegacyChronicle(server, pluginCopyDir, transferDir, device = "legacy-desk") {
	const dir = directory("chronicle", server.dataDir, server.home);
	assert.ok(!relative(server.home, dir).startsWith(".."), "配置只能写入测试隔离目录");
	await mkdir(transferDir, { recursive: true });
	init("chronicle", dir, device, { folder: transferDir });
	await appendFile(join(pluginCopyDir, "server.ts"), `\nexport const reloadedLegacy_${Date.now()} = true;\n`);
	await server.apply(ctx);
	const me = await owner(server, ctx);
	await waitUntil(async () => {
		const page = await callThing(server, me, Browse, "view", "sessions", {});
		return page.ready;
	}, "等待旧模式编年史就绪");
}

/** 启动隔离页面并返回封装后的操作辅助器。 */
export async function openBrowsePage(
	t,
	{ plugins, as = owner, viewport = DESKTOP, colorScheme, ownServer, leaveOut = PAGE_LEAVE_OUT } = {},
) {
	const page = await openPage(
		{
			plugins,
			leaveOut,
			as,
			viewport,
			...(colorScheme === undefined ? {} : { colorScheme }),
			...(ownServer === undefined ? {} : { ownServer }),
		},
		ctx,
	);
	t.after(() => page.close(ctx));
	return attachBrowseHelper(page, { viewport });
}

/** 为已打开的 Pi Roam 页面附加左侧栏、双语、筛选、手机抽屉与安全渲染断言能力。 */
export async function attachBrowseHelper(page, { viewport = DESKTOP } = {}) {
	const { browser: b, server } = page;
	const { pi } = await thingsStore(server.host, ctx);

	const thingId = (kindName) =>
		server.host.root(async (root) => until((await root.get(OneThing, { kind: kindName })).thing, (id) => id !== "", root), ctx);

	const openCoding = async () => {
		await page.open(`/w/${pi}`);
		await b.wait(`document.querySelector('[data-coding-app]')?.checkVisibility()`);
	};

	const openRail = async () => {
		const isPhone = await b.evaluate(`document.querySelector('[data-coding-app]')?.getAttribute('data-coding-app') === 'phone'`);
		if (isPhone) {
			const drawerOpen = await b.evaluate(`Boolean(document.querySelector('[data-coding-drawer]')?.checkVisibility())`);
			if (!drawerOpen) {
				await b.click("[data-coding-rail-open]");
				await b.wait(`document.querySelector('[data-coding-drawer]')?.checkVisibility()`);
				await b.settled("[data-coding-drawer]");
			}
		} else {
			await b.wait(`document.querySelector('[data-coding-rail]')?.checkVisibility()`);
		}
	};

	/** 读取左侧栏可见入口的垂直位置与可见文本，不依赖图标样式。 */
	const readRailOrder = async () => {
		await openRail();
		return b.evaluate(`(() => {
			const rail = document.querySelector('[data-coding-rail]');
			if (!rail) return [];
			const items = [];
			const push = (el, type, id) => {
				if (!el || !el.checkVisibility()) return;
				const rect = el.getBoundingClientRect();
				items.push({ type, id, top: rect.top, text: (el.innerText ?? '').trim() });
			};
			push(rail.querySelector('[data-coding-new]'), 'new', 'new');
			push(rail.querySelector('[data-command-menu-button]'), 'search', 'search');
			const level = rail.querySelector(${JSON.stringify(`[data-coding-level="${pi}"]`)});
			if (level) {
				const list = level.querySelector('ul');
				if (list) {
					for (const li of list.children) {
						const thingEl = li.querySelector(':scope [data-coding-thing]');
						if (thingEl) {
							push(thingEl, 'thing', thingEl.getAttribute('data-coding-thing'));
							continue;
						}
						const rowEl = li.querySelector(':scope [data-coding-row]');
						if (rowEl) push(rowEl, 'session', rowEl.getAttribute('data-coding-row'));
					}
				}
			}
			return items;
		})()`);
	};

	/**
	 * 断言左侧栏入口相对顺序：新建 -> 搜索 -> (模拟定时任务) -> 编年史 -> 最近会话。
	 * 使用可见文本和垂直坐标校验，不依赖图标或系统语言。
	 */
	const assertRailPlacement = async ({ browseId, scheduledId, sessions = [] }) => {
		await openRail();
		await b.wait(`document.querySelector(${JSON.stringify(`[data-coding-thing="${browseId}"]`)})?.checkVisibility()`);
		if (scheduledId) {
			await b.wait(`document.querySelector(${JSON.stringify(`[data-coding-thing="${scheduledId}"]`)})?.checkVisibility()`);
		}
		for (const { id } of sessions) {
			await b.wait(`document.querySelector(${JSON.stringify(`[data-coding-row="${id}"]`)})?.checkVisibility()`);
		}
		const items = await readRailOrder();
		const at = (type, id) => items.findIndex((item) => item.type === type && item.id === id);
		const newIdx = at("new", "new");
		const searchIdx = at("search", "search");
		const browseIdx = at("thing", browseId);
		assert.ok(newIdx >= 0, "左侧栏应存在新建入口");
		assert.ok(searchIdx > newIdx && items[searchIdx].top > items[newIdx].top, "搜索入口应位于新建入口之下");
		assert.match(items[browseIdx]?.text ?? "", /编年史|Chronicle/i, "编年史入口应显示可见名称");
		if (scheduledId) {
			const scheduledIdx = at("thing", scheduledId);
			assert.ok(scheduledIdx > searchIdx && items[scheduledIdx].top > items[searchIdx].top, "模拟定时任务入口应位于搜索之下");
			assert.match(items[scheduledIdx].text, /定时任务|Scheduled/i, "模拟定时任务入口应显示可见名称");
			assert.ok(browseIdx > scheduledIdx && items[browseIdx].top > items[scheduledIdx].top, "编年史入口应位于定时任务之下");
		} else {
			assert.ok(browseIdx > searchIdx && items[browseIdx].top > items[searchIdx].top, "无定时任务时编年史应位于搜索之下");
		}
		for (const { id, name } of sessions) {
			const sessionIdx = at("session", id);
			assert.ok(sessionIdx > browseIdx && items[sessionIdx].top > items[browseIdx].top, `编年史应位于最近会话 ${name} 之上`);
			assert.ok(items[sessionIdx].text.includes(name), `最近会话行应显示名称 ${name}`);
		}
		return items;
	};

	/** 点击左侧栏编年史入口并验证直接进入 main 区域，不跳转设置页。 */
	const clickBrowseEntry = async (browseId) => {
		await openRail();
		await b.click(`[data-coding-thing="${browseId}"]`);
		await b.wait(`document.querySelector('[data-coding-hosted-view]')?.checkVisibility()`);
		const pathname = await b.evaluate("location.pathname");
		assert.ok(!pathname.endsWith("/settings"), `点击编年史入口不应跳转设置页，当前路径：${pathname}`);
		const isPhone = await b.evaluate(`document.querySelector('[data-coding-app]')?.getAttribute('data-coding-app') === 'phone'`);
		if (isPhone) await b.wait(`!document.querySelector('[data-coding-drawer]')?.checkVisibility()`);
	};

	/** 替换输入框内容。 */
	const replaceInput = async (selector, value) => {
		await b.click(selector);
		await b.evaluate(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (el && 'select' in el) el.select();
		})()`);
		if (value === "") {
			await b.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
			await b.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
		} else {
			await b.call("Input.insertText", { text: value });
		}
	};

	/** 通过设备直选按钮筛选设备（空串表示全部设备）。 */
	const pickDevice = async (device) => {
		const chip = `[data-chronicle-browse-device] [data-chronicle-device=${JSON.stringify(device)}]`;
		await b.wait(`document.querySelector(${JSON.stringify(chip)})?.checkVisibility()`);
		await b.click(chip);
	};

	/** 切换列表顶部的“显示收录状态”开关。 */
	const setShowStatus = async (wanted) => {
		const selector = "[data-chronicle-status-toggle]";
		await b.wait(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
		const current = await b.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.checked)`);
		if (current !== wanted) {
			await b.click(selector);
			await b.wait(`Boolean(document.querySelector(${JSON.stringify(selector)})?.checked) === ${Boolean(wanted)}`);
		}
	};

	let initialLocale;
	const setLocale = async (pick) => {
		const client = await server.client(page.as, ctx);
		let target = pick;
		let wantedLang = pick;
		try {
			await client.root(async (host) => {
				const choice = await host.get(LocaleChoice, {});
				if (initialLocale === undefined) {
					initialLocale = {
						pick: await until(choice.pick, () => true, host),
						lang: await b.evaluate("document.documentElement.lang"),
					};
				}
				if (pick === null) {
					target = initialLocale.pick;
					wantedLang = initialLocale.lang;
				}
				await choice.choose(target, host);
			}, ctx);
		} finally {
			await client.close(ctx);
		}
		if (wantedLang) await b.wait(`document.documentElement.lang === ${JSON.stringify(wantedLang)}`);
	};

	const fitsViewport = async () => {
		const ok = await b.evaluate("document.documentElement.scrollWidth <= innerWidth");
		assert.ok(ok, "页面内容不应产生横向溢出");
	};

	const noUnexpectedModal = async () => {
		const found = await b.evaluate(
			`Array.from(document.querySelectorAll(${JSON.stringify(MODAL_SELECTOR)}))
				.filter((el) => !el.matches('[data-coding-drawer-kept]:not([data-coding-drawer])'))
				.filter((el) => el.checkVisibility())
				.map((el) => ({ tag: el.tagName, role: el.getAttribute('role') }))`,
		);
		assert.deepEqual(found, [], "编年史浏览页面不应弹出弹窗、抽屉或确认弹层");
	};

	/** 断言消息正文中的外部图片、iframe 和脚本既未被实例化，也未触发任何网络请求或脚本执行。 */
	const assertSafeRendering = async (trap) => {
		const xss = await b.evaluate("window.__browseXssTriggered ?? null");
		assert.equal(xss, null, `页面不应执行消息中的 HTML 脚本，检测到：${xss}`);
		const externalNodes = await b.evaluate(`(() => {
			const origin = ${JSON.stringify(trap.origin)};
			const imgs = Array.from(document.querySelectorAll('img')).filter((el) => (el.getAttribute('src') ?? '').includes(origin)).length;
			const frames = Array.from(document.querySelectorAll('iframe')).filter((el) => (el.getAttribute('src') ?? '').includes(origin)).length;
			const scripts = Array.from(document.querySelectorAll('script')).filter((el) => (el.textContent ?? '').includes('__browseXssTriggered')).length;
			return { imgs, frames, scripts };
		})()`);
		assert.deepEqual(externalNodes, { imgs: 0, frames: 0, scripts: 0 }, "外部图片、iframe 和 script 标签不应被实例化");
		assert.deepEqual(trap.requests(), [], "消息中的外链资源不应触发任何网络请求");
	};

	const assertNoCleanErrors = () => {
		assert.deepEqual(b.errors, [], `页面不应记录控制台错误或警告：${b.errors.join("; ")}`);
		assert.deepEqual(server.errors, [], `服务端不应记录错误：${JSON.stringify(server.errors)}`);
	};

	return {
		page,
		browser: b,
		server,
		pi,
		viewport,
		thingId,
		openCoding,
		openRail,
		assertRailPlacement,
		clickBrowseEntry,
		replaceInput,
		pickDevice,
		setShowStatus,
		setLocale,
		fitsViewport,
		noUnexpectedModal,
		assertSafeRendering,
		assertNoCleanErrors,
	};
}
