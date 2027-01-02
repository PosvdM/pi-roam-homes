import assert from "node:assert/strict";
import test from "node:test";
import { agentTool, checkValue } from "@earendil-works/pi-roam/v1";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, DESKTOP, openPage, owner, PHONE, TEST_MODEL_PROVIDER, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { CardRef, cardRef, Delivery } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { WorkEntry } from "../packages/courier/work-contract.ts";
import { checklist, fixture, handoff, mail, original, reminder, task } from "./card-page-fixtures.mjs";
import { ctx, eventually, sessionWorker } from "./roam.mjs";

const spawn = agentTool(Inbox.name, "spawn");
const send = agentTool(Inbox.name, "send");
const respond = agentTool(Inbox.name, "respond");
const unlinked = `[data-transcript-shown="${respond}"] [data-courier-card=unlinked]`;
const direct = `[data-transcript-call="${spawn}"] [data-courier-card=task]`;
const nested = `[data-transcript-shown="${send}"] [data-courier-card=mail]`;
const delivery = `[data-transcript-entry="${Delivery.kind}"]`;
const received = `${delivery} [data-courier-card=task]`;

async function deliver(server, session, data, requestId, kind = Delivery.kind) {
	await server.host.root(async (root) => {
		const control = await root.get(SessionControl, { session });
		await control.send(
			{
				text: reminder,
				author: { kind: "plugin", plugin: "posvdm.courier", name: "信使" },
				entry: { kind, data },
				requestId,
			},
			root,
		);
	}, ctx);
}

async function assertHidden(b) {
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-body]').length"), 0);
	assert.doesNotMatch(
		await b.evaluate("document.body.textContent"),
		/演示任务|派发原文|正文末尾|补充说明|对端结果|对端问题|求助原文|对端回信/,
	);
	assert.match(await b.text(unlinked), /没有关联信件|no link to the letter/);
}

async function fits(b) {
	assert.ok(
		await b.evaluate(`document.documentElement.scrollWidth <= innerWidth &&
		Array.from(document.querySelectorAll('article[data-courier-card]')).every(c => c.scrollWidth <= c.clientWidth + 1)`),
		"卡片不应横向溢出",
	);
}

async function openCards(t, viewport, options = {}) {
	let page;
	t.after(() => page?.close(ctx));
	const { plugin, update } = await fixture(t, options);
	page = await openPage(
		{
			plugins: [plugin, TEST_MODEL_PROVIDER],
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			as: owner,
			viewport,
			ownServer: "每个用例使用独立的工具和临时授权文件，断线测试还会停止服务端",
			idleMs: 30000,
		},
		ctx,
	);
	const { pi } = await thingsStore(page.server.host, ctx);
	return { page, update, pi };
}

