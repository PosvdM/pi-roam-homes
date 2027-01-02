// 阅读页的接续事件和单分支阅读。档案经本地文件夹从虚构设备同步，接续关系由替换的读取函数提供，
// 不覆盖 Homes 服务端如何生成关系。
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { Archive } from "../packages/chronicle/contract.ts";
import { Library } from "../packages/chronicle/library.ts";
import { directory, init, load, pair } from "../packages/core/config.ts";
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
	targetPath,
	waitUntil,
} from "./browse-page-harness.mjs";

const SOURCE = "abcdef00-1234-7777-8888-000000000001";
const TARGET = "abcdef00-1234-7777-8888-000000000002";
const HIDDEN = "abcdef00-1234-7777-8888-000000000003";
const BASE = Date.UTC(2031, 0, 5, 4);
const message = (entry, text) => ({ entry, at: BASE + entry * 60_000, role: entry % 2 ? "user" : "assistant", text });
const range = (from, to, label) =>
	Array.from({ length: to - from + 1 }, (_, i) => message(from + i, `${label}-${from + i} ${"填充文字".repeat(30)}`));
/** 来源会话：根对话在 20 处分出 2，交接点在 2 的 42。21 至 30 是旁支。 */
const PAGES = {
	desk: [
		{ session: SOURCE, conversation: "1", messages: range(1, 30, "主线") },
		{ session: SOURCE, conversation: "2", parent: { conversation: "1", entry: 20 }, messages: range(31, 40, "分支") },
		{ session: SOURCE, conversation: "2", parent: { conversation: "1", entry: 20 }, messages: range(43, 60, "交接后") },
	],
	laptop: [{ session: TARGET, conversation: "5", messages: range(3, 30, "接手") }],
};
const point = (device, session, conversation, entry) => ({ device, session, conversation, entry });
const LINKS = [
	{ id: "desk/handoff", at: BASE + 42 * 60_000, from: point("desk", SOURCE, "2", 42), to: point("laptop", TARGET, "5", 4) },
	{ id: "desk/hidden", at: BASE, from: point("desk", SOURCE, "1", 9), to: point("laptop", HIDDEN, "1", 3) },
	{ id: "desk/side", at: BASE, from: point("desk", SOURCE, "1", 28), to: point("laptop", TARGET, "5", 20) },
];

let workspace;
let seq = 0;
before(async () => {
	workspace = await createTempWorkspace("h40-lineage-");
});
after(async () => {
	await workspace?.cleanup();
});

