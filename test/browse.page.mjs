// 编年史正式阅读页面的独立端到端测试（Node 内置 node:test + Pi Roam openPage）。
// 直接加载正式构建产物 dist/chronicle，配合隔离的真实 Homes 服务、旧模式文件夹和虚构档案验证完整 UI 与权限边界。
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { withTicks } from "@earendil-works/pi-roam/v1";
import {
	ALPHA_BRANCH_MARKER,
	ALPHA_ONLY_MARKER,
	ATTACHMENT_GENERIC_CLEAN_PREVIEW,
	ATTACHMENT_GENERIC_RAW_PREVIEW,
	ATTACHMENT_GENERIC_SESSION_ID,
	ATTACHMENT_GENERIC_TITLE,
	ATTACHMENT_MEANINGFUL_SESSION_ID,
	ATTACHMENT_MEANINGFUL_TITLE,
	ATTACHMENT_ONLY_SESSION_ID,
	ATTACHMENT_ONLY_TITLE,
	BETA_ONLY_MARKER,
	copyBuiltChronicle,
	createScheduledStubPlugin,
	LEAK_SENTINELS,
	LONG_HEAD_MARKER,
	LONG_OLD_MARKER,
	LONG_SESSION_ID,
	LONG_SESSION_TITLE,
	LONG_TAIL_MARKER,
	LONG_UNBROKEN_TOKEN,
	OLDEST_SESSION_ID,
	OLDEST_SESSION_TITLE,
	SCHEDULED_STUB_KIND,
	SEARCH_FIRST_TEXT,
	SEARCH_HIT_ENTRY,
	SEARCH_HIT_TEXT,
	SEARCH_KEYWORD,
	SEARCH_LAST_TEXT,
	SEARCH_SESSION_ID,
	SEARCH_SESSION_TITLE,
	SHARED_SESSION_ID,
	SPECIAL_META_TERM,
	SPECIAL_SEARCH_ENTRY_1,
	SPECIAL_SEARCH_ENTRY_2,
	SPECIAL_SEARCH_SESSION_ID,
	SPECIAL_SEARCH_TITLE,
	SPECIAL_ZH_TERM,
	startSeededHomes,
	TITLE_BODY_TEXT,
	TITLE_KEYWORD,
	TITLE_SESSION_ID,
	TITLE_SESSION_TITLE,
	UNSAFE_SAFE_TEXT,
	UNSAFE_SESSION_ID,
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
	enableLegacyChronicle,
	openBrowsePage,
	owner,
	PHONE,
	person,
	startLoopbackTrap,
	TEST_MODEL_PROVIDER,
	targetPath,
	thingsStore,
	waitUntil,
} from "./browse-page-harness.mjs";

const DIST_CHRONICLE = resolve(import.meta.dirname, "../dist/chronicle");

let workspace;
let trap;
let homes;
let scheduledPlugin;

before(async () => {
	workspace = await createTempWorkspace("browse-page-");
	trap = await startLoopbackTrap();
	homes = await startSeededHomes(workspace.dir, trap.origin);
	scheduledPlugin = await createScheduledStubPlugin(join(workspace.dir, "scheduled-stub"));
});

after(async () => {
	await homes?.close();
	await trap?.close();
	await workspace?.cleanup();
});

