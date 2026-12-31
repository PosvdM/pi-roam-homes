// 在真实页面中检查编年史和信使共存时的设置界面。入口列表和插件重载都依赖完整的 Pi Roam，因此使用整页测试。
import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { BACKGROUND_CONTEXT as ctx, until } from "@earendil-works/pi-roam/v1";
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
		grants: [],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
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
			rescan: async () => state,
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

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-settings-"));
	await mkdir(join(root, "transfer"));
	// 使用副本，避免测试期间的构建替换正在加载的文件。
	for (const { name } of services) {
		const built = resolve(import.meta.dirname, "../dist", name);
		await cp(built, join(root, name), { recursive: true });
		await cp(built, join(root, `homes-${name}`), { recursive: true });
	}
	await writeFile(join(root, "homes-chronicle", "server.ts"), MOCK_CHRONICLE_SERVER);
	await writeFile(join(root, "homes-courier", "server.ts"), MOCK_COURIER_SERVER);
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
	return { entries, list, fits, unchecked, enable, shoot };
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
	const { entries, list, fits, unchecked, enable, shoot } = await settingsHelper(page);
	const [chronicleEntry, courierEntry] = entries;

	// 1. 编年史 Homes 模式：接入方式、设备在线/离线状态、离线队列与同步延迟、全局未开前排除会话、明文与 Git 历史风险确认。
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

	// 点击立即同步，队列清空且延迟回到正常。
	await b.click("[data-chronicle-sync]");
	await b.wait(`document.querySelector('[data-chronicle-queue="0"]')?.checkVisibility()`);
	await b.wait(`document.querySelector('[data-chronicle-sync-lag="fresh"]')?.checkVisibility()`);
	await fits();

	// 全局归档未开时先排除敏感会话（无需弹窗确认）。
	const excludedSession = "11111111-1111-4111-8111-111111111111";
	await b.type("[data-chronicle-session]", excludedSession);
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
	await b.type("[data-courier-topic-session]", nextSession);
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
