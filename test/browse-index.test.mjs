import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SearchIndex } from "../packages/chronicle/index.ts";
import { Library } from "../packages/chronicle/library.ts";
import { init, load, pair } from "../packages/core/config.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { registerDevice, startHomes } from "../services/homes/server.mjs";

const sid = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const me = "owner";

const row = (entry, text, more = {}) => ({
	device: "desk",
	session: sid(1),
	conversation: "c1",
	entry,
	at: 1000 + entry,
	role: "user",
	text,
	...more,
});

function openIndex(t, rows = []) {
	const index = new SearchIndex();
	t.after(() => index.close());
	if (rows.length > 0) index.add(rows);
	return index;
}

test("多设备、同时间戳、同标题下的会话列表分页稳定且按 (device, session) 严格分组", (t) => {
	const sharedSession = sid(1);
	const index = openIndex(t, [
		row(1, "桌面最新消息", { device: "desk", session: sharedSession, at: 5000, title: "每日复盘" }),
		row(2, "桌面第二条", { device: "desk", session: sharedSession, at: 5000, role: "assistant", title: "每日复盘" }),
		row(1, "笔记本同会话同时间", { device: "laptop", session: sharedSession, at: 5000, title: "每日复盘" }),
		row(1, "桌面另一会话同时间同标题", { device: "desk", session: sid(2), at: 5000, title: "每日复盘" }),
		row(1, "平板更早会话", { device: "tablet", session: sid(3), at: 3000, title: "架构讨论" }),
		row(1, "无标题会话", { device: "laptop", session: sid(4), at: 2000 }),
	]);

	// 逐页翻阅（每页 2 条）应严格按 at DESC, device ASC, session ASC 稳定排列，无重复无遗漏。
	const collected = [];
	let before;
	for (;;) {
		const page = index.sessions({ before, limit: 2 });
		assert.deepEqual(page.devices, ["desk", "laptop", "tablet"]);
		collected.push(...page.sessions);
		if (!page.more) break;
		const last = page.sessions.at(-1);
		before = { at: last.at, device: last.device, session: last.session };
	}

	assert.deepEqual(
		collected.map(({ device, session, at, count, title }) => ({ device, session, at, count, title })),
		[
			{ device: "desk", session: sid(1), at: 5000, count: 2, title: "每日复盘" },
			{ device: "desk", session: sid(2), at: 5000, count: 1, title: "每日复盘" },
			{ device: "laptop", session: sid(1), at: 5000, count: 1, title: "每日复盘" },
			{ device: "tablet", session: sid(3), at: 3000, count: 1, title: "架构讨论" },
			{ device: "laptop", session: sid(4), at: 2000, count: 1, title: undefined },
		],
	);
	assert.equal("title" in collected[4], false);

	// 按设备筛选时，devices 仍返回全部有归档记录的设备。
	const laptopOnly = index.sessions({ device: "laptop" });
	assert.deepEqual(laptopOnly.devices, ["desk", "laptop", "tablet"]);
	assert.deepEqual(
		laptopOnly.sessions.map((s) => `${s.device}:${s.session}`),
		[`laptop:${sid(1)}`, `laptop:${sid(4)}`],
	);

	// 同会话 ID 在不同设备下互不混入。
	const deskMsgs = index.messages({ device: "desk", session: sharedSession, direction: "older" });
	const laptopMsgs = index.messages({ device: "laptop", session: sharedSession, direction: "older" });
	assert.equal(deskMsgs.title, "每日复盘");
	assert.deepEqual(
		deskMsgs.messages.map((m) => m.text),
		["桌面最新消息", "桌面第二条"],
	);
	assert.deepEqual(
		laptopMsgs.messages.map((m) => m.text),
		["笔记本同会话同时间"],
	);
});