test("桌面端：未初始化提示、模拟定时任务相对位置（双语与深浅色）、列表分页、设备筛选与搜索定位", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-desktop-main"));
	const h = await openBrowsePage(t, {
		plugins: [scheduledPlugin, pluginDir, TEST_MODEL_PROVIDER],
		as: owner,
		viewport: DESKTOP,
		colorScheme: "light",
		ownServer: "验证未初始化降级、模拟定时任务相对位置、双语深浅色、列表分页、设备筛选与搜索翻页",
	});
	const sessionName = "桌面最近会话样本";
	const recentSession = await createRecentSession(h.server, {
		name: sessionName,
		prompt: "创建桌面最近会话",
		reply: "脚本模型回复确认",
	});
	const scheduledId = await h.thingId(SCHEDULED_STUB_KIND);
	const browseId = await h.thingId(Browse.name);

	// 1. 未初始化时点击编年史入口直接进入 main 区域显示暂不可用，不跳转设置页。
	await h.openCoding();
	await h.assertRailPlacement({ browseId, scheduledId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-blank="unready"]')?.checkVisibility()`);
	await h.noUnexpectedModal();
	await h.fitsViewport();

	// 2. 接入真实 Homes 虚构档案后，无需关键词即显示按最近消息倒序的列表，且不显示删除按钮。
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	await h.openCoding();
	await h.assertRailPlacement({ browseId, scheduledId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.setLocale("en");
	await h.assertRailPlacement({ browseId, scheduledId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.setLocale("zh-Hans");
	await h.assertRailPlacement({ browseId, scheduledId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.setLocale(null);

	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	const firstRowAnchor = await h.browser.evaluate(
		`document.querySelector('[data-chronicle-sessions] [data-scroll-anchor]')?.getAttribute('data-scroll-anchor')`,
	);
	assert.equal(firstRowAnchor, `desk-alpha~${SHARED_SESSION_ID}`, "列表应按最近消息时间倒序排列");
	assert.equal(
		await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-delete], [data-chronicle-forget]').length`),
		0,
		"列表不应出现删除按钮",
	);

	// 3. 会话列表分页（超过单页 50 条上限时显示“显示更早的会话”，点击后加载到最早会话）。
	await h.browser.wait(`document.querySelector('[data-chronicle-more]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-more]");
	await h.browser.wait(
		`document.querySelector(${JSON.stringify(`[data-chronicle-session="${OLDEST_SESSION_ID}"]`)})?.checkVisibility()`,
	);
	assert.ok((await h.browser.text("[data-chronicle-sessions]")).includes(OLDEST_SESSION_TITLE));

	// 4. 设备筛选（切到 laptop-beta 后只列出该设备会话，恢复全部设备后恢复多设备）。
	await h.pickDevice("laptop-beta");
	await h.browser.wait(
		`(() => { const rows = [...document.querySelectorAll('[data-chronicle-sessions] [data-scroll-anchor]')]; return rows.length > 0 && rows.every((r) => (r.getAttribute('data-scroll-anchor') ?? '').startsWith('laptop-beta~')); })()`,
	);
	await h.pickDevice("");
	await h.browser.wait(
		`Boolean(document.querySelector(${JSON.stringify(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`)})?.checkVisibility())`,
	);

	// 5. 全文搜索定位命中、高亮关键词，并支持前后消息分页与跳开头/最新。
	await h.replaceInput("[data-chronicle-browse-query]", SEARCH_KEYWORD);
	await h.browser.wait(
		`(() => { const rows = [...document.querySelectorAll('[data-chronicle-sessions] [data-chronicle-session]')]; return rows.length === 1 && rows[0].getAttribute('data-chronicle-session') === ${JSON.stringify(SEARCH_SESSION_ID)}; })()`,
	);
	await h.browser.click(`[data-scroll-anchor="laptop-beta~${SEARCH_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="session"] [data-chronicle-hit]')?.checkVisibility()`);
	assert.ok((await h.browser.text("[data-chronicle-hit]")).includes(SEARCH_HIT_TEXT), "应定位并展示命中消息原文");
	assert.equal(await h.browser.text("[data-chronicle-hit] [data-chronicle-mark]"), SEARCH_KEYWORD, "应高亮搜索关键词");
	assert.equal(
		await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-delete], [data-chronicle-keep]').length`),
		0,
		"其他设备来源的会话不应提供收录和删除操作",
	);
	assert.equal(
		await h.browser.evaluate(`document.querySelector('[data-chronicle-hit]')?.getAttribute('data-scroll-anchor')`),
		`${SEARCH_HIT_ENTRY}~conv-main`,
	);

	// 加载更早与更晚消息，并验证跳至开头/最新。
	await h.browser.wait(`document.querySelector('[data-chronicle-older]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-older]");
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="1~conv-main"]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-scroll-anchor="1~conv-main"]')).includes(SEARCH_FIRST_TEXT));

	await h.browser.wait(`document.querySelector('[data-chronicle-newer]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-newer]");
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="62~conv-main"]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-scroll-anchor="62~conv-main"]')).includes(SEARCH_LAST_TEXT));

	await h.browser.click("[data-chronicle-first]");
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="1~conv-main"]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-latest]");
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="62~conv-main"]')?.checkVisibility()`);

	// 6. 返回列表并验证仅标题搜索。
	await h.browser.click("[data-chronicle-back]");
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"]')?.checkVisibility()`);
	await h.replaceInput("[data-chronicle-browse-query]", TITLE_KEYWORD);
	await h.browser.wait(
		`(() => { const rows = [...document.querySelectorAll('[data-chronicle-sessions] [data-chronicle-session]')]; return rows.length === 1 && rows[0].getAttribute('data-chronicle-session') === ${JSON.stringify(TITLE_SESSION_ID)}; })()`,
	);
	assert.ok((await h.browser.text("[data-chronicle-sessions]")).includes(TITLE_SESSION_TITLE));
	await h.browser.click(`[data-scroll-anchor="studio-gamma~${TITLE_SESSION_ID}"]`);
	await h.browser.wait(
		`document.querySelector('[data-chronicle-messages]')?.innerText?.includes(${JSON.stringify(TITLE_BODY_TEXT)})`,
	);

	// 7. 深浅色切换与排版检查。
	await h.browser.colorScheme("dark");
	await h.fitsViewport();
	await h.noUnexpectedModal();
	await h.browser.colorScheme("light");
	h.assertNoCleanErrors();
});

test("桌面端：普通无定时任务设备入口、跨设备同名防串线、分支标记与外链图片/脚本零执行", async (t) => {
	trap.reset();
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-plain-device"));
	const h = await openBrowsePage(t, {
		plugins: [pluginDir, TEST_MODEL_PROVIDER],
		as: owner,
		viewport: DESKTOP,
		ownServer: "验证普通无定时任务设备入口、跨设备同名防串线与纯文本安全渲染",
	});
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	const sessionName = "普通设备最近会话";
	const recentSession = await createRecentSession(h.server, {
		name: sessionName,
		prompt: "普通设备会话记录",
		reply: "普通设备回复",
	});
	const browseId = await h.thingId(Browse.name);

	await h.openCoding();
	await h.assertRailPlacement({ browseId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-sessions]')?.checkVisibility()`);

	// 1. 跨设备同名同 session ID：分别打开 desk-alpha 与 laptop-beta 的同名会话，验证严格防串线与分支标记。
	await h.browser.click(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-messages]')?.checkVisibility()`);
	const alphaText = await h.browser.text("[data-chronicle-messages]");
	assert.ok(alphaText.includes(ALPHA_ONLY_MARKER) && alphaText.includes(ALPHA_BRANCH_MARKER), "应完整显示 desk-alpha 正文");
	assert.ok(!alphaText.includes(BETA_ONLY_MARKER), "desk-alpha 会话不得串入 laptop-beta 消息");
	await h.browser.wait(`document.querySelector('[data-chronicle-branch]')?.checkVisibility()`);

	await h.browser.click("[data-chronicle-back]");
	await h.browser.wait(`document.querySelector('[data-chronicle-sessions]')?.checkVisibility()`);
	await h.browser.click(`[data-scroll-anchor="laptop-beta~${SHARED_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-messages]')?.checkVisibility()`);
	const betaText = await h.browser.text("[data-chronicle-messages]");
	assert.ok(betaText.includes(BETA_ONLY_MARKER), "应完整显示 laptop-beta 正文");
	assert.ok(!betaText.includes(ALPHA_ONLY_MARKER) && !betaText.includes(ALPHA_BRANCH_MARKER), "laptop-beta 不得串入 alpha 消息");
	assert.equal(await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-branch]').length`), 0);

	// 2. 不安全 HTML / 外链图片 / 脚本负载会话：按纯文本显示且零外联、零脚本执行。
	await h.browser.click("[data-chronicle-back]");
	await h.browser.wait(`document.querySelector('[data-chronicle-sessions]')?.checkVisibility()`);
	await h.browser.click(`[data-scroll-anchor="desk-alpha~${UNSAFE_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-messages]')?.checkVisibility()`);
	const unsafeText = await h.browser.text("[data-chronicle-messages]");
	assert.ok(unsafeText.includes(UNSAFE_SAFE_TEXT), "安全可见正文应正常显示");
	assert.ok(unsafeText.includes("<script>"), "HTML 脚本标签应以纯文本字面量呈现");
	await h.assertSafeRendering(trap);
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("桌面端：含连字符、正则元字符与中文的关键词搜索、高亮命中与返回列表", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-special-search"));
	const h = await openBrowsePage(t, {
		plugins: [pluginDir],
		as: owner,
		viewport: DESKTOP,
		ownServer: "验证含连字符、正则元字符与中文查询在列表和正文中的高亮与返回稳定性",
	});
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	const browseId = await h.thingId(Browse.name);

	await h.openCoding();
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-sessions]')?.checkVisibility()`);

	const openHitAndCheckMarks = async (query, expectedMarks, expectedText, { expectFullTitle = false } = {}) => {
		await h.replaceInput("[data-chronicle-browse-query]", query);
		await h.browser.wait(
			`(() => {
				const sec = document.querySelector('[data-chronicle-page="list"] section[aria-busy]');
				if (!sec || sec.getAttribute('aria-busy') !== 'false') return false;
				const rows = [...document.querySelectorAll('[data-chronicle-sessions] [data-chronicle-session]')];
				if (rows.length !== 1 || rows[0].getAttribute('data-chronicle-session') !== ${JSON.stringify(SPECIAL_SEARCH_SESSION_ID)}) return false;
				const marks = [...document.querySelectorAll('[data-chronicle-sessions] [data-chronicle-mark]')].map((el) => (el.textContent ?? '').toLowerCase());
				return marks.includes(${JSON.stringify(expectedMarks[0].toLowerCase())});
			})()`,
		);
		if (expectFullTitle) {
			const rowText = await h.browser.text(`[data-scroll-anchor="studio-gamma~${SPECIAL_SEARCH_SESSION_ID}"]`);
			assert.ok(rowText.includes(SPECIAL_SEARCH_TITLE), `短标题命中时应保持完整标题，实际：${rowText}`);
		}
		const listMarks = await h.browser.evaluate(
			`[...document.querySelectorAll('[data-chronicle-sessions] [data-chronicle-mark]')].map((el) => el.textContent ?? '')`,
		);
		assert.ok(listMarks.length > 0, `列表命中项应标出关键词：${query}`);
		for (const expected of expectedMarks) {
			assert.ok(
				listMarks.some((m) => m.toLowerCase() === expected.toLowerCase()),
				`列表高亮应包含 ${expected}，实际：${JSON.stringify(listMarks)}`,
			);
		}

		await h.browser.click(`[data-scroll-anchor="studio-gamma~${SPECIAL_SEARCH_SESSION_ID}"]`);
		await h.browser.wait(`document.querySelector('[data-chronicle-page="session"] [data-chronicle-hit]')?.checkVisibility()`);
		assert.ok((await h.browser.text('[data-chronicle-page="session"] header')).includes(SPECIAL_SEARCH_TITLE));
		const hitText = await h.browser.text("[data-chronicle-hit]");
		assert.ok(hitText.includes(expectedText), `命中消息应包含预期原文：${expectedText}`);
		const hitMarks = await h.browser.evaluate(
			`[...document.querySelectorAll('[data-chronicle-hit] [data-chronicle-mark]')].map((el) => el.textContent ?? '')`,
		);
		for (const expected of expectedMarks) {
			assert.ok(
				hitMarks.some((m) => m.toLowerCase() === expected.toLowerCase()),
				`正文高亮应包含 ${expected}，实际：${JSON.stringify(hitMarks)}`,
			);
		}
		assert.ok(
			hitMarks.every((m) => expectedMarks.some((expected) => m.toLowerCase() === expected.toLowerCase())),
			`正文高亮只应匹配字面量关键词，实际：${JSON.stringify(hitMarks)}`,
		);

		await h.browser.click("[data-chronicle-back]");
		await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	};

	// 1. 连字符查询（同时命中标题与正文）
	await openHitAndCheckMarks("pi-roam", ["pi-roam"], SPECIAL_SEARCH_ENTRY_2, { expectFullTitle: true });
	// 2. 日期与双连字符参数组合查询（短标题末尾命中也不应裁掉开头）
	await openHitAndCheckMarks("2026-12-31 --port", ["2026-12-31", "--port"], SPECIAL_SEARCH_ENTRY_2, { expectFullTitle: true });
	// 3. 真正正则元字符按字面量匹配，不得误匹配同消息中的干扰项 aabccdd
	await openHitAndCheckMarks(SPECIAL_META_TERM, [SPECIAL_META_TERM], SPECIAL_SEARCH_ENTRY_1);
	// 4. 中文搜索在特殊符号查询后仍可正常定位、高亮与返回
	await openHitAndCheckMarks(SPECIAL_ZH_TERM, [SPECIAL_ZH_TERM], SPECIAL_SEARCH_ENTRY_1);

	// 5. 清空搜索后恢复完整会话列表
	await h.replaceInput("[data-chronicle-browse-query]", "");
	await h.browser.wait(
		`Boolean(document.querySelector(${JSON.stringify(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`)})?.checkVisibility())`,
	);
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("手机端：抽屉入口相对位置、超长原文（>320KB 预算）窄屏阅读与原生返回", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-phone"));
	const h = await openBrowsePage(t, {
		plugins: [scheduledPlugin, pluginDir, TEST_MODEL_PROVIDER],
		as: owner,
		viewport: PHONE,
		ownServer: "验证手机端抽屉入口、超长原文窄屏排版与原生返回",
	});
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	const sessionName = "手机端最近会话";
	const recentSession = await createRecentSession(h.server, {
		name: sessionName,
		prompt: "手机端会话记录",
		reply: "手机端回复",
	});
	const scheduledId = await h.thingId(SCHEDULED_STUB_KIND);
	const browseId = await h.thingId(Browse.name);

	await h.openCoding();
	await h.assertRailPlacement({ browseId, scheduledId, sessions: [{ id: recentSession, name: sessionName }] });
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-sessions]')?.checkVisibility()`);
	await h.fitsViewport();
	await h.noUnexpectedModal();

	// 打开超长原文会话：验证最新超长原文完整保留且窄屏不横向溢出，点击加载更早消息读到第一条。
	await h.browser.click(`[data-scroll-anchor="desk-alpha~${LONG_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="4~conv-long"]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-chronicle-page="session"] header')).includes(LONG_SESSION_TITLE));
	const latestLong = await h.browser.text('[data-scroll-anchor="4~conv-long"]');
	assert.ok(
		latestLong.includes(LONG_HEAD_MARKER) && latestLong.includes(LONG_UNBROKEN_TOKEN) && latestLong.includes(LONG_TAIL_MARKER),
		"超长消息原文应完整保留",
	);
	await h.browser.wait(`document.querySelector('[data-chronicle-older]')?.checkVisibility()`);
	await h.fitsViewport();
	await h.noUnexpectedModal();

	await h.browser.click("[data-chronicle-older]");
	await h.browser.wait(`document.querySelector('[data-scroll-anchor="1~conv-long"]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-scroll-anchor="1~conv-long"]')).includes(LONG_OLD_MARKER));
	await h.fitsViewport();

	// 使用 Pi Roam 原生浏览器返回回到会话列表，再打开另一会话用页内返回验证。
	await h.browser.back();
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	await h.browser.click(`[data-scroll-anchor="laptop-beta~${SEARCH_SESSION_ID}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="session"] [data-chronicle-messages]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-chronicle-page="session"] header')).includes(SEARCH_SESSION_TITLE));
	await h.browser.click("[data-chronicle-back]");
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("旧模式（无 Homes 本地文件夹）：关闭代理检索时所有者仍可只读浏览且不暴露未归档会话", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-legacy"));
	const h = await openBrowsePage(t, {
		plugins: [pluginDir, TEST_MODEL_PROVIDER],
		as: owner,
		viewport: DESKTOP,
		ownServer: "验证旧模式本地文件夹归档后在正式浏览页面正常展示",
	});
	const transferDir = join(workspace.dir, "legacy-transfer");
	await enableLegacyChronicle(h.server, pluginDir, transferDir, "legacy-desk");

	const archived = await createRecentSession(h.server, {
		name: "旧模式已归档会话",
		prompt: "旧模式可见归档内容-LEGACY-OK-301",
		reply: "旧模式归档助手回复-LEGACY-OK-302",
	});
	const unarchived = await createRecentSession(h.server, {
		name: "旧模式未归档私密会话",
		prompt: "绝对不应出现的未归档正文-LEGACY-HIDDEN-999",
		reply: "未归档回复",
	});
	assert.ok(unarchived);

	const me = await owner(h.server, ctx);
	await callThing(h.server, me, Archive, "manage", "grant", { session: archived, archive: "all", read: false });
	await waitUntil(async () => {
		const page = await callThing(h.server, me, Browse, "view", "sessions", {});
		return page.ready && page.sessions.some((s) => s.session === archived && s.count >= 2);
	}, "等待旧模式会话完成归档入索引");

	const browseId = await h.thingId(Browse.name);
	await h.openCoding();
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(
		`document.querySelector(${JSON.stringify(`[data-scroll-anchor="legacy-desk~${archived}"]`)})?.checkVisibility()`,
	);
	const listText = await h.browser.text("[data-chronicle-sessions]");
	assert.ok(!listText.includes("绝对不应出现的未归档正文"), "未归档会话不得出现在浏览列表");
	assert.ok(!listText.includes("旧模式已归档会话"), "旧模式未上传标题时不得反查会话名称");

	await h.browser.click(`[data-scroll-anchor="legacy-desk~${archived}"]`);
	await h.browser.wait(`document.querySelector('[data-chronicle-messages]')?.checkVisibility()`);
	const msgText = await h.browser.text("[data-chronicle-messages]");
	assert.ok(msgText.includes("旧模式可见归档内容-LEGACY-OK-301") && msgText.includes("旧模式归档助手回复-LEGACY-OK-302"));
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("非所有者权限与零泄漏：viewer 与非所有者 admin 均只见无权说明且不泄漏任何标题或正文", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-authz"));
	// 先由所有者账号启用并同步含敏感虚构标题/正文的 Homes 档案，再在各自页面校验非所有者行为。
	for (const role of ["viewer", "admin"]) {
		const h = await openBrowsePage(t, {
			plugins: [pluginDir],
			as: async (server, c) => {
				const { pi } = await thingsStore(server.host, c);
				return person(server, { name: `虚构非所有者-${role}`, in: [pi], role }, c);
			},
			viewport: DESKTOP,
			ownServer: `验证非所有者 ${role} 无法通过正式页面或服务端接口读取编年史档案`,
		});
		await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
		const browseId = await h.thingId(Browse.name);

		await h.page.open(targetPath([h.pi], { kind: "thing", workspace: h.pi, thing: browseId }));
		if (role === "admin") {
			await h.browser.wait(`document.querySelector('[data-chronicle-blank="denied"]')?.checkVisibility()`);
		} else {
			await h.browser.wait(`document.body.innerText.trim().length > 0`);
		}
		assert.equal(
			await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-delete], [data-chronicle-keep]').length`),
			0,
			"非所有者不应看到收录和删除操作",
		);
		const bodyText = await h.browser.evaluate("document.body.innerText");
		for (const sentinel of LEAK_SENTINELS) {
			assert.ok(!bodyText.includes(sentinel), `非所有者 ${role} 页面不应泄漏任何档案标题、正文或设备名：${sentinel}`);
		}

		// 验证服务端权限层同样拒绝非所有者调用。
		const client = await h.server.client(h.page.as, ctx);
		try {
			await assert.rejects(
				() =>
					client.root(async (root) => {
						const held = await root.get(Browse.contract, { workspace: h.pi, thing: browseId });
						const api = withTicks(held, "view");
						if (!api) throw new Error("forbidden: no view tick");
						return api.sessions({}, root);
					}, ctx),
				/nothing given|forbidden|所有者/i,
				`非所有者 ${role} 调用服务端 Browse.sessions 应被拒绝`,
			);
		} finally {
			await client.close(ctx);
		}
		h.assertNoCleanErrors();
	}
});

