import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { callsAnswer, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { checkCapsule } from "../packages/courier/capsule.ts";
import { Reports, WORK_NOTICES, WORK_TEXT_MAX, Work, WorkEntry } from "../packages/courier/work-contract.ts";
import { nativeSubagents } from "../packages/courier/work-switch.ts";
import { eventually, workWorld } from "./courier-worker-fixture.mjs";

const notice = ({ kind, text }) => ({ kind, text });
const ok = (text) => ({ kind: "result", text });
const requested = (w, count) =>
	eventually(
		() => w.requests(),
		(all) => all.length >= count,
	);

test("受限执行、幂等、逐轮追问和同名隔离", async (t) => {
	const w = await workWorld(t);
	const calls = callsAnswer([
		{ tool: "bash", args: { command: "echo no" } },
		{ tool: "codemode", args: { code: "return 1" } },
	]);
	const a = await w.container("A", [calls, "甲一", "甲二", "甲三"]);
	const b = await w.container("B", ["乙一"]);
	assert.deepEqual(await Promise.all([w.submit(a, "A"), w.submit(b, "B")]), [{ state: "accepted" }, { state: "accepted" }]);
	assert.deepEqual(await w.results("A"), { r1: ok("甲一") });
	assert.deepEqual(await w.results("B"), { r1: ok("乙一") });

	const before = (await w.requests()).length;
	assert.deepEqual(await w.submit(a, "A"), { state: "known" });
	assert.deepEqual(await w.submit(a, "A", "r1", "改写"), { state: "rejected" });
	assert.deepEqual(await w.submit(a, "B"), { state: "rejected" });
	assert.equal((await w.requests()).length, before);

	// 前一轮运行时提交两次追问，每轮各有一个回答。
	await w.submit(a, "A", "r2", "[hold:go] 追问二");
	await requested(w, before + 1);
	await w.submit(a, "A", "r3", "追问三");
	assert.equal(await w.inspect(a, "A"), "active");
	await w.release("go");
	assert.deepEqual(await w.results("A", 3), { r1: ok("甲一"), r2: ok("甲二"), r3: ok("甲三") });
	await eventually(async () => (await w.inspect(a, "A")) === "done");
	assert.equal(await w.inspect(a, "不存在"), "unknown");

	// 登记为原生子代理且名单为空。模型没有工具，调用不存在的工具只得到错误。
	const unit = await w.unit(a);
	assert.equal(unit.name, "同名任务");
	assert.deepEqual(unit.tools, []);
	const entries = await w.entries(a, unit.conversation);
	const refused = entries.filter(({ kind }) => kind === "pi.tool-result");
	assert.equal(refused.length, 2);
	assert.ok(refused.every(({ model }) => model[0].isError));
	const sent = entries.filter(({ kind }) => kind === WorkEntry.kind);
	assert.deepEqual(
		sent.map(({ data }) => [data.author.kind, data.drawn]),
		["r1", "r2", "r3"].map((round) => ["plugin", { task: "A", round }]),
	);
	const texts = ["请给出结论", "[hold:go] 追问二", "追问三"];
	for (const { data } of sent) assert.ok(texts.every((text) => !JSON.stringify(data).includes(text)));
	// 主对话从未运行，模型请求不含本机说明和工具。
	assert.deepEqual(
		(await w.entries(a, ROOT_CONVERSATION)).filter(({ kind }) => kind !== "pi.system"),
		[],
	);
	const all = await w.requests();
	// 从模型实际收到的请求核对原文：每轮一条输入，末段是固定说明加完整原文。
	const last = all.findLast((messages) => JSON.stringify(messages).includes("甲二"));
	assert.deepEqual(
		last.filter(({ role }) => role === "user").map(({ content }) => content.at(-1).text.split("任务：\n").slice(1)),
		texts.map((text) => [text]),
	);
	assert.ok(!JSON.stringify(all).includes(w.MARK) && !JSON.stringify(all).includes("AGENTS.md"));
	assert.ok(all.every((messages) => messages.every((message) => !message.toolsAdded?.length)));
});

test("在正式的任务容器中执行，执行后仍通过隔离检查", async (t) => {
	const w = await workWorld(t);
	const a = await w.capsule("A", ["第一轮", "第二轮"]);
	const check = () => w.root((r) => checkCapsule(r, a));
	assert.deepEqual(await w.submit(a, "A", "r1", "[hold:go]"), { state: "accepted" });
	await requested(w, 1);
	assert.equal(await check(), true);
	await w.release("go");
	assert.deepEqual(await w.results("A"), { r1: ok("第一轮") });
	await w.submit(a, "A", "r2", "追问");
	assert.deepEqual((await w.results("A", 2)).r2, ok("第二轮"));
	assert.equal(await check(), true);
	assert.ok(!JSON.stringify(await w.requests()).includes(w.MARK));
});

test("不接受普通会话和其他调用者", async (t) => {
	const w = await workWorld(t);
	const plain = await w.container("plain", ["不应执行"], { quiet: false });
	assert.deepEqual(await w.submit(plain, "plain"), { state: "rejected" });
	assert.equal(await w.inspect(plain, "plain"), "unknown");
	assert.equal(await w.unit(plain), undefined);
	await assert.rejects(w.asOwner(async (r) => (await r.get(Work, { session: plain })).inspect({ task: "plain" }, r)));
	await assert.rejects(w.asOwner(async (r) => (await r.get(Reports, { session: plain })).lease({ task: "plain", round: "r1" }, r)));
	assert.deepEqual(await w.requests(), []);

	// 原生开关在容器的上级工作区读取。开关对象由服务端启动后建立，没有时读取结果为 false，因此先等它出现。
	const [{ thing }] = await eventually(
		() => w.things(w.pi, SubagentToolsKind),
		(rows) => rows.length > 0,
	);
	const native = () => w.root((r) => nativeSubagents(r, w.pi));
	assert.equal(await native(), true);
	await w.asOwner(async (r) =>
		withTicks(await r.get(SubagentToolsKind.contract, { workspace: w.pi, thing }), "edit").set({ enabled: false }, r),
	);
	assert.equal(await native(), false);
	// 容器隐藏了上级内容，在容器处读取不能说明原生开关的状态。
	const quiet = await w.container("quiet", ["不应执行"]);
	assert.equal(await w.root((r) => nativeSubagents(r, quiet)), false);
});

test("失败和拒绝只回传固定文案", async (t) => {
	const textMax = 9000;
	const w = await workWorld(t, { textMax });
	const tooLong = { ...WORK_NOTICES.tooLong, text: WORK_NOTICES.tooLong.text.replace(String(WORK_TEXT_MAX), String(textMax)) };
	const cases = {
		// 参数不是 JSON，测试模型因此报错。
		error: [["\u0001call bash {C:\\\\private"], {}, WORK_NOTICES.modelError],
		none: [["不应执行"], { model: null }, WORK_NOTICES.noModel],
		denied: [["不应执行"], { allowed: false }, WORK_NOTICES.unauthorized],
		long: [["长".repeat(textMax + 1)], {}, tooLong],
		empty: [[" "], {}, WORK_NOTICES.empty],
	};
	for (const [task, [script, options, expected]] of Object.entries(cases)) {
		const session = await w.container(task, script, options);
		await w.submit(session, task);
		assert.deepEqual(await w.results(task), { r1: notice(expected) }, task);
		// 未获授权时不登记子代理。
		if (task === "denied") assert.equal(await w.unit(session), undefined);
	}
	const full = await w.container("full", ["满".repeat(textMax)]);
	await w.submit(full, "full");
	assert.equal((await w.results("full")).r1.text.length, textMax);
});

test("停止、运行中撤销授权和超时", async (t) => {
	const w = await workWorld(t, { limit: 2500 });
	const a = await w.container("A", ["不应出现"]);
	await w.submit(a, "A", "r1", "[hold:never]");
	await requested(w, 1);
	await w.submit(a, "A", "r2", "排队");
	await w.work(a, "stop", { task: "A" });
	assert.deepEqual(await w.results("A", 2), { r1: notice(WORK_NOTICES.stopped), r2: notice(WORK_NOTICES.stopped) });
	assert.deepEqual(await w.submit(a, "A", "r3"), { state: "rejected" });
	await eventually(async () => (await w.inspect(a, "A")) === "stopped");
	assert.equal((await w.requests()).length, 1);

	const b = await w.container("B", ["不应出现"]);
	await w.submit(b, "B", "r1", "[hold:never]");
	await requested(w, 2);
	await w.sink("bind", { task: "B", session: b, allowed: false });
	assert.deepEqual(await w.results("B"), { r1: notice(WORK_NOTICES.unauthorized) });

	const c = await w.container("C", ["不应出现"]);
	await w.submit(c, "C", "r1", "[hold:never]");
	assert.deepEqual(await w.results("C"), { r1: notice(WORK_NOTICES.timeout) });
	// 运行已中断，不再等待模型。
	await eventually(async () => (await w.inspect(c, "C")) === "done");
	assert.equal((await w.requests()).length, 3);
	const { conversation } = await w.unit(c);
	assert.ok(!JSON.stringify(await w.entries(c, conversation)).includes("不应出现"));
});

test("会话被人改动后不送出结果", async (t) => {
	const w = await workWorld(t);
	const changes = {
		插话: (session, { conversation }) =>
			w.talk(session, conversation, "send", (talk, r) =>
				talk.submit({ parts: ["插话"], whenBusy: "steer", requestId: uuidv7() }, r),
			),
		显示上级内容: (session) => w.place(session, "hide", (here, r) => here.setShowsThings({ shown: true }, r)),
		加入说明: (session) => w.make(InstructionsKind, session, "说明", { text: "新的说明" }),
		归档执行单元: (session, { conversation }) =>
			w.agent(session, (agent, r) => withTicks(agent, "archive").archiveAgent({ conversation, archived: true }, r)),
		更换模型: (session, { conversation, model }) =>
			w.agent(session, (agent, r) =>
				withTicks(agent, "configure").setModel({ conversation, model: { ...model, model: "faux-thinking" } }, r),
			),
	};
	let count = 0;
	for (const [name, change] of Object.entries(changes)) {
		const session = await w.container(name, ["不应送出", "不应送出"]);
		const hold = `change-${++count}`;
		const before = (await w.requests()).length;
		await w.submit(session, name, "r1", `[hold:${hold}]`);
		await requested(w, before + 1);
		await change(session, await w.unit(session));
		// 归档会中断运行，其余改动由定时复查发现。插话要等模型读到才算。
		if (name === "插话") await w.release(hold);
		const { r1 } = await w.results(name);
		assert.ok(r1.kind === "refused" || (name === "归档执行单元" && r1.kind === "stopped"), `${name}：${JSON.stringify(r1)}`);
		assert.deepEqual(await w.submit(session, name, "r2"), { state: "rejected" }, name);
	}
});

test("有人在接收设备上停止", async (t) => {
	const w = await workWorld(t);
	const a = await w.container("A", ["不应出现"]);
	await w.submit(a, "A", "r1", "[hold:never]");
	await requested(w, 1);
	const { conversation } = await w.unit(a);
	await w.talk(a, conversation, "stop", (talk, r) => talk.abort(r));
	assert.deepEqual(await w.results("A"), { r1: notice(WORK_NOTICES.stopped) });
	assert.deepEqual(await w.submit(a, "A", "r2"), { state: "rejected" });
});

test("服务端重启后继续，回传失败和确认丢失不重复", async (t) => {
	const w = await workWorld(t, { expectErrors: true });
	const a = await w.container("A", ["重启后完成"]);
	await w.submit(a, "A", "r1", "[hold:go]");
	await requested(w, 1);
	await w.restart();
	// 不打开会话，也不调用 Work，由宿主的启动流程恢复。
	await requested(w, 2);
	await w.sink("fault", { kind: "down", times: 2, skip: 0 });
	await w.release("go");
	assert.deepEqual(await w.results("A"), { r1: ok("重启后完成") });
	assert.equal((await w.sink("counts")).reports, 3);

	const b = await w.container("B", ["确认丢失"]);
	await w.sink("fault", { kind: "lost-ack", times: 1, skip: 0 });
	await w.submit(b, "B");
	await eventually(async () => (await w.inspect(b, "B")) === "done");
	assert.equal((await w.sink("counts")).reports, 5);
	assert.deepEqual(await w.results("B"), { r1: ok("确认丢失") });
	await wait(100);
	const { conversation } = await w.unit(a);
	assert.equal((await w.entries(a, conversation)).filter(({ kind }) => kind === WorkEntry.kind).length, 1);
});