test("消息分页支持 older/newer/around、多对话同 entry 排序与上限限制", (t) => {
	const rows = [];
	for (let i = 1; i <= 60; i++) {
		rows.push(row(i, `第 ${i} 条消息`, { at: 1000 + i, role: i % 2 === 0 ? "assistant" : "user", title: "长对话" }));
	}
	// 在同一 entry 上放置第二个 conversation，验证 (entry, conversation) 升序与游标严格区分。
	rows.push(row(30, "第 30 条附加分支", { conversation: "c2", at: 1030, role: "assistant" }));
	const index = openIndex(t, rows);

	// limit 上限为 50。
	const capped = index.messages({ device: "desk", session: sid(1), direction: "older", limit: 100 });
	assert.equal(capped.messages.length, 50);
	assert.equal(capped.title, "长对话");
	assert.equal(capped.hasBefore, true);
	assert.equal(capped.hasAfter, false);
	assert.equal(capped.messages.at(-1).entry, 60);

	// older 全程翻页应按倒序分块、每页内部按 (entry, conversation) 升序，合并后覆盖全部 61 条且无重复。
	const fromEnd = [];
	let cursor;
	for (;;) {
		const page = index.messages({ device: "desk", session: sid(1), direction: "older", cursor, limit: 15 });
		for (let i = 1; i < page.messages.length; i++) {
			const prev = page.messages[i - 1];
			const curr = page.messages[i];
			assert.ok(prev.entry < curr.entry || (prev.entry === curr.entry && prev.conversation < curr.conversation));
		}
		fromEnd.unshift(...page.messages);
		if (!page.hasBefore) break;
		cursor = { entry: page.messages[0].entry, conversation: page.messages[0].conversation };
	}
	assert.equal(fromEnd.length, 61);
	assert.deepEqual(
		fromEnd.filter((m) => m.entry === 30).map((m) => m.conversation),
		["c1", "c2"],
	);

	// newer 全程翻页结果与 older 完全一致。
	const fromStart = [];
	cursor = undefined;
	for (;;) {
		const page = index.messages({ device: "desk", session: sid(1), direction: "newer", cursor, limit: 17 });
		fromStart.push(...page.messages);
		if (!page.hasAfter) break;
		const last = page.messages.at(-1);
		cursor = { entry: last.entry, conversation: last.conversation };
	}
	assert.deepEqual(fromStart, fromEnd);

	// around 命中中间、开头和末尾。
	const mid = index.messages({
		device: "desk",
		session: sid(1),
		direction: "around",
		cursor: { entry: 30, conversation: "c2" },
		limit: 5,
	});
	assert.deepEqual(
		mid.messages.map((m) => `${m.entry}:${m.conversation}`),
		["29:c1", "30:c1", "30:c2", "31:c1", "32:c1"],
	);
	assert.equal(mid.hasBefore, true);
	assert.equal(mid.hasAfter, true);

	const head = index.messages({
		device: "desk",
		session: sid(1),
		direction: "around",
		cursor: { entry: 1, conversation: "c1" },
		limit: 5,
	});
	assert.deepEqual(
		head.messages.map((m) => m.entry),
		[1, 2, 3, 4, 5],
	);
	assert.equal(head.hasBefore, false);
	assert.equal(head.hasAfter, true);

	const tail = index.messages({
		device: "desk",
		session: sid(1),
		direction: "around",
		cursor: { entry: 60, conversation: "c1" },
		limit: 5,
	});
	assert.deepEqual(
		tail.messages.map((m) => m.entry),
		[56, 57, 58, 59, 60],
	);
	assert.equal(tail.hasBefore, true);
	assert.equal(tail.hasAfter, false);

	assert.throws(() => index.messages({ device: "desk", session: sid(1), direction: "around" }));
});