test("桌面端日历索引：日期分组、两行紧凑行高、附件折叠与净化预览、收录状态开关与搜索交互", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-desktop-index"));
	const h = await openBrowsePage(t, {
		plugins: [pluginDir],
		as: owner,
		viewport: DESKTOP,
		colorScheme: "dark",
		ownServer: "验证桌面端日历索引布局、日期分组、附件折叠、状态开关与搜索筛选交互",
	});
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	const browseId = await h.thingId(Browse.name);

	await h.openCoding();
	await h.setLocale("zh-Hans");
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);

	// 1. 按日分组与桌面两行紧凑行高（约 64px）。
	const dayCount = await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-day]').length`);
	assert.ok(dayCount >= 2, `首页应包含多个日期分组，实际：${dayCount}`);
	const rowMetrics = await h.browser.evaluate(`(() => {
		const row = document.querySelector(${JSON.stringify(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`)});
		if (!row) return null;
		const rect = row.getBoundingClientRect();
		const time = row.querySelector('time')?.textContent?.trim() ?? '';
		return { height: rect.height, time };
	})()`);
	assert.ok(
		rowMetrics && rowMetrics.height >= 58 && rowMetrics.height <= 82,
		`桌面行高应接近 64px，实际：${JSON.stringify(rowMetrics)}`,
	);
	assert.match(rowMetrics.time, /^\d{2}:\d{2}$/, `左列应显示具体时刻 HH:MM，实际：${rowMetrics.time}`);

	// 2. 收录状态开关默认关闭，打开后逐行显示，进入阅读页返回后保持状态，关闭后再次隐藏。
	assert.equal(await h.browser.evaluate(`Boolean(document.querySelector('[data-chronicle-status-toggle]')?.checked)`), false);
	assert.equal(await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-row-status]').length`), 0);
	await h.setShowStatus(true);
	await h.browser.wait(`document.querySelectorAll('[data-chronicle-row-status]').length > 0`);
	const alphaStatus = await h.browser.text(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"] [data-chronicle-row-status]`);
	assert.equal(alphaStatus.trim(), "尚未永久收录");

	// 3. 附件名前缀折叠：通用图名折叠为图标但保留无障碍原文；有意义名和纯附件名保留原文；Markdown 预览已净化。
	const genericSelector = `[data-scroll-anchor="desk-alpha~${ATTACHMENT_GENERIC_SESSION_ID}"]`;
	const genericRow = await h.browser.evaluate(`(() => {
		const row = document.querySelector(${JSON.stringify(genericSelector)});
		return row ? { text: row.innerText, aria: row.getAttribute('aria-label') ?? '', svgs: row.querySelectorAll('svg').length } : null;
	})()`);
	assert.ok(genericRow, "应渲染通用附件前缀样本行");
	assert.ok(!genericRow.text.includes("@image.png"), `通用图片附件前缀应折叠为图标，实际文本：${genericRow.text}`);
	assert.ok(genericRow.text.includes("截图排查记录"), "折叠后应保留正文标题");
	assert.ok(genericRow.text.includes(ATTACHMENT_GENERIC_CLEAN_PREVIEW), `预览应净化 Markdown 符号，实际：${genericRow.text}`);
	assert.ok(genericRow.aria.includes(ATTACHMENT_GENERIC_TITLE), "可访问原文应保留完整标题");
	assert.ok(genericRow.svgs >= 2, "通用附件行应同时包含图片图标与设备图标");

	const meaningfulText = await h.browser.text(`[data-scroll-anchor="laptop-beta~${ATTACHMENT_MEANINGFUL_SESSION_ID}"]`);
	assert.ok(meaningfulText.includes(ATTACHMENT_MEANINGFUL_TITLE), "有意义的附件名应保留原文");
	const onlyText = await h.browser.text(`[data-scroll-anchor="studio-gamma~${ATTACHMENT_ONLY_SESSION_ID}"]`);
	assert.ok(onlyText.includes(ATTACHMENT_ONLY_TITLE), "仅含附件名的标题应保留原文");
	const unsafeRowText = await h.browser.text(`[data-scroll-anchor="desk-alpha~${UNSAFE_SESSION_ID}"]`);
	assert.ok(unsafeRowText.includes("window.__browseXssTriggered"), `预览净化应保留标识符中的双下划线，实际：${unsafeRowText}`);

	// 点开阅读页核对原始标题和原始 Markdown 正文均未被改动，返回后状态开关仍保持开启。
	await h.browser.click(genericSelector);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="session"] [data-chronicle-messages]')?.checkVisibility()`);
	assert.ok((await h.browser.text('[data-chronicle-page="session"] header')).includes(ATTACHMENT_GENERIC_TITLE));
	assert.ok((await h.browser.text("[data-chronicle-messages]")).includes(ATTACHMENT_GENERIC_RAW_PREVIEW));
	await h.browser.click("[data-chronicle-back]");
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	assert.equal(await h.browser.evaluate(`Boolean(document.querySelector('[data-chronicle-status-toggle]')?.checked)`), true);
	await h.setShowStatus(false);
	assert.equal(await h.browser.evaluate(`document.querySelectorAll('[data-chronicle-row-status]').length`), 0);

	// 4. 设备直选与 aria-pressed，搜索命中条、标题命中标、清空搜索与无匹配重置。
	await h.pickDevice("studio-gamma");
	await h.browser.wait(`document.querySelector('[data-chronicle-device="studio-gamma"]')?.getAttribute('aria-pressed') === 'true'`);
	await h.replaceInput("[data-chronicle-browse-query]", TITLE_KEYWORD);
	await h.browser.wait(`document.querySelector('[data-chronicle-found]')?.checkVisibility()`);
	assert.ok((await h.browser.text("[data-chronicle-found]")).includes("1 个匹配会话"));
	assert.ok(
		await h.browser.evaluate(
			`Boolean(document.querySelector(${JSON.stringify(`[data-scroll-anchor="studio-gamma~${TITLE_SESSION_ID}"] [data-chronicle-title-hit]`)})?.checkVisibility())`,
		),
		"仅标题命中时应显示标题命中提示",
	);

	// 搜索通用附件名本身时，应展开附件前缀并高亮命中词。
	await h.pickDevice("");
	await h.replaceInput("[data-chronicle-browse-query]", "image.png");
	await h.browser.wait(
		`Boolean(document.querySelector(${JSON.stringify(`${genericSelector} [data-chronicle-mark]`)})?.checkVisibility())`,
	);
	assert.ok((await h.browser.text(genericSelector)).includes("@image.png"), "搜索命中附件名时应展开显示前缀");

	// 无匹配时可一键重置筛选恢复完整列表。
	await h.replaceInput("[data-chronicle-browse-query]", "绝对不存在的关键词-NO-MATCH-9999");
	await h.browser.wait(`document.querySelector('[data-chronicle-blank="no-match"] [data-chronicle-reset]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-reset]");
	await h.browser.wait(
		`Boolean(document.querySelector(${JSON.stringify(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`)})?.checkVisibility())`,
	);

	// 深浅色均无横向溢出与弹窗，且亮色切换后设备按钮选中/未选文字对比度立即清晰。
	await h.fitsViewport();
	await h.noUnexpectedModal();
	await h.browser.colorScheme("light");
	const lightChips = await h.browser.evaluate(`(() => {
		const parseLightness = (value) => {
			const oklch = /oklch\\(([\\d.]+)(%?)/.exec(value);
			if (oklch) {
				const num = Number(oklch[1]);
				return oklch[2] === '%' ? num / 100 : num;
			}
			const rgb = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(value);
			if (rgb) return (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255;
			return null;
		};
		const sel = document.querySelector('[data-chronicle-device=""][aria-pressed="true"]');
		const unsel = document.querySelector('[data-chronicle-device="desk-alpha"][aria-pressed="false"]');
		const selStyle = sel ? getComputedStyle(sel) : null;
		const unselStyle = unsel ? getComputedStyle(unsel) : null;
		return {
			selBg: selStyle ? parseLightness(selStyle.backgroundColor) : null,
			selColor: selStyle ? parseLightness(selStyle.color) : null,
			unselColor: unselStyle ? parseLightness(unselStyle.color) : null,
		};
	})()`);
	assert.ok(lightChips.selBg !== null && lightChips.selBg > 0.85, `亮色选中设备底色应为浅底，实际亮度：${lightChips.selBg}`);
	assert.ok(
		lightChips.selColor !== null && lightChips.selColor < 0.25,
		`亮色选中设备文字应为深色，实际亮度：${lightChips.selColor}`,
	);
	assert.ok(
		lightChips.unselColor !== null && lightChips.unselColor < 0.55,
		`亮色未选设备文字应清晰可读，实际亮度：${lightChips.unselColor}`,
	);
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("手机端日历索引：窄屏工具栏换行、三行卡片、设备直选、状态开关与搜索返回", async (t) => {
	const pluginDir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, "chronicle-phone-index"));
	const h = await openBrowsePage(t, {
		plugins: [pluginDir],
		as: owner,
		viewport: PHONE,
		colorScheme: "dark",
		ownServer: "验证手机端日历索引布局、设备直选、状态开关与搜索返回",
	});
	await enableHomesChronicle(h.server, pluginDir, homes, "desk-alpha", homes.totalSessions);
	const browseId = await h.thingId(Browse.name);

	await h.openCoding();
	await h.setLocale("zh-Hans");
	await h.clickBrowseEntry(browseId);
	await h.browser.wait(`document.querySelector('[data-chronicle-page="list"] [data-chronicle-sessions]')?.checkVisibility()`);
	await h.fitsViewport();

	// 窄屏下设备直选排在搜索框下方，会话行底部显示设备名与消息数。
	const layout = await h.browser.evaluate(`(() => {
		const search = document.querySelector('[data-chronicle-browse-query]')?.getBoundingClientRect();
		const chips = document.querySelector('[data-chronicle-browse-device]')?.getBoundingClientRect();
		const row = document.querySelector(${JSON.stringify(`[data-scroll-anchor="desk-alpha~${SHARED_SESSION_ID}"]`)});
		const time = row?.querySelector('time')?.getBoundingClientRect();
		return { searchBottom: search?.bottom ?? 0, chipsTop: chips?.top ?? 0, timeRight: time?.right ?? 0, rowWidth: row?.getBoundingClientRect().width ?? 0 };
	})()`);
	assert.ok(layout.chipsTop >= layout.searchBottom - 2, `手机端设备栏应折到搜索框下方：${JSON.stringify(layout)}`);
	assert.ok(layout.timeRight > layout.rowWidth * 0.5, `手机端时间应位于首行右侧：${JSON.stringify(layout)}`);

	// 切换收录状态开关与设备筛选，确认不横向溢出。
	await h.setShowStatus(true);
	await h.browser.wait(`document.querySelectorAll('[data-chronicle-row-status]').length > 0`);
	await h.fitsViewport();

	await h.pickDevice("laptop-beta");
	await h.browser.wait(
		`(() => { const rows = [...document.querySelectorAll('[data-chronicle-sessions] [data-scroll-anchor]')]; return rows.length > 0 && rows.every((r) => (r.getAttribute('data-scroll-anchor') ?? '').startsWith('laptop-beta~')); })()`,
	);
	await h.fitsViewport();

	// 搜索清空按钮可清回列表。
	await h.replaceInput("[data-chronicle-browse-query]", SEARCH_KEYWORD);
	await h.browser.wait(`document.querySelector('[data-chronicle-browse-clear]')?.checkVisibility()`);
	await h.browser.wait(`document.querySelector('[data-chronicle-found]')?.checkVisibility()`);
	await h.browser.click("[data-chronicle-browse-clear]");
	await h.browser.wait(`!document.querySelector('[data-chronicle-found]')?.checkVisibility()`);
	await h.fitsViewport();
	await h.noUnexpectedModal();
	h.assertNoCleanErrors();
});

test("接续关联展示：按 view.connections 的 to 设备与会话显示“接自 xxx”，接口失败时保持原列表", async (t) => {
	const makeConnectionsPlugin = async (name, mode) => {
		const dir = await copyBuiltChronicle(DIST_CHRONICLE, join(workspace.dir, name));
		const serverSrc = `import { defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { gate } from "./core/policy.ts";
import { Browse } from "./page-kind.ts";

const NOW = Date.now();
export default defineFacet((host) => {
	thingServer(host, Browse, {
		accepts: { 1: {} },
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			return {
				sessions: async (_args, ctx) => {
					await check(ctx);
					return {
						ready: true,
						devices: ["desk-win", "laptop-mac"],
						sessions: [
							{
								device: "desk-win",
								session: "aaaa1111-1111-4111-8111-111111111111",
								title: "分支切换与原地重试",
								preview: "同意",
								at: NOW - 60_000,
								count: 7,
								retention: { local: true, phase: "active", revision: "r1", sync: "local", transport: "homes" },
							},
							{
								device: "laptop-mac",
								session: "bbbb2222-2222-4222-8222-222222222222",
								title: "分支切换与原地重试",
								preview: "交接已经完成，可以回到家里的电脑继续。",
								at: NOW - 120_000,
								count: 11,
								retention: { local: false, phase: "unknown", revision: "r2", sync: "unknown", transport: "homes" },
							},
						],
						more: false,
					};
				},
				messages: async (_args, ctx) => {
					await check(ctx);
					return { ready: true, messages: [], hasBefore: false, hasAfter: false };
				},
				branch: async (_args, ctx) => {
					await check(ctx);
					return { ready: true, messages: [], hasBefore: false, hasAfter: false, path: [], complete: false };
				},
				connections: async (_args, ctx) => {
					await check(ctx);
					if (${JSON.stringify(mode)} === "fail") throw invalid("args", "暂不支持接续查询");
					return {
						links: [
							{
								id: "laptop-mac/handoff-1",
								at: NOW - 90_000,
								from: { device: "laptop-mac", session: "bbbb2222-2222-4222-8222-222222222222", conversation: "c1", entry: 11 },
								to: { device: "desk-win", session: "aaaa1111-1111-4111-8111-111111111111", conversation: "c2", entry: 1 },
							},
						],
					};
				},
				keep: async () => ({ status: "stale" }),
				remove: async () => ({ status: "stale" }),
			};
		},
	});
});
`;
		await writeFile(join(dir, "server.ts"), serverSrc);
		return dir;
	};

	// 1. 正常返回 connections：仅目标会话行显示“接自 laptop-mac”，来源会话与同名会话绝不误标。
	const okPlugin = await makeConnectionsPlugin("chronicle-conn-ok", "ok");
	const hOk = await openBrowsePage(t, {
		plugins: [okPlugin],
		as: owner,
		viewport: DESKTOP,
		ownServer: "验证列表通过 view.connections 显示接自来源设备",
	});
	const okBrowseId = await hOk.thingId(Browse.name);
	await hOk.page.open(targetPath([hOk.pi], { kind: "thing", workspace: hOk.pi, thing: okBrowseId }));
	await hOk.setLocale("zh-Hans");
	await hOk.browser.wait(
		`document.querySelector('[data-scroll-anchor="desk-win~aaaa1111-1111-4111-8111-111111111111"] [data-chronicle-continued-from="laptop-mac"]')?.checkVisibility()`,
	);
	assert.equal(
		(
			await hOk.browser.text('[data-scroll-anchor="desk-win~aaaa1111-1111-4111-8111-111111111111"] [data-chronicle-continued-from]')
		).trim(),
		"接自 laptop-mac",
	);
	assert.equal(
		await hOk.browser.evaluate(
			`document.querySelectorAll('[data-scroll-anchor="laptop-mac~bbbb2222-2222-4222-8222-222222222222"] [data-chronicle-continued-from]').length`,
		),
		0,
		"来源会话不应误标接自",
	);
	await hOk.fitsViewport();
	await hOk.noUnexpectedModal();
	hOk.assertNoCleanErrors();

	// 2. connections 接口报错时，列表正常渲染且不显示错误提示或控制台报错。
	const failPlugin = await makeConnectionsPlugin("chronicle-conn-fail", "fail");
	const hFail = await openBrowsePage(t, {
		plugins: [failPlugin],
		as: owner,
		viewport: DESKTOP,
		ownServer: "验证 view.connections 失败时列表保持原视图",
	});
	const failBrowseId = await hFail.thingId(Browse.name);
	await hFail.page.open(targetPath([hFail.pi], { kind: "thing", workspace: hFail.pi, thing: failBrowseId }));
	await hFail.browser.wait(
		`document.querySelector('[data-scroll-anchor="desk-win~aaaa1111-1111-4111-8111-111111111111"]')?.checkVisibility()`,
	);
	assert.equal(await hFail.browser.evaluate(`document.querySelectorAll('[data-chronicle-continued-from]').length`), 0);
	assert.equal(await hFail.browser.evaluate(`document.querySelectorAll('[data-error-line]').length`), 0);
	hFail.assertNoCleanErrors();
});