test("私人会话用原生卡片展示工具结果和插件来信，撤权或断线后隐藏正文", async (t) => {
	const { page, update, pi } = await openCards(t, PHONE, { testTools: true });
	const { browser: b, server } = page;
	const { session, ask, entries } = await sessionWorker(
		{ server },
		[
			callAnswer(spawn, {}),
			callAnswer("codemode", {
				code: `await tools.${send}({}); await tools.${respond}({id:${JSON.stringify(mail.id)}, text:"旧工具参数"});`,
			}),
			"结束",
		],
		{ shared: false },
	);
	const state = { owner: page.as.person, session, allowed: true, finished: false };
	await update(state);
	await ask("测试任务与求助");
	await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length >= 3);
	// 逐条投递，避免忙碌中的模型把多个提醒合在一次回答里。展开按钮放在会话末尾，免受自动滚动干扰。
	for (const [index, ref] of [{ kind: "old" }, mail, task].entries()) {
		await deliver(server, session, ref, `demo-${index}`);
		await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === 4 + index);
	}
	await page.open(`/w/${pi}/${session}`);
	const wait = (selector) => b.wait(`document.querySelector(${JSON.stringify(selector)}) !== null`);
	const bodies = (selector) =>
		b.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(`${selector} [data-courier-body]`)}), el=>el.textContent)`);
	for (const row of [direct, received]) {
		await wait(`${row}[data-state=running]`);
		assert.deepEqual(await bodies(row), ["补充说明", "对端问题", original]);
	}
	for (const row of [nested, `${delivery} [data-courier-card=mail]`]) {
		await wait(`${row}[data-state=replied]`);
		assert.deepEqual(await bodies(row), ["对端回信", "求助原文"]);
	}
	await wait(`${delivery} [data-courier-card=unavailable]`);
	await wait(unlinked);
	assert.match(await b.text(unlinked), /没有关联信件|no link to the letter/);
	assert.doesNotMatch(await b.text(unlinked), /旧工具参数|旧工具输出|求助原文|对端回信/);
	assert.equal(await b.evaluate(`document.body.innerText.includes(${JSON.stringify(reminder)})`), false);
	assert.equal(await b.evaluate("!!window.courierInjected || !!document.querySelector('[data-courier-body] :is(img, a)')"), false);
	await fits(b);
	const toggle = `${received} button[aria-expanded]`;
	await wait(`${toggle}[aria-expanded=false]`);
	const collapsed = await b.box(received);
	await b.click(toggle);
	await wait(`${toggle}[aria-expanded=true]`);
	await b.wait(`document.querySelector(${JSON.stringify(received)}).getBoundingClientRect().height > ${collapsed.height} + 100`);
	await fits(b);
	state.finished = true;
	await update(state);
	for (const row of [direct, received]) {
		await wait(`${row}[data-state=result]`);
		assert.deepEqual(await bodies(row), ["对端结果", "补充说明", "对端问题", original]);
	}
	await wait(`${toggle}[aria-expanded=true]`);
	await b.size(DESKTOP);
	await fits(b);
	await b.reload();
	await wait(`${direct}[data-state=result]`);
	await wait(nested);
	await wait(unlinked);
	await wait(received);
	await wait(`${delivery} [data-courier-card=mail]`);
	await update({ ...state, allowed: false });
	await b.wait("document.querySelectorAll('[data-courier-card=unavailable]').length === 5");
	await assertHidden(b);
	await update(state);
	await b.wait("document.querySelectorAll('article[data-courier-card]').length === 4");
	await server.stop(ctx);
	await b.wait("document.querySelectorAll('[data-courier-card=offline]').length === 4");
	await assertHidden(b);
	await b.leave();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("执行条目只展示经授权的本轮请求，不从条目、模型提醒或其他轮次取正文", async (t) => {
	const { page, update, pi } = await openCards(t, DESKTOP);
	const { browser: b, server } = page;
	const { session, entries } = await sessionWorker({ server }, ["结束"], { shared: false });
	const state = { owner: page.as.person, session, allowed: true, finished: true };
	await update(state);
	// a、c 分别是派发和追问；b、d 是问题和结果，都不能作为请求展示。
	const refs = [
		{ task: task.id, round: "a", text: "旧条目中的正文" },
		{ task: task.id, round: "c" },
		{ task: task.id, round: "b" },
		{ task: task.id, round: "d" },
		{ task: task.id, round: "missing" },
		{ task: task.id },
	];
	for (const [index, ref] of refs.entries()) {
		await deliver(server, session, ref, `work-${index}`, WorkEntry.kind);
		await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === index + 1);
	}
	await page.open(`/w/${pi}/${session}`);
	const rows = `[data-transcript-entry="${WorkEntry.kind}"]`;
	const count = (kind, n) => b.wait(`document.querySelectorAll('${rows} [data-courier-card=${kind}]').length === ${n}`);
	await count("task", 2);
	await count("unavailable", refs.length - 2);
	const bodies = await b.evaluate(
		`Array.from(document.querySelectorAll('${rows}'), row => Array.from(row.querySelectorAll('[data-courier-body]'), el => el.textContent))`,
	);
	assert.deepEqual(bodies, [[original], ["补充说明"], [], [], [], []]);
	const visible = await b.evaluate("document.body.textContent");
	assert.ok(!visible.includes(reminder));
	assert.doesNotMatch(visible, /旧条目中的正文|对端问题|对端结果/);
	await update({ ...state, allowed: false });
	await count("unavailable", refs.length);
	assert.doesNotMatch(await b.evaluate("document.body.textContent"), /派发原文|补充说明|旧条目中的正文|模型专用的查信提醒/);
	await b.leave();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("构建产物的信使工具在脚本结束后保留卡片引用，旧信箱不从历史参数和输出推断引用", async (t) => {
	const { page, update, pi } = await openCards(t, DESKTOP);
	const { browser: b, server } = page;
	const legacy = Inbox.contract.version === 2;
	const calls = [
		["send", { key: "demo", kind: "help", to: "remote", text: "工具请求" }],
		["respond", { id: mail.id, action: "reply", text: "工具回信" }],
	];
	if (!legacy)
		calls.push(
			["spawn", { key: "task", to: "remote", title: "任务", text: "工具请求" }],
			["followup", { id: task.id, key: "more", after: "b", text: "工具追问" }],
			["stop", { id: task.id }],
		);
	const code = calls.map(([name, args]) => `await tools.${agentTool(Inbox.name, name)}(${JSON.stringify(args)});`).join("\n");
	const { session, ask, entries } = await sessionWorker({ server }, [callAnswer("codemode", { code }), "结束"], { shared: false });
	await update({ owner: page.as.person, session, allowed: true, finished: true });
	await ask("调用信使工具");
	const history = await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === 2);
	const result = history.find((e) => e.kind === "pi.tool-result")?.model?.[0];
	assert.ok(result && !result.isError, "信使脚本必须成功执行");
	await page.open(`/w/${pi}/${session}`);
	for (const [name] of calls) {
		const row = `[data-transcript-shown="${agentTool(Inbox.name, name)}"]`;
		const kind = legacy ? "unlinked" : name === "send" || name === "respond" ? "mail" : "task";
		await b.wait(`document.querySelector('${row} [data-courier-card="${kind}"]') !== null`);
		const text = await b.text(row);
		if (legacy) assert.match(text, /没有关联信件|no link to the letter/);
		else if (kind === "task") assert.ok(text.includes("对端结果") && text.includes(original));
		else assert.ok(text.includes("对端回信") && text.includes("求助原文"));
		assert.doesNotMatch(text, /工具请求|工具回信|工具追问|工具返回的旧信|初始任务/);
	}
	await fits(b);
	await b.leave();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("交接进度只用于会话条目，不扩展卡片查询和写入的第 1 版参数", () => {
	const update = { ...handoff, update: true };
	assert.deepEqual(cardRef(update), update);
	assert.deepEqual(cardRef(handoff), handoff);
	assert.ok(checkValue(CardRef, update));
	assert.equal(cardRef({ ...task, update: true }), undefined);
	assert.equal(cardRef({ ...update, text: "夹带正文" }), undefined);
});

test("交接只显示一张主卡，按确认顺序展示步骤，完成时收起，撤权后隐藏详情", async (t) => {
	const { page, update, pi } = await openCards(t, PHONE);
	const { browser: b, server } = page;
	const automatic = Inbox.contract.version >= 4;
	const start = agentTool(Inbox.name, automatic ? "handoff" : "send");
	const args = { key: "demo", to: "PC", text: "请求文字", checklist, ...(automatic ? {} : { kind: "handoff" }) };
	const release = { id: handoff.id, action: "release", text: "回应文字", checklist };
	const code = `await tools.${start}(${JSON.stringify(args)}); await tools.${respond}(${JSON.stringify(release)});`;
	const { session, ask, entries } = await sessionWorker({ server }, [callAnswer("codemode", { code }), "结束"], { shared: false });
	const state = { owner: page.as.person, session, allowed: true, finished: false };
	await update(state);
	await ask("发起交接");
	await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === 2);
	await deliver(server, session, { ...handoff, update: true }, "demo-update");
	await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === 3);
	await page.open(`/w/${pi}/${session}`);
	const main = `[data-transcript-shown="${start}"] [data-courier-card=mail]`;
	const wait = (selector) => b.wait(`document.querySelector('${selector}')?.checkVisibility()`);
	await wait(`${main}[data-state=ready]`);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-cancel]').length"), 0);
	await wait(`${delivery} [data-courier-card=handoffUpdate]`);
	await wait(`[data-transcript-shown="${respond}"] [data-courier-card=handoffUpdate]`);
	assert.equal(await b.evaluate("document.querySelectorAll('article[data-courier-card]').length"), 1);
	assert.match(await b.text(main), /发布交接/);
	assert.match(await b.text(main), /Mac → PC/);
	assert.match(await b.text(`${main} ol`), /Mac.*(已收到|Received).*(已就绪|Ready)/s);
	assert.doesNotMatch(await b.text(main), /交接第一行|完成初核|准备完毕/);
	const expand = async (name) => {
		const toggle = `${main} [data-courier-expand=${name}]`;
		await wait(toggle);
		// 主卡后面还有进度条目。展开时宿主会自动滚动，用按钮本身触发点击。
		await b.evaluate(`document.querySelector('${toggle}').click()`);
		assert.equal(await b.evaluate(`document.querySelector('${toggle}').getAttribute("aria-expanded")`), "true");
	};
	await expand("text");
	await expand("checklist");
	assert.match(await b.text(main), /交接第一行<img src=x>.*准备完毕.*完成初核.*等待放行/s);
	assert.equal(await b.evaluate(`document.querySelectorAll('${main} img').length`), 0);
	await fits(b);
	await update({ ...state, finished: true });
	await wait(`${main}[data-state=taken] [data-courier-expand=details][aria-expanded=false]`);
	assert.doesNotMatch(await b.text(main), /交接第一行|准备完毕|完成初核|接手完毕/);
	await expand("details");
	await expand("text");
	assert.match(await b.text(main), /已停写.*接手完毕/s);
	await update({ ...state, allowed: false });
	await b.wait("!document.querySelector('article[data-courier-card]')");
	assert.doesNotMatch(await b.evaluate("document.body.textContent"), /发布交接|交接第一行|接手完毕/);
	await b.leave();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});

test("发起卡片页内确认取消交接，提交失败可重试，Homes 确认后才显示已取消", async (t) => {
	const { page, update, pi } = await openCards(t, PHONE, { testCancel: true });
	const { browser: b, server } = page;
	const args = { key: "demo", to: "PC", text: "核对", checklist };
	const code = `await tools.${agentTool(Inbox.name, "handoff")}(${JSON.stringify(args)});`;
	const { session, ask, entries } = await sessionWorker({ server }, [callAnswer("codemode", { code }), "结束"], { shared: false });
	const state = { owner: page.as.person, session, allowed: true };
	await update({ ...state, refuse: true });
	await ask("请交接给 PC");
	await eventually(entries, (items) => items.filter((e) => e.kind === "pi.assistant").length === 2);
	await page.open(`/w/${pi}/${session}`);
	const wait = (selector) => b.wait(`document.querySelector('${selector}')?.checkVisibility()`);
	const click = async (selector) => {
		await wait(selector);
		await b.evaluate(`document.querySelector('${selector}').click()`);
	};
	const start = "[data-courier-cancel=ask]";
	const confirm = "[data-courier-cancel=confirm]";
	const main = "article[data-courier-card=mail]";
	await click(start);
	await wait(confirm);
	assert.match(await b.text(confirm), /Homes/);
	assert.equal(
		await b.evaluate("[...document.querySelectorAll('[role=dialog],dialog')].filter(el => el.checkVisibility()).length"),
		0,
	);
	await fits(b);
	await click(`${confirm} [data-homes-cancel]`);
	await wait(`${main}[data-state=ready]`);
	await click(start);
	await click(`${confirm} [data-homes-accept]`);
	await wait("[data-courier-cancel=failed]");
	await update(state);
	await click(start);
	await click(`${confirm} [data-homes-accept]`);
	await wait(`${main}[data-state=ready] [data-courier-cancel=pending]`);
	assert.doesNotMatch(await b.text(main), /已取消|Cancelled/i);
	await b.reload();
	await wait(`${main}[data-state=ready] [data-courier-cancel=pending]`);
	await update({ ...state, cancelled: true });
	await wait(`${main}[data-state=cancelled] [data-courier-expand=details]`);
	assert.equal(await b.evaluate("document.querySelectorAll('[data-courier-cancel]').length"), 0);
	await b.leave();
	assert.deepEqual(b.errors, []);
	assert.deepEqual(server.errors, []);
});