test("消息响应遵守约 320 KB 字节预算，单条超预算时仍返回至少 1 条完整原文", (t) => {
	const medium = "中".repeat(28_000); // ~84 KB UTF-8
	const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, `${i + 1}:${medium}`, { at: 2000 + i }));
	const index = openIndex(t, rows);

	const page = index.messages({ device: "desk", session: sid(1), direction: "older", limit: 50 });
	assert.ok(page.messages.length >= 1 && page.messages.length < 8);
	assert.equal(page.hasBefore, true);
	assert.equal(page.hasAfter, false);
	assert.ok(Buffer.byteLength(JSON.stringify({ ready: true, ...page })) <= 320 * 1024);

	// 即使预算截断，沿返回首条继续向前翻页仍能无遗漏读完所有消息。
	const walked = [...page.messages];
	let cur = page;
	while (cur.hasBefore) {
		const first = cur.messages[0];
		cur = index.messages({
			device: "desk",
			session: sid(1),
			direction: "older",
			cursor: { entry: first.entry, conversation: first.conversation },
			limit: 50,
		});
		assert.ok(Buffer.byteLength(JSON.stringify({ ready: true, ...cur })) <= 320 * 1024);
		walked.unshift(...cur.messages);
	}
	assert.deepEqual(
		walked.map((m) => m.entry),
		[1, 2, 3, 4, 5, 6, 7, 8],
	);

	// 单条超 320 KB 原文：older / newer / around 均完整返回这 1 条，不截断。
	const huge = "超".repeat(120_000); // ~360 KB UTF-8
	assert.ok(Buffer.byteLength(huge) > 320 * 1024);
	const bigIndex = openIndex(t, [
		row(1, "前面短消息", { session: sid(2), at: 100 }),
		row(2, huge, { session: sid(2), at: 200 }),
		row(3, "后面短消息", { session: sid(2), at: 300 }),
	]);

	const aroundHuge = bigIndex.messages({
		device: "desk",
		session: sid(2),
		direction: "around",
		cursor: { entry: 2, conversation: "c1" },
		limit: 10,
	});
	assert.equal(aroundHuge.messages.length, 1);
	assert.equal(aroundHuge.messages[0].entry, 2);
	assert.equal(aroundHuge.messages[0].text, huge);
	assert.equal(aroundHuge.hasBefore, true);
	assert.equal(aroundHuge.hasAfter, true);

	const olderFrom3 = bigIndex.messages({
		device: "desk",
		session: sid(2),
		direction: "older",
		cursor: { entry: 3, conversation: "c1" },
		limit: 10,
	});
	assert.equal(olderFrom3.messages.length, 1);
	assert.equal(olderFrom3.messages[0].text, huge);
	assert.equal(olderFrom3.hasBefore, true);
	assert.equal(olderFrom3.hasAfter, true);

	const newerFrom1 = bigIndex.messages({
		device: "desk",
		session: sid(2),
		direction: "newer",
		cursor: { entry: 1, conversation: "c1" },
		limit: 10,
	});
	assert.equal(newerFrom1.messages.length, 1);
	assert.equal(newerFrom1.messages[0].text, huge);
	assert.equal(newerFrom1.hasBefore, true);
	assert.equal(newerFrom1.hasAfter, true);
});

test("关键词搜索覆盖标题与正文、长短词、大小写、match 定位与混合结果分页", (t) => {
	const filler = "背景文字".repeat(200);
	const index = openIndex(t, [
		// 仅命中标题
		row(1, "今天整理了会议纪要", { session: sid(1), at: 5000, title: "灯塔计划" }),
		// 标题与正文同时命中，应返回最新命中的消息游标和片段
		row(1, "初版灯塔方案", { session: sid(2), at: 4000, title: "灯塔复盘" }),
		row(2, `${filler}终版灯塔定稿${filler}`, { session: sid(2), at: 4100, title: "灯塔复盘" }),
		// 仅正文命中，大小写与短词
		row(1, "SQLite 索引调优完成", { session: sid(3), at: 4100, device: "laptop", title: "性能记录" }),
		// 标题命中一个词、正文命中另一个词
		row(1, "端口映射已验证", { session: sid(4), at: 3000, title: "灯塔部署" }),
		// 无关会话
		row(1, "天气晴朗", { session: sid(5), at: 6000, title: "日常" }),
	]);

	// 搜索“灯塔”：按最新时间倒序，翻页每页 1 条应覆盖 sid(1)、sid(2)、sid(4)。
	const hits = [];
	let before;
	for (;;) {
		const page = index.sessions({ query: "灯塔", before, limit: 1 });
		hits.push(...page.sessions);
		if (!page.more) break;
		const last = page.sessions.at(-1);
		before = { at: last.at, device: last.device, session: last.session };
	}
	assert.deepEqual(
		hits.map((s) => s.session),
		[sid(1), sid(2), sid(4)],
	);
	assert.equal(hits[0].match, undefined);
	assert.equal("match" in hits[0], false);
	assert.equal(hits[0].preview, "今天整理了会议纪要");
	assert.deepEqual(hits[1].match, { entry: 2, conversation: "c1" });
	assert.ok(hits[1].preview.includes("终版灯塔定稿"));
	assert.ok(hits[1].preview.length <= 480);
	assert.equal(hits[2].match, undefined);

	// 用 match 直接跳转到 around 窗口。
	const jumped = index.messages({
		device: hits[1].device,
		session: hits[1].session,
		direction: "around",
		cursor: hits[1].match,
		limit: 5,
	});
	assert.ok(jumped.messages.some((m) => m.entry === 2 && m.text.includes("终版灯塔定稿")));

	// 标题 + 正文跨字段多词检索。
	const split = index.sessions({ query: "灯塔 端口" });
	assert.equal(split.sessions.length, 1);
	assert.equal(split.sessions[0].session, sid(4));
	assert.deepEqual(split.sessions[0].match, { entry: 1, conversation: "c1" });
	assert.ok(split.sessions[0].preview.includes("端口"));

	// 大小写无关的短词与长词查询。
	assert.deepEqual(
		index.sessions({ query: "sqlite" }).sessions.map((s) => s.session),
		[sid(3)],
	);
	assert.deepEqual(
		index.sessions({ query: "SQ" }).sessions.map((s) => s.session),
		[sid(3)],
	);
});

