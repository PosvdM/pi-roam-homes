// 在真实页面中检查编年史和信使共存时的设置界面。入口列表和插件重载都依赖完整的 Pi Roam，因此使用整页测试。
import assert from "node:assert/strict";
import { appendFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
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

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-settings-"));
	await mkdir(join(root, "transfer"));
	// 使用副本，避免测试期间的构建替换正在加载的文件。
	for (const { name } of services) await cp(resolve(import.meta.dirname, "../dist", name), join(root, name), { recursive: true });
});
after(async () => {
	if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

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
		}
		await shoot(`${name}-enabled`);
	}
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});
