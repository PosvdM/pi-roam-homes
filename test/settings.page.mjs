// 在真实页面中检查编年史和信使共存时的设置界面。入口列表和插件重载都依赖完整的 Pi Roam，因此使用整页测试。
import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, LocaleChoice, until } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { openPage, owner, PHONE, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { directory, init } from "../packages/core/config.ts";
import { Inbox } from "../packages/courier/contract.ts";

const services = [
	{ name: "chronicle", kind: Archive, ready: ["[data-chronicle-session]", "[data-chronicle-archive]", "[data-chronicle-query]"] },
	{ name: "courier", kind: Inbox, ready: ["[data-courier-peers]", "[data-courier-session]", "[data-courier-notify]"] },
];

const MOCK_CHRONICLE_SERVER = `import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		status: "ready",
		pending: 3,
		filtered: 1,
		lastSync: started - 5 * 60_000,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
		],
		grants: [{ session: "22222222-2222-4222-8222-222222222222", archive: "new", read: false }],
		defaults: { archive: false, read: false },
		progress: { total: 1, done: 0, failed: 1, running: false },
	};
	thingServer(host, Archive, {
		implement: () => ({
			status: async () => state,
			grant: async (args) => {
				state = { ...state, grants: [...state.grants.filter((g) => g.session !== args.session), args] };
				return state;
			},
			defaults: async (args) => {
				state = { ...state, defaults: args };
				return state;
			},
			inherit: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return state;
			},
			rescan: async () => {
				state = { ...state, progress: { total: 1, done: 1, failed: 0, running: false } };
				return state;
			},
			forget: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return state;
			},
			sync: async () => {
				const now = Date.now();
				state = {
					...state,
					status: "ready",
					pending: 0,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
					],
				};
				return state;
			},
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;

const MOCK_COURIER_SERVER = `import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		peers: ["laptop-work-long-device-name-01"],
		status: "ready",
		pending: 2,
		lastSync: started - 5 * 60_000,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
		],
		route: { topics: true, session: "", notify: false },
		topics: [
			{
				id: "desk-main/11111111-1111-4111-8111-111111111111",
				title: "发布检查",
				session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
		],
	};
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => state,
			sync: async () => {
				const now = Date.now();
				state = {
					...state,
					status: "ready",
					pending: 0,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
					],
				};
				return state;
			},
			route: async (args) => {
				state = { ...state, route: args };
				return state;
			},
			link: async ({ topic, session }) => {
				state = {
					...state,
					topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
				};
				return state;
			},
			list: async () => ({ letters: [] }),
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
	});
});
`;

const MOCK_LIVE_CHRONICLE_SERVER = `import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	let statusCalls = 0;
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		status: "ready",
		pending: 2,
		filtered: 0,
		lastSync: started,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-live", online: false, lastSeen: started - 60_000 },
		],
		grants: [],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	};
	thingServer(host, Archive, {
		implement: () => ({
			status: async () => {
				statusCalls += 1;
				const now = Date.now();
				const synced = statusCalls >= 2;
				state = {
					...state,
					filtered: statusCalls,
					pending: synced ? 0 : state.pending,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-live", online: synced, lastSeen: synced ? now : started - 60_000 },
					],
				};
				const snapshot = structuredClone(state);
				// 轻微延迟返回，便于在写操作并发时覆盖防乱序逻辑。
				await sleep(40);
				return snapshot;
			},
			grant: async (args) => {
				state = { ...state, grants: [...state.grants.filter((g) => g.session !== args.session), args] };
				return structuredClone(state);
			},
			defaults: async (args) => {
				state = { ...state, defaults: args };
				return structuredClone(state);
			},
			inherit: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			rescan: async () => structuredClone(state),
			forget: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			sync: async () => {
				throw new Error("定期刷新不应调用 sync()");
			},
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;

const MOCK_LIVE_COURIER_SERVER = `import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Letter, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	let statusCalls = 0;
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		peers: ["laptop-live"],
		status: "ready",
		pending: 2,
		lastSync: started,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-live", online: false, lastSeen: started - 60_000 },
		],
		route: { topics: true, session: "", notify: false },
		topics: [
			{
				id: "desk-main/11111111-1111-4111-8111-111111111111",
				title: "发布检查",
				session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
		],
	};
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => {
				statusCalls += 1;
				const now = Date.now();
				const synced = statusCalls >= 2;
				state = {
					...state,
					pending: synced ? 0 : state.pending,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-live", online: synced, lastSeen: synced ? now : started - 60_000 },
					],
				};
				const snapshot = structuredClone(state);
				await sleep(40);
				return snapshot;
			},
			sync: async () => {
				throw new Error("定期刷新不应调用 sync()");
			},
			route: async (args) => {
				state = { ...state, route: args };
				return structuredClone(state);
			},
			link: async ({ topic, session }) => {
				state = {
					...state,
					topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
				};
				return structuredClone(state);
			},
			list: async () => {
				const letters: Letter[] =
					statusCalls >= 2
						? [
								{
									id: "laptop-live/live-1",
									topic: "desk-main/11111111-1111-4111-8111-111111111111",
									title: "发布检查",
									from: "laptop-live",
									to: "desk-main",
									at: Date.now(),
									kind: "message",
									text: "新到达的测试信件",
									steps: [],
									state: "received",
								},
							]
						: [];
				return { letters };
			},
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
	});
});
`;

async function shortenPoll(file) {
	const before = await readFile(file, "utf8");
	const after = before
		.replace("const HOMES_POLL_MS = 30_000;", "const HOMES_POLL_MS = 200;")
		.replace("const MINUTE_MS = 60_000;", "const MINUTE_MS = 350;");
	assert.notEqual(after, before, `未能缩短轮询间隔: ${file}`);
	assert.match(after, /const HOMES_POLL_MS = 200;/);
	assert.match(after, /const MINUTE_MS = 350;/);
	await writeFile(file, after);
}

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-settings-"));
	await mkdir(join(root, "transfer"));
	// 使用副本，避免测试期间的构建替换正在加载的文件。
	for (const { name } of services) {
		const built = resolve(import.meta.dirname, "../dist", name);
		await cp(built, join(root, name), { recursive: true });
		await cp(built, join(root, `homes-${name}`), { recursive: true });
		await cp(built, join(root, `homes-live-${name}`), { recursive: true });
		await shortenPoll(join(root, `homes-live-${name}`, "settings.tsx"));
	}
	await writeFile(join(root, "homes-chronicle", "server.ts"), MOCK_CHRONICLE_SERVER);
	await writeFile(join(root, "homes-courier", "server.ts"), MOCK_COURIER_SERVER);
	await writeFile(join(root, "homes-live-chronicle", "server.ts"), MOCK_LIVE_CHRONICLE_SERVER);
	await writeFile(join(root, "homes-live-courier", "server.ts"), MOCK_LIVE_COURIER_SERVER);
});
after(async () => {
	if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function settingsHelper(page) {
	const { browser: b, server } = page;
	const { pi } = await thingsStore(server.host, ctx);
	const entries = [];
	for (const service of services) {
		const thing = await server.host.root(
			async (host) => until((await host.get(OneThing, { kind: service.kind.name })).thing, (id) => id !== "", host),
			ctx,
		);
		entries.push({ ...service, row: `[data-things-row="${thing}"]` });
	}
	const list = async () => {
		await page.open(`/w/${pi}/settings`);
		for (const { row } of entries) await b.wait(`document.querySelector('${row}')?.checkVisibility()`);
	};
	const fits = async () => assert.ok(await b.evaluate("document.documentElement.scrollWidth <= innerWidth"), "页面不应横向溢出");
	const unchecked = async (selector) =>
		assert.equal(await b.evaluate(`document.querySelector('${selector}')?.getAttribute('aria-checked')`), "false", selector);
	const enable = async (selector, sheet) => {
		await unchecked(selector);
		await b.click(selector);
		await b.settled(sheet);
		await fits();
		await b.click(`${sheet} [data-things-confirm-go]`);
		await b.wait(
			`document.querySelector('${selector}')?.getAttribute('aria-checked') === 'true' && !document.querySelector('${sheet}')`,
		);
		await fits();
	};
	const shoot = async (name) => {
		if (process.env.SETTINGS_SHOTS) await b.screenshot(join(process.env.SETTINGS_SHOTS, `${name}.png`));
	};
	const typeSession = async (selector, value) => {
		await b.type(selector, value);
		// 输入会话后异步查询目标名称，中英文校验结果可能折行并推移下方按钮，等该输入行更新完说明再继续操作。
		const at = JSON.stringify(selector);
		const wanted = JSON.stringify(value);
		await b.wait(
			`(() => { const input = document.querySelector(${at}); if (!input || input.value !== ${wanted}) return false; const text = input.labels?.[0]?.innerText ?? ""; return !text.includes("/w/…/UUID") && /在本机找不到此会话|was not found on this Pi|会话：|Session:|此链接指向工作区|points to a workspace|link is to a workspace|已绑定到主题|Already bound to topic/i.test(text); })()`,
		);
	};
	let defaultLang;
	const setLocale = async (pick) => {
		defaultLang ??= await b.evaluate("document.documentElement.lang");
		const client = await server.client(page.as, ctx);
		try {
			await client.root(async (host) => {
				const choice = await host.get(LocaleChoice, {});
				await choice.choose(pick, host);
			}, ctx);
		} finally {
			await client.close(ctx);
		}
		const wanted = pick ?? defaultLang;
		if (wanted) await b.wait(`document.documentElement.lang === ${JSON.stringify(wanted)}`);
	};
	return { entries, list, fits, unchecked, enable, shoot, typeSession, setLocale };
}

test("手机设置页同时列出编年史和信使，初始化前后显示对应状态", async (t) => {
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
	const { entries, list, fits, unchecked, enable, shoot } = await settingsHelper(page);

	await list();
	await fits();
	await shoot("list");
	for (const { name, row, ready } of entries) {
		await list();
		await b.click(row);
		await b.settled(`[data-${name}-status="disabled"]`);
		assert.equal(await b.evaluate(`document.querySelectorAll('${ready.at(-1)}').length`), 0);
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

	for (const { name, row, ready } of entries) {
		await list();
		await b.click(row);
		await b.settled(`[data-${name}-status="ready"]`);
		assert.match(await b.evaluate("document.body.innerText"), /demo-phone/);
		// 旧模式未声明 transport/devices 时保持原有状态显示。
		assert.equal(await b.evaluate(`document.querySelectorAll('[data-${name}-transport]').length`), 0);
		assert.equal(await b.evaluate(`document.querySelectorAll('[data-${name}-devices]').length`), 0);
		await shoot(`${name}-ready`);
		for (const selector of ready) await b.wait(`document.querySelector('${selector}')?.checkVisibility()`);
		await fits();
		if (name === "chronicle") {
			await enable("[data-chronicle-global-archive]", "[data-chronicle-global-confirm]");
			await unchecked("[data-chronicle-global-read]");
			await b.wait("document.querySelector('[data-chronicle-progress=idle]')?.checkVisibility()");
			await enable("[data-chronicle-global-read]", "[data-chronicle-global-confirm]");
		} else {
			await enable("[data-courier-topics]", "[data-courier-topics-confirm]");
			await unchecked("[data-courier-notify]");
			await enable("[data-courier-notify]", "[data-courier-notify-confirm]");
		}
		await shoot(`${name}-enabled`);
	}
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("手机设置页模拟 Homes 状态时显示接入方式、设备在线状态、离线队列与同步延迟", async (t) => {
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
	const { entries, list, fits, unchecked, enable, shoot, typeSession, setLocale } = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史 Homes 模式：接入方式、设备在线/离线状态、离线队列与同步延迟、被拒手动授权会话的扫描进度与仅新消息无标题文案（中英）、全局未开前排除会话、明文与 Git 历史风险确认。
	await list();
	await b.click(chronicleEntry.row);
	await b.settled('[data-chronicle-status="ready"]');
	await b.wait(`document.querySelector('[data-chronicle-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-queue="3"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="delayed"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-device-item="desk-main"][data-online="true"]')?.checkVisibility()`);
	await b.wait(
		`document.querySelector('[data-chronicle-device-item="laptop-work-long-device-name-01"][data-online="false"]')?.checkVisibility()`,
	);
	const chronicleText = await b.evaluate("document.body.innerText");
	assert.match(chronicleText, /Homes/);
	assert.match(chronicleText, /desk-main/);
	assert.match(chronicleText, /laptop-work-long-device-name-01/);
	assert.doesNotMatch(chronicleText, /homes\.json|homes\.sqlite|Bearer /i);
	await fits();
	await shoot("chronicle-homes");

	// 全局归档关闭时，若存在提交被拒的手动授权会话，仍显示扫描进度与重试按钮，且中英文案不再误称“不含手动授权”。
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText?.includes('扫描进度')`);
	const progressZhFailed = await b.evaluate("document.querySelector('[data-chronicle-progress=\"failed\"]')?.innerText ?? ''");
	assert.match(progressZhFailed, /含提交被拒的会话/);
	assert.doesNotMatch(progressZhFailed, /不含手动授权|全局扫描进度/);
	await setLocale("en");
	await b.wait(`document.querySelector('[data-chronicle-progress="failed"]')?.innerText?.includes('Scan progress')`);
	const progressEnFailed = await b.evaluate("document.querySelector('[data-chronicle-progress=\"failed\"]')?.innerText ?? ''");
	assert.match(progressEnFailed, /including refused submissions/);
	assert.doesNotMatch(progressEnFailed, /excluding manual grants|global defaults only|Global scan progress/i);
	await b.click("[data-chronicle-rescan]");
	await b.wait(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText?.includes('Scan finished.')`);
	const progressEnDone = await b.evaluate("document.querySelector('[data-chronicle-progress=\"idle\"]')?.innerText ?? ''");
	assert.doesNotMatch(progressEnDone, /excluding manual grants|global defaults only/i);
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-progress="idle"]')?.innerText?.includes('本轮扫描已完成')`);
	const progressZhDone = await b.evaluate("document.querySelector('[data-chronicle-progress=\"idle\"]')?.innerText ?? ''");
	assert.doesNotMatch(progressZhDone, /不含手动授权|全局扫描进度/);
	await fits();

	// 仅新消息模式在中英文设置页均说明不附带会话标题。
	const newGrantSession = "22222222-2222-4222-8222-222222222222";
	await b.click(`[data-chronicle-grant="${newGrantSession}"]`);
	await b.settled('[data-chronicle-archive="new"]');
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('不附带会话标题')`);
	await fits();
	await setLocale("en");
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('without session titles')`);
	await fits();
	await setLocale("zh-Hans");
	await b.wait(`document.querySelector('[data-chronicle-archive="new"]')?.innerText?.includes('不附带会话标题')`);
	await b.escape();
	await b.wait(`!document.querySelector('[data-chronicle-inherit]')`);
	await setLocale(null);

	// 点击立即同步，队列清空且延迟回到正常。
	await b.click("[data-chronicle-sync]");
	await b.wait(`document.querySelector('[data-chronicle-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="fresh"]')?.checkVisibility()`);
	await fits();

	// 全局归档未开时先排除敏感会话（无需弹窗确认）。
	const excludedSession = "11111111-1111-4111-8111-111111111111";
	await typeSession("[data-chronicle-session]", excludedSession);
	await b.click("[data-chronicle-add-save]");
	await b.wait(`document.querySelector('[data-chronicle-grant="${excludedSession}"]')?.checkVisibility()`);
	await fits();

	// 开启全局归档时明确提示明文与 Git 历史风险，且与默认检索独立。
	await unchecked("[data-chronicle-global-archive]");
	await b.click("[data-chronicle-global-archive]");
	await b.settled("[data-chronicle-global-confirm]");
	const archiveConfirmText = await b.evaluate("document.querySelector('[data-chronicle-global-confirm]')?.innerText ?? ''");
	assert.match(archiveConfirmText, /可读明文|readable plaintext/i);
	assert.match(archiveConfirmText, /Git/);
	await fits();
	await b.click("[data-chronicle-global-confirm] [data-things-confirm-go]");
	await b.wait(
		`document.querySelector('[data-chronicle-global-archive]')?.getAttribute('aria-checked') === 'true' && !document.querySelector('[data-chronicle-global-confirm]')`,
	);
	await unchecked("[data-chronicle-global-read]");
	await fits();

	// 2. 信使 Homes 模式：接入方式、设备在线/离线状态、离线队列与同步延迟、提醒确认（旧信不唤醒）及主题换绑确认。
	await list();
	await b.click(courierEntry.row);
	await b.settled('[data-courier-status="ready"]');
	await b.wait(`document.querySelector('[data-courier-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-queue="2"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="delayed"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-device-item="desk-main"][data-online="true"]')?.checkVisibility()`);
	await b.wait(
		`document.querySelector('[data-courier-device-item="laptop-work-long-device-name-01"][data-online="false"]')?.checkVisibility()`,
	);
	const courierText = await b.evaluate("document.body.innerText");
	assert.match(courierText, /Homes/);
	assert.match(courierText, /desk-main/);
	assert.match(courierText, /laptop-work-long-device-name-01/);
	assert.doesNotMatch(courierText, /homes\.json|homes\.sqlite|Bearer /i);
	await fits();
	await shoot("courier-homes");

	// 点击立即同步，队列清空且延迟回到正常。
	await b.click("[data-courier-sync]");
	await b.wait(`document.querySelector('[data-courier-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="fresh"]')?.checkVisibility()`);
	await fits();

	// 开启新来信提醒前弹出确认，明确旧信不唤醒。
	await enable("[data-courier-notify]", "[data-courier-notify-confirm]");

	// 点击任务主题并输入新会话 UUID，弹出换绑确认后完成换绑。
	const topicId = "desk-main/11111111-1111-4111-8111-111111111111";
	const nextSession = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	await b.click(`[data-courier-topic="${topicId}"]`);
	await b.settled("[data-courier-topic-session]");
	await fits();
	await typeSession("[data-courier-topic-session]", nextSession);
	await b.click("[data-courier-topic-save]");
	await b.settled("[data-courier-topic-confirm]");
	const rebindConfirmText = await b.evaluate("document.querySelector('[data-courier-topic-confirm]')?.innerText ?? ''");
	assert.match(rebindConfirmText, /旧信不会唤醒|existing mail will not wake/i);
	await fits();
	await b.click("[data-courier-topic-confirm] [data-things-confirm-go]");
	await b.wait(
		`!document.querySelector('[data-courier-topic-confirm]') && !document.querySelector('[data-courier-topic-session]')`,
	);
	await b.wait(`document.querySelector('[data-courier-topic="${topicId}"]')?.innerText?.includes('bbbbbbbb')`);
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("手机设置页在 Homes 就绪停留期间定期刷新状态，不误报延迟且不打断交互", async (t) => {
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
	const { entries, list, fits, unchecked, typeSession } = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史：停留超过延迟告警阈值（700ms），不误报延迟、自动看到新在线状态与队列清零，同时保留草稿与确认框。
	await list();
	await b.click(chronicleEntry.row);
	await b.settled('[data-chronicle-status="ready"]');
	await b.wait(`document.querySelector('[data-chronicle-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="fresh"]')?.checkVisibility()`);
	const draftSession = "11111111-1111-4111-8111-111111111111";
	await typeSession("[data-chronicle-session]", draftSession);
	await unchecked("[data-chronicle-global-archive]");
	await b.click("[data-chronicle-global-archive]");
	await b.settled("[data-chronicle-global-confirm]");
	// 等待超过 LAG_WARN_MS (700ms)，覆盖多轮 200ms 定期刷新。
	await sleep(1000);
	assert.equal(
		await b.evaluate("document.querySelector('[data-chronicle-sync-lag]')?.getAttribute('data-chronicle-sync-lag')"),
		"fresh",
	);
	await b.wait(`document.querySelector('[data-chronicle-device-item="laptop-live"][data-online="true"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-queue="0"]')?.checkVisibility()`);
	assert.ok(await b.evaluate("Boolean(document.querySelector('[data-chronicle-global-confirm]'))"), "定期刷新不应关闭确认框");
	assert.equal(await b.evaluate("document.querySelector('[data-chronicle-session]')?.value"), draftSession, "定期刷新不应清空草稿");
	await b.click("[data-chronicle-global-confirm] [data-things-confirm-go]");
	await b.wait(
		`document.querySelector('[data-chronicle-global-archive]')?.getAttribute('aria-checked') === 'true' && !document.querySelector('[data-chronicle-global-confirm]')`,
	);
	assert.equal(await b.evaluate("document.querySelector('[data-chronicle-session]')?.value"), draftSession);
	// 先触发一个带延迟返回旧 grants 的 status，再立即提交写操作（添加排除会话），验证晚到的旧 status 不会覆盖新状态。
	await b.click("[data-chronicle-refresh]");
	await b.click("[data-chronicle-add-save]");
	await b.wait(`document.querySelector('[data-chronicle-grant="${draftSession}"]')?.checkVisibility()`);
	await sleep(260);
	await b.wait(`document.querySelector('[data-chronicle-grant="${draftSession}"]')?.checkVisibility()`);
	await fits();

	// 页面不可见时暂停轮询，恢复可见时立即刷新。
	const readCount = () =>
		b.evaluate(
			`Number((document.body.innerText.match(/(?:跳过疑似含凭据的消息（本机）|Possible credentials skipped here)\\s*(\\d+)/) ?? [])[1] ?? NaN)`,
		);
	await b.evaluate(`(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
	})()`);
	await sleep(120);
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

	// 2. 信使：停留超过延迟告警阈值，定期刷新 status 与 list，不误报延迟、看到新在线状态与新来信，且不打断换绑草稿与确认框。
	await list();
	await b.click(courierEntry.row);
	await b.settled('[data-courier-status="ready"]');
	await b.wait(`document.querySelector('[data-courier-transport="homes"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-sync-lag="fresh"]')?.checkVisibility()`);
	const topicId = "desk-main/11111111-1111-4111-8111-111111111111";
	const nextSession = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	await b.click(`[data-courier-topic="${topicId}"]`);
	await b.settled("[data-courier-topic-session]");
	await typeSession("[data-courier-topic-session]", nextSession);
	await b.click("[data-courier-topic-save]");
	await b.settled("[data-courier-topic-confirm]");
	await sleep(1000);
	assert.ok(await b.evaluate("Boolean(document.querySelector('[data-courier-topic-confirm]'))"), "定期刷新不应关闭换绑确认框");
	assert.equal(
		await b.evaluate("document.querySelector('[data-courier-topic-session]')?.value"),
		nextSession,
		"定期刷新不应清空换绑草稿",
	);
	await b.click("[data-courier-topic-confirm] [data-things-confirm-go]");
	await b.wait(
		`!document.querySelector('[data-courier-topic-confirm]') && !document.querySelector('[data-courier-topic-session]')`,
	);
	assert.equal(
		await b.evaluate("document.querySelector('[data-courier-sync-lag]')?.getAttribute('data-courier-sync-lag')"),
		"fresh",
	);
	await b.wait(`document.querySelector('[data-courier-device-item="laptop-live"][data-online="true"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-letter="laptop-live/live-1"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-courier-topic="${topicId}"]')?.innerText?.includes('bbbbbbbb')`);
	await fits();

	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});