test("标题更新与保留、drop 撤回被拒页面以及 remove 清除会话摘要", (t) => {
	const index = openIndex(t, [
		row(1, "第一页消息", { at: 100, title: "旧标题" }),
		row(2, "第二页消息", { at: 200, title: "新标题" }),
		row(3, "第三页无标题消息", { at: 300 }),
	]);
	// 无标题的新页面不抹除已有标题。
	assert.equal(index.sessions().sessions[0].title, "新标题");
	assert.equal(index.sessions().sessions[0].count, 3);
	assert.equal(index.messages({ device: "desk", session: sid(1), direction: "older" }).title, "新标题");

	// 撤回第二页后，标题回退到第一页的“旧标题”，计数与最新时间同步更新。
	index.drop([row(2, "第二页消息", { at: 200 })]);
	const afterDrop2 = index.sessions().sessions[0];
	assert.equal(afterDrop2.title, "旧标题");
	assert.equal(afterDrop2.count, 2);
	assert.equal(afterDrop2.at, 300);

	// 撤回剩余全部消息后，会话和设备均从摘要中移除。
	index.drop([row(1, "第一页消息", { at: 100 }), row(3, "第三页无标题消息", { at: 300 })]);
	assert.deepEqual(index.sessions(), { devices: [], sessions: [], more: false });

	// remove 立即移除会话摘要。
	index.add([row(1, "待禁录内容", { at: 400, title: "禁录会话" })]);
	assert.equal(index.sessions().sessions.length, 1);
	index.remove("desk", sid(1));
	assert.deepEqual(index.sessions(), { devices: [], sessions: [], more: false });
	assert.deepEqual(index.messages({ device: "desk", session: sid(1), direction: "older" }), {
		messages: [],
		hasBefore: false,
		hasAfter: false,
	});
});