async function open(t, viewport, { archive = PAGES, relations = LINKS } = {}) {
	const root = join(workspace.dir, String(++seq));
	const folder = join(root, "transfer");
	await mkdir(folder, { recursive: true });
	const plugin = await copyBuiltChronicle(resolve(import.meta.dirname, "../dist/chronicle"), join(root, "chronicle"));
	const links = join(root, "links.json");
	await writeFile(links, JSON.stringify(relations));
	const store = join(plugin, "store.ts");
	const source = await readFile(store, "utf8");
	const replaced = source.replace(
		"continuations: () => []",
		`continuations: () => JSON.parse(readFileSync(${JSON.stringify(links)}, "utf8"))`,
	);
	assert.notEqual(replaced, source);
	await writeFile(store, `import { readFileSync } from "node:fs";\n${replaced}`);
	// 只有 Homes 服务拒绝页面时才撤回单条消息。虚构设备用文件夹同步，改为在读取分支前从索引中撤回。
	const withdrawn = join(root, "withdrawn.json");
	await writeFile(withdrawn, "[]");
	const library = join(plugin, "library.ts");
	const reading = await readFile(library, "utf8");
	const withdrawing = reading.replace(
		"branch({ conversation, ...options }: BranchQuery): BranchPage {",
		`$&\n\t\tthis.#index.drop(JSON.parse(readFileSync(${JSON.stringify(withdrawn)}, "utf8")));`,
	);
	assert.notEqual(withdrawing, reading);
	await writeFile(library, `import { readFileSync } from "node:fs";\n${withdrawing}`);

	const h = await openBrowsePage(t, { plugins: [plugin], viewport, ownServer: "需要虚构设备的档案和接续关系" });
	const { server, browser: b } = h;
	const dir = directory("chronicle", server.dataDir, server.home);
	const own = init("chronicle", dir, "home", { folder });
	/** 虚构设备再次收录内容。`forget` 是要禁录的会话。 */
	const record = async (device, pages, forget) => {
		const library = new Library(load("chronicle", join(root, device)));
		await library.start();
		for (const { session, conversation, parent, messages } of pages) {
			library.grant({ session, archive: "all", read: false });
			const through = messages.at(-1).entry;
			const batch = { conversation, after: library.cursor(session, conversation), through, messages, ...(parent && { parent }) };
			assert.equal(library.append(session, batch), through);
		}
		if (forget) library.forget(forget);
		await library.sync();
		await library.close();
	};
	for (const [device, pages] of Object.entries(archive)) {
		const config = init("chronicle", join(root, device), device, { folder }, own.secret);
		pair("chronicle", dir, device, config.trusted[device]);
		await record(device, pages);
	}
	await appendFile(join(plugin, "server.ts"), "\nexport const reloaded = true;\n");
	await server.apply(ctx);
	const me = await owner(server, ctx);
	const totals = new Map();
	for (const { session, messages } of Object.values(archive).flat())
		totals.set(session, (totals.get(session) ?? 0) + messages.length);
	const synced = () =>
		waitUntil(async () => {
			const { sessions } = await callThing(server, me, Browse, "view", "sessions", {});
			return sessions.length === totals.size && sessions.every(({ session, count }) => count === totals.get(session));
		}, "虚构档案同步");
	await synced();
	/** 内容到达本机，但页面尚未更新。 */
	const deliver = async (device, pages, forget) => {
		await record(device, pages, forget);
		for (const { session, messages } of pages) totals.set(session, (totals.get(session) ?? 0) + messages.length);
		totals.delete(forget);
		await callThing(server, me, Archive, "manage", "sync");
		await synced();
	};
	/** 撤回一条消息，下次读取分支时生效。 */
	const withdraw = async (row) => {
		await writeFile(withdrawn, JSON.stringify([row]));
		totals.set(row.session, totals.get(row.session) - 1);
	};

	const browse = await h.thingId(Browse.name);
	const shown = (selector) => b.wait(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
	const count = (selector) => b.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
	const body = () => b.text("[data-chronicle-messages]");
	/** 元素是否在正文的可见区域内。 */
	const inView = (selector) =>
		b.wait(`(() => {
			const element = document.querySelector(${JSON.stringify(selector)});
			const area = document.querySelector('[data-chronicle-page="session"] section')?.getBoundingClientRect();
			const box = element?.getBoundingClientRect();
			return box !== undefined && area !== undefined && box.top >= area.top && box.bottom <= area.bottom;
		})()`);
	await h.page.open(targetPath([h.pi], { kind: "thing", workspace: h.pi, thing: browse }));
	await shown("[data-chronicle-sessions]");
	await h.setLocale("zh-Hans");
	return { ...h, b, links, deliver, withdraw, shown, count, body, inView };
}
const rowOf = (device, session) => `[data-scroll-anchor="${device}~${session}"]`;
const eventOf = (side, entry) => `[data-chronicle-connection="${side}"][data-entry="${entry}"]`;

test("桌面端：接续事件双向跳转并定位到边界，单分支不含旁支，原时间线保留", async (t) => {
	const h = await open(t, DESKTOP);
	const { b, shown, count, body, inView } = h;
	await b.click(rowOf("desk", SOURCE));
	await shown(eventOf("to", 42));
	// 原时间线包含所有分支。对方档案不可见的关系不显示。
	assert.match(await b.text(eventOf("to", 42)), /由 laptop 接续 · .*2031/);
	assert.equal(await count(eventOf("to", 9)), 0);
	assert.match(await body(), /主线-28/);
	await b.click(`${eventOf("to", 42)} [data-chronicle-connection-open]`);

	await shown(eventOf("from", 4));
	await inView(eventOf("from", 4));
	assert.match(await b.evaluate("location.pathname"), new RegExp(`laptop/${TARGET}/branch/5/4$`));
	assert.match(await b.text(eventOf("from", 4)), /接自 desk/);
	// 接手方的分支来源未知，提示可能不全。
	await shown("[data-chronicle-branch-gap]");
	assert.match(await b.text("[data-chronicle-branch-mode]"), /只显示此会话的一个分支/);

	await b.click(`${eventOf("from", 4)} [data-chronicle-connection-open]`);
	await shown(eventOf("to", 42));
	await inView(eventOf("to", 42));
	const text = await body();
	assert.match(text, /分支-40[\s\S]*由 laptop 接续[\s\S]*交接后-43/);
	assert.doesNotMatch(text, /主线-2[1-9]|主线-30/, "单分支不应含旁支");
	assert.match(text, /主线-20/);
	assert.equal(await count(eventOf("to", 28)), 0, "旁支上的事件不应出现");
	assert.equal(await count("[data-chronicle-branch]"), 0);
	assert.equal(await count("[data-chronicle-branch-gap]"), 0);

	if (process.env.LINEAGE_SHOTS) await b.screenshot(join(process.env.LINEAGE_SHOTS, "desktop.png"));

	// 定期刷新不改变阅读位置。
	const top = () => b.evaluate(`Math.round(document.querySelector('[data-chronicle-page="session"] section').scrollTop)`);
	const place = await top();
	await b.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
	await new Promise((done) => setTimeout(done, 400));
	assert.equal(await top(), place);

	await b.click("[data-chronicle-branch-all]");
	await shown("[data-chronicle-branch-first]");
	assert.match(await body(), /主线-28/);
	assert.equal(await count("[data-chronicle-branch-mode]"), 0);
	await b.click("[data-chronicle-branch] [data-chronicle-branch-only]");
	await shown("[data-chronicle-branch-mode]");
	assert.doesNotMatch(await body(), /主线-28/);
	await b.back();
	await shown("[data-chronicle-branch-first]");
	await b.click("[data-chronicle-back]");
	await shown('[data-chronicle-page="list"]');

	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("手机端：接续事件可用且不溢出，关系消失后事件随之移除，地址无效时回到列表", async (t) => {
	const h = await open(t, PHONE);
	const { b, shown, inView } = h;
	await b.click(rowOf("desk", SOURCE));
	await shown("[data-chronicle-messages]");
	const session = await b.evaluate("location.pathname");
	await h.page.open(`${session}/branch/2/42`);
	await shown(eventOf("to", 42));
	await inView(eventOf("to", 42));
	await h.fitsViewport();
	const size = await b.evaluate(`(() => {
		const button = document.querySelector('${eventOf("to", 42)} [data-chronicle-connection-open]').getBoundingClientRect();
		return { right: button.right, width: innerWidth };
	})()`);
	assert.ok(size.right <= size.width, "操作应在屏幕内");
	if (process.env.LINEAGE_SHOTS) await b.screenshot(join(process.env.LINEAGE_SHOTS, "phone.png"));

	await writeFile(h.links, "[]");
	await b.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
	await b.wait(`document.querySelectorAll('[data-chronicle-connection]').length === 0`);

	await h.page.open(`${session}/branch/2/x`);
	await shown('[data-chronicle-page="list"]');
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

/** 已显示消息的编号，按页面顺序。 */
const entriesOf = (b) =>
	b.evaluate(`[...document.querySelectorAll('[data-scroll-anchor]')].map((row) => Number(row.dataset.scrollAnchor.split('~')[0]))`);
const until = (h, wanted, label) =>
	waitUntil(
		async () => JSON.stringify(await entriesOf(h.b)) === JSON.stringify(wanted),
		`${label}：${wanted[0]} 至 ${wanted.at(-1)}`,
	);
const poll = (b) => b.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
const span = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const topOf = (b, key) =>
	b.evaluate(`Math.round(document.querySelector('[data-scroll-anchor="${key}"]').getBoundingClientRect().top)`);

test("阅读单分支时补上来源：换用新路径并重算翻页边界，保持阅读位置，撤回、来源冲突和禁录也随之更新", async (t) => {
	// 根对话在 40 处分出 2，41 至 60 是旁支。升级前的分支没有来源。
	const origin = { conversation: "1", entry: 40 };
	const branch = (from, to, parent) => ({
		session: SOURCE,
		conversation: "2",
		messages: range(from, to, "分支"),
		...(parent && { parent }),
	});
	const h = await open(t, DESKTOP, {
		archive: {
			desk: [{ session: SOURCE, conversation: "1", messages: range(1, 60, "主线") }, branch(61, 100), branch(101, 130)],
			laptop: PAGES.laptop,
		},
		relations: [30, 50].map((entry) => ({
			id: `desk/${entry}`,
			at: BASE,
			from: point("desk", SOURCE, "1", entry),
			to: point("laptop", TARGET, "5", 4),
		})),
	});
	const { b, shown, deliver, withdraw } = h;
	await b.click(rowOf("desk", SOURCE));
	await shown("[data-chronicle-messages]");
	await h.page.open(`${await b.evaluate("location.pathname")}/branch/2`);
	await until(h, span(81, 130), "最新一页");
	await b.click("[data-chronicle-older]");
	await until(h, span(61, 130), "翻到分支开头");
	await shown("[data-chronicle-branch-gap]");
	assert.equal(await h.count("[data-chronicle-older]"), 0);

	// 停在中间，来源随新消息到达。
	await b.evaluate(`(() => {
		const area = document.querySelector('[data-chronicle-page="session"] section');
		area.dispatchEvent(new WheelEvent('wheel'));
		area.scrollTop += document.querySelector('[data-scroll-anchor="75~2"]').getBoundingClientRect().top - area.getBoundingClientRect().top + 20;
	})()`);
	const place = await topOf(b, "75~2");
	await deliver("desk", [branch(131, 131, origin)]);
	await poll(b);
	await waitUntil(async () => (await entriesOf(b)).at(-1) === 131, "补上来源");
	// 重新读取按整页进行，可能已带出父对话末尾的消息，但必须与分支相连。
	const joined = [...span(1, 40), ...span(61, 131)];
	const entries = await entriesOf(b);
	assert.ok(entries.length >= 71 && entries.length < joined.length, `显示了 ${entries.length} 条`);
	assert.deepEqual(entries, joined.slice(-entries.length));
	await shown("[data-chronicle-older]");
	assert.equal(await h.count("[data-chronicle-branch-gap]"), 0);
	assert.ok(Math.abs((await topOf(b, "75~2")) - place) <= 1, "正在看的消息应停在原处");

	// 模拟点击会先滚动到按钮，改为直接触发以保留阅读位置。
	await b.evaluate(`document.querySelector("[data-chronicle-older]").click()`);
	await until(h, joined, "父对话");
	assert.ok(Math.abs((await topOf(b, "75~2")) - place) <= 1);
	await shown(eventOf("to", 30));
	assert.equal(await h.count(eventOf("to", 50)), 0, "旁支上的事件不应出现");
	assert.equal(await h.count("[data-chronicle-older]"), 0);

	// 撤回的消息在已显示范围的中间，离末尾超过一页。
	await withdraw({ device: "desk", session: SOURCE, conversation: "2", ...range(70, 70, "分支")[0] });
	await poll(b);
	await until(
		h,
		joined.filter((entry) => entry !== 70),
		"撤回",
	);
	assert.ok(Math.abs((await topOf(b, "75~2")) - place) <= 1);

	// 来源互相矛盾后不再显示父对话。正在看的父对话消息消失时，停在分支开头。
	await b.evaluate(`document.querySelector('[data-chronicle-page="session"] section').scrollTop = 0`);
	await deliver("desk", [branch(132, 132, { ...origin, entry: 20 })]);
	await poll(b);
	await until(h, [...span(61, 69), ...span(71, 132)], "来源冲突");
	await shown("[data-chronicle-branch-gap]");
	await h.inView("[data-chronicle-branch-gap]");
	assert.equal(await h.count("[data-chronicle-connection]"), 0);

	await deliver("desk", [], SOURCE);
	await poll(b);
	await shown('[data-chronicle-blank="gone"]');
	assert.deepEqual(await entriesOf(b), []);
	h.assertNoCleanErrors();
});

test("补上来源前后直接翻页、父对话晚到和短分支都得到完整路径", async (t) => {
	const origin = { conversation: "1", entry: 1 };
	const on = (session, conversation, messages, parent) => ({ session, conversation, messages, ...(parent && { parent }) });
	const h = await open(t, PHONE, {
		archive: {
			desk: [
				// 短分支：来源随下一条消息到达。
				on(SOURCE, "1", [message(1, "主线-1"), message(2, "旁支-2")]),
				on(SOURCE, "2", [message(8, "分支-8")]),
				// 长分支：还有未显示的消息时来源到达。
				on(HIDDEN, "1", range(1, 5, "主线")),
				on(HIDDEN, "2", range(11, 50, "分支")),
				on(HIDDEN, "2", range(51, 80, "分支")),
			],
			// 分支先于父对话收录，路径和完整性始终不变。
			laptop: [
				on(TARGET, "2", range(21, 60, "分支"), { conversation: "1", entry: 10 }),
				on(TARGET, "2", range(61, 90, "分支"), { conversation: "1", entry: 10 }),
			],
		},
		relations: [{ id: "desk/short", at: BASE, from: point("desk", SOURCE, "1", 1), to: point("laptop", TARGET, "2", 30) }],
	});
	const { b, shown, deliver, withdraw } = h;
	await b.click(rowOf("desk", SOURCE));
	await shown("[data-chronicle-messages]");
	const address = await b.evaluate("location.pathname");
	const visit = (device, session) => h.page.open(`${address.replace(`desk/${SOURCE}`, `${device}/${session}`)}/branch/2`);

	await visit("desk", SOURCE);
	await until(h, [8], "短分支");
	await shown("[data-chronicle-branch-gap]");
	await deliver("desk", [on(SOURCE, "2", [message(9, "分支-9")], origin)]);
	await poll(b);
	await until(h, [1, 8, 9], "短分支补上来源");
	await shown(eventOf("to", 1));
	assert.equal(await h.count("[data-chronicle-branch-gap]"), 0);

	// 带来源的消息撤回后，来源一并失效，父对话不再显示。
	await withdraw({ device: "desk", session: SOURCE, conversation: "2", ...message(9, "分支-9") });
	await poll(b);
	await until(h, [8], "撤回来源");
	await shown("[data-chronicle-branch-gap]");
	assert.equal(await h.count("[data-chronicle-connection]"), 0);

	// 页面未更新时直接翻页，同样换用新路径。
	await visit("desk", HIDDEN);
	await until(h, span(31, 80), "最新一页");
	await deliver("desk", [on(HIDDEN, "2", range(81, 81, "分支"), { conversation: "1", entry: 3 })]);
	await b.click("[data-chronicle-older]");
	await until(h, [1, 2, 3, ...span(11, 81)], "翻页时补上来源");
	assert.equal(await h.count("[data-chronicle-older]"), 0);
	assert.equal(await h.count("[data-chronicle-branch-gap]"), 0);

	await visit("laptop", TARGET);
	await until(h, span(41, 90), "最新一页");
	await b.click("[data-chronicle-older]");
	await until(h, span(21, 90), "父对话尚未收录");
	await deliver("laptop", [on(TARGET, "1", range(1, 12, "主线"))]);
	await poll(b);
	await until(h, [...span(1, 10), ...span(21, 90)], "父对话晚到");
	await h.fitsViewport();
	h.assertNoCleanErrors();
});