test("Homes 模式：安全标题入索引、敏感/仅新消息省略标题、拒绝页撤回与永久禁录同步", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "browse-homes-"));
	const data = join(root, "service");
	await mkdir(data);
	let service = await startHomes({ dir: data, port: 0 });
	const { url } = service;
	const libraries = [];
	t.after(async () => {
		for (const item of libraries) await item.library.close();
		await service.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});

	const openNode = async (device) => {
		const dir = join(root, device);
		const token = registerDevice(data, device);
		configureHub(dir, { url, device, token });
		const hub = openHub("chronicle", dir);
		const library = new Library(hub);
		await library.start();
		const item = { hub, library };
		libraries.push(item);
		return item;
	};

	const desk = await openNode("desk");
	const laptop = await openNode("laptop");
	desk.library.setDefaults({ archive: true, read: false });

	const sNormal = sid(10);
	const sSecretTitle = sid(11);
	const sNewOnly = sid(12);
	const batch = (entry, text, at = 1000 + entry) => ({
		conversation: "1",
		after: entry - 1,
		through: entry,
		messages: [{ entry, at, role: "user", text, author: me }],
	});

	desk.library.append(sNormal, batch(1, "港口灯塔正常记录", 2000), me, "港口巡检");
	desk.library.append(sSecretTitle, batch(1, "普通消息内容", 2100), me, "密码是123456");
	desk.library.grant({ session: sNewOnly, archive: "new", read: false }, 0);
	desk.library.append(sNewOnly, batch(1, "仅新消息记录", 2200), me, "不应保留的旧标题");

	await desk.library.sync();
	await laptop.library.sync();

	// 跨设备浏览：安全标题保留，敏感标题与仅新消息标题省略，且不依赖代理 read 权限。
	const page = laptop.library.sessions({});
	assert.equal(page.ready, true);
	assert.deepEqual(page.devices, ["desk"]);
	const bySession = new Map(page.sessions.map((s) => [s.session, s]));
	assert.equal(bySession.get(sNormal).title, "港口巡检");
	assert.equal(bySession.get(sSecretTitle).title, undefined);
	assert.equal(bySession.get(sNewOnly).title, undefined);

	// 离线写入新页后触发服务端拒绝回调，摘要与标题同步撤回。
	await service.close();
	const rejectedPage = {
		kind: "page",
		session: sNormal,
		conversation: "1",
		title: "临时被拒标题",
		messages: [{ entry: 2, at: 3000, role: "assistant", text: "被拒回复" }],
	};
	desk.library.append(
		sNormal,
		{ conversation: "1", after: 1, through: 2, messages: [{ entry: 2, at: 3000, role: "assistant", text: "被拒回复" }] },
		me,
		"临时被拒标题",
	);
	assert.equal(desk.library.messages({ device: "desk", session: sNormal, direction: "older" }).title, "临时被拒标题");
	desk.hub.onRejected?.({ id: "desk/rejected", key: "rejected", device: "desk", seq: 0, data: rejectedPage }, 409);
	const afterRefused = desk.library.messages({ device: "desk", session: sNormal, direction: "older" });
	assert.equal(afterRefused.title, "港口巡检");
	assert.deepEqual(
		afterRefused.messages.map((m) => m.entry),
		[1],
	);

	// 恢复服务并执行永久禁录，本机与远端浏览接口均立即移除。
	service = await startHomes({ dir: data, port: Number(new URL(url).port) });
	desk.library.forget(sNormal);
	assert.equal(
		desk.library.sessions({}).sessions.some((s) => s.session === sNormal),
		false,
	);
	const waitSync = async (item) => {
		for (let i = 0; i < 60; i++) {
			await item.library.sync();
			const st = item.library.status();
			if (st.pending === 0 && !st.problem) return;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.fail("等待 Homes 同步超时");
	};
	await waitSync(desk);
	await waitSync(laptop);
	assert.equal(
		laptop.library.sessions({}).sessions.some((s) => s.session === sNormal),
		false,
	);
});

test("旧版文件夹模式：无标题时正常浏览、搜索、分页与禁录", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "browse-legacy-"));
	const folder = join(root, "transfer");
	await mkdir(folder);
	const dirA = join(root, "desk");
	const dirB = join(root, "laptop");
	const cfgA = init("chronicle", dirA, "desk", { folder });
	const cfgB = init("chronicle", dirB, "laptop", { folder }, cfgA.secret);
	pair("chronicle", dirA, "laptop", cfgB.trusted.laptop);
	pair("chronicle", dirB, "desk", cfgA.trusted.desk);

	const a = new Library(load("chronicle", dirA));
	const b = new Library(load("chronicle", dirB));
	t.after(async () => {
		await a.close();
		await b.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	await a.journal.start(0);
	await b.journal.start(0);

	const s1 = sid(21);
	a.grant({ session: s1, archive: "all", read: false });
	a.append(
		s1,
		{
			conversation: "1",
			after: 0,
			through: 2,
			messages: [
				{ entry: 1, at: 1000, role: "user", text: "旧版模式雪山记录" },
				{ entry: 2, at: 1100, role: "assistant", text: "旧版模式已确认" },
			],
		},
		me,
		"旧版不传标题",
	);
	await a.sync();
	await b.sync();

	const list = b.sessions({ query: "雪山" });
	assert.equal(list.ready, true);
	assert.deepEqual(list.devices, ["desk"]);
	assert.equal(list.sessions.length, 1);
	assert.equal(list.sessions[0].title, undefined);
	assert.deepEqual(list.sessions[0].match, { entry: 1, conversation: "1" });

	const msgs = b.messages({ device: "desk", session: s1, direction: "older" });
	assert.equal(msgs.ready, true);
	assert.equal(msgs.title, undefined);
	assert.deepEqual(
		msgs.messages.map((m) => m.entry),
		[1, 2],
	);

	a.forget(s1);
	await a.sync();
	await b.sync();
	assert.deepEqual(b.sessions({}), { ready: true, devices: [], sessions: [], more: false });
});
