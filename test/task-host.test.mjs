import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withTicks } from "@earendil-works/pi-roam/v1";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { owner, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { configureHub } from "../packages/core/hub.ts";
import { reasons, TaskHost } from "../packages/courier/task-host.ts";
import { permitted, TaskDesk } from "../packages/courier/task-host-runtime.ts";
import { WORK_NOTICES } from "../packages/courier/work-contract.ts";
import { nativeSubagents } from "../packages/courier/work-switch.ts";
import { startHomesServer } from "./homes-roam.mjs";
import { ctx, eventually } from "./roam.mjs";

const minute = 60_000;

/** 内存账本和执行端。账本只保留调度用到的规则，执行端按任务记录收到的调用。 */
function setup(t, { enabled = true } = {}) {
	const db = new DatabaseSync(":memory:");
	const state = { now: 1_000_000, enabled, offline: false, suspended: 0, isolated: true, confirm: true, allowed: true };
	const rounds = new Map();
	const notices = [];
	const reports = [];
	const calls = [];
	const waiting = ({ request }) => !reports.some((r) => r.request === request && r.kind !== "running");
	const book = {
		suspend() {
			state.suspended++;
			for (const item of rounds.values()) item.cancel = true;
		},
		bind(id, session) {
			const taken = [...rounds.values()].some((item) => item.session === session && item.id !== id);
			const mine = [...rounds.values()].filter((item) => item.id === id);
			if (taken || mine.some((item) => item.cancel || item.session)) return false;
			for (const item of mine) item.session = session;
			return true;
		},
		work: () =>
			[...rounds.values()]
				.filter((item) => waiting(item) && (item.cancel || item.started || !state.offline))
				.map((item) => ({ ...item, fresh: !state.offline })),
		valid: (id, request) => {
			const item = rounds.get(request);
			return item?.id === id && !item.cancel && waiting(item);
		},
		report(id, request, kind, text) {
			if (kind === "running") Object.assign(rounds.get(request), { started: true, confirmed: state.confirm });
			else assert.ok(waiting({ request }), "每轮只能有一个结论");
			reports.push({ id, request, kind, text });
		},
		notices: () => notices.filter((n) => !n.done),
		noticed: (event) => {
			notices.find((n) => n.event === event).done = true;
		},
	};
	const executor = {
		create: async () => {
			calls.push("create");
			return randomUUID();
		},
		allowed: async () => state.allowed,
		check: async () => state.isolated,
		show: async (_session, task) => void calls.push(`show ${task}`),
		submit: async (_session, { round }) => {
			calls.push(`submit ${round}`);
			return "accepted";
		},
		stop: async (_session, task) => void calls.push(`stop ${task}`),
		inspect: async (_session, task) => {
			calls.push(`inspect ${task}`);
			return "active";
		},
		notify: async ({ event }) => {
			calls.push(`notify ${event}`);
			return "sent";
		},
	};
	const open = () =>
		new TaskHost(
			book,
			db,
			executor,
			() => state.enabled,
			() => state.now,
		);
	const node = {
		host: open(),
		state,
		rounds,
		notices,
		reports,
		calls,
		book,
		executor,
		add(id, request = id, values = {}) {
			const item = {
				id,
				request,
				from: "desk",
				title: "演示",
				text: "演示任务",
				expires: state.now + 24 * 60 * minute,
				cancel: false,
				started: false,
				confirmed: false,
				...values,
			};
			rounds.set(request, item);
			return item;
		},
		async tick(ms = 0) {
			state.now += ms;
			// 先报告开始执行，确认后再提交。
			for (let i = 0; i < 2; i++) {
				node.host.wake();
				await node.host.idle();
			}
		},
		async restart() {
			await node.host.close();
			node.host = open();
		},
		kinds: (request) => reports.filter((r) => r.request === request).map((r) => r.kind),
		count: (prefix) => calls.filter((call) => call.startsWith(prefix)).length,
	};
	t.after(async () => {
		await node.host.close();
		db.close();
	});
	return node;
}

test("先绑定再提交，同时最多两项，完成后依次继续，重启不重复执行", async (t) => {
	const node = setup(t);
	for (const id of ["a", "b", "c"]) node.add(id);
	await node.tick();
	assert.deepEqual([node.count("create"), node.count("submit")], [2, 2]);
	assert.deepEqual([node.kinds("a"), node.kinds("b"), node.kinds("c")], [["running"], ["running"], []]);
	assert.ok(node.calls.indexOf("show a") < node.calls.indexOf("submit a"));
	await node.restart();
	await node.tick();
	assert.deepEqual([node.count("create"), node.count("submit")], [2, 2]);
	const { session } = node.rounds.get("a");
	assert.equal(await node.host.lease(session, "a", "a"), true);
	await node.host.report(session, { task: "a", round: "a", kind: "result", text: "完成" });
	await node.host.idle();
	assert.deepEqual(node.kinds("a"), ["running", "result"]);
	await node.tick();
	assert.equal(node.count("submit c"), 1);
	// 重复回报不产生第二个结论，也不能改写。
	await node.host.report(session, { task: "a", round: "a", kind: "failed", text: "改写" });
	assert.deepEqual(node.kinds("a"), ["running", "result"]);
	assert.equal(await node.host.lease(session, "a", "a"), false);
	// 追问沿用原会话。
	node.add("a", "a2", { session });
	node.reports.push({ request: "b", kind: "result" });
	await node.tick();
	assert.deepEqual([node.count("create"), node.count("submit a2"), node.rounds.get("a2").session], [3, 1, session]);
});

test("只接受执行过该轮的会话回传，其他会话和未开始的轮次一律拒绝", async (t) => {
	const node = setup(t);
	node.add("a");
	node.add("b");
	await node.tick();
	const [a, b] = ["a", "b"].map((id) => node.rounds.get(id).session);
	node.add("c");
	const body = { kind: "result", text: "冒充" };
	await assert.rejects(node.host.report(b, { task: "a", round: "a", ...body }), { code: "forbidden" });
	await assert.rejects(node.host.report(a, { task: "a", round: "不存在", ...body }), { code: "forbidden" });
	await assert.rejects(node.host.report(a, { task: "c", round: "c", ...body }), { code: "forbidden" });
	assert.equal(await node.host.lease(b, "a", "a"), false);
	// 轮次属于该会话，但任务编号不符。
	await node.host.report(a, { task: "b", round: "a", ...body });
	assert.equal(
		node.reports.some((r) => r.text === "冒充"),
		false,
	);
});

test("凭据、超长和空结果不出站，失败原因换成固定文字", async (t) => {
	const node = setup(t);
	const cases = [
		["result", "password: hunter2", "refused", reasons.secretOutput],
		["result", "x".repeat(24_001), "failed", reasons.tooLong],
		["result", " \n", "failed", reasons.empty],
		["failed", WORK_NOTICES.modelError.text, "failed", WORK_NOTICES.modelError.text],
		["refused", WORK_NOTICES.changed.text, "refused", WORK_NOTICES.changed.text],
	];
	for (const [i, [kind, text, outcome, reason]] of cases.entries()) {
		const id = `t${i}`;
		node.add(id);
		await node.tick();
		await node.host.report(node.rounds.get(id).session, { task: id, round: id, kind, text });
		await node.host.idle();
		assert.deepEqual(node.reports.at(-1), { id, request: id, kind: outcome, text: reason });
	}
	node.add("in", "in", { text: "token: abcdef" });
	await node.tick();
	assert.deepEqual(node.reports.at(-1), { id: "in", request: "in", kind: "refused", text: reasons.secretInput });
	assert.equal(node.count("create"), cases.length);
});

test("固定文案之外的说明和提问不送出，也不让任务卡住", async (t) => {
	const node = setup(t);
	const { session } = node.add("a");
	await node.tick();
	const from = session ?? node.rounds.get("a").session;
	for (const [kind, text] of [
		["failed", "Error at C:\\私密路径"],
		["refused", WORK_NOTICES.timeout.text],
		["question", "需要什么资料？"],
	])
		await assert.rejects(node.host.report(from, { task: "a", round: "a", kind, text }), { code: "forbidden" });
	assert.deepEqual(node.kinds("a"), ["running"]);
	node.executor.inspect = async () => "done";
	await node.tick(minute);
	assert.deepEqual(node.reports.at(-1), { id: "a", request: "a", kind: "failed", text: reasons.lost });
});

test("服务端接受开始执行的报告后才提交；等待期间占用名额，断线、取消和重启都不会提前提交", async (t) => {
	const node = setup(t);
	node.state.confirm = false;
	for (const id of ["a", "b", "c"]) node.add(id);
	await node.tick();
	await node.tick(minute);
	assert.deepEqual([node.kinds("a"), node.kinds("b"), node.kinds("c")], [["running"], ["running"], []]);
	assert.deepEqual([node.count("create"), node.count("submit"), node.count("inspect")], [2, 0, 0]);
	const [a, b] = ["a", "b"].map((id) => node.rounds.get(id));
	assert.equal(await node.host.lease(a.session, "a", "a"), false);
	await assert.rejects(node.host.report(a.session, { task: "a", round: "a", kind: "result", text: "抢先" }), { code: "forbidden" });
	// 已确认，但断线后无法得知是否又被撤销。
	a.confirmed = true;
	node.state.offline = true;
	await node.restart();
	await node.tick(minute);
	assert.equal(node.count("submit"), 0);
	// 等待确认时被拒绝或过期，直接收尾并让出名额。
	b.cancel = true;
	node.state.offline = false;
	await node.tick(minute);
	assert.deepEqual([node.count("submit a"), node.count("submit b"), node.kinds("b")], [1, 0, ["running", "stopped"]]);
	assert.deepEqual(node.kinds("c"), ["running"]);
	// 已提交的一轮断线后仍可继续，不重复提交。
	node.state.offline = true;
	await node.restart();
	await node.tick(minute);
	assert.deepEqual([node.count("submit a"), await node.host.lease(a.session, "a", "a")], [1, true]);
	await node.host.report(a.session, { task: "a", round: "a", kind: "result", text: "完成" });
	assert.deepEqual(node.kinds("a"), ["running", "result"]);
	// 本机记录被恢复为未确认时，不续租也不接受结果。
	node.state.offline = false;
	node.rounds.get("c").confirmed = true;
	await node.tick();
	node.rounds.get("c").confirmed = false;
	const { session } = node.rounds.get("c");
	assert.equal(await node.host.lease(session, "c", "c"), false);
	await node.host.report(session, { task: "c", round: "c", kind: "result", text: "未确认" });
	assert.deepEqual(node.kinds("c"), ["running"]);
});

test("核对和提交之间授权失效时不提交", async (t) => {
	const node = setup(t);
	const item = node.add("a");
	let checks = 0;
	node.executor.check = async () => {
		if (++checks === 2) item.cancel = true;
		return true;
	};
	await node.tick();
	await node.tick(minute);
	assert.deepEqual([node.count("submit"), node.kinds("a")], [0, ["running", "stopped"]]);
});

test("上一轮的 done 不代表本轮结束；任务失败后拒绝后续轮次", async (t) => {
	const node = setup(t);
	const { session } = node.add("a", "a", { session: randomUUID() });
	await node.tick();
	await node.host.report(session, { task: "a", round: "a", kind: "result", text: "第一轮" });
	node.add("a", "a2", { session });
	const { submit } = node.executor;
	node.executor.submit = async () => {
		throw new Error("进程无响应");
	};
	node.executor.inspect = async () => "done";
	await node.tick();
	node.executor.submit = submit;
	await node.tick(minute);
	assert.deepEqual([node.kinds("a2"), node.count("submit a2")], [["running"], 1]);
	// 本轮已登记，仍显示 done 却没有结论。
	await node.tick(minute);
	assert.deepEqual(node.reports.at(-1), { id: "a", request: "a2", kind: "failed", text: reasons.lost });
	node.add("a", "a3", { session });
	await node.restart();
	await node.tick(minute);
	assert.deepEqual([node.kinds("a3"), node.count("submit a3")], [["refused"], 0]);
});

test("取消后先停止再回报，停止失败时重试，迟到的结果不写入", async (t) => {
	const node = setup(t);
	const item = node.add("a");
	await node.tick();
	item.cancel = true;
	const { stop } = node.executor;
	node.executor.stop = async () => {
		throw new Error("会话暂时无响应");
	};
	await node.tick();
	assert.deepEqual(node.kinds("a"), ["running"]);
	assert.equal(await node.host.lease(item.session, "a", "a"), false);
	await node.host.report(item.session, { task: "a", round: "a", kind: "result", text: "迟到" });
	assert.deepEqual(node.kinds("a"), ["running"]);
	node.executor.stop = stop;
	await node.restart();
	await node.tick();
	assert.deepEqual(node.kinds("a"), ["running", "stopped"]);
	assert.equal(node.count("stop a"), 1);
	// 未绑定会话的取消项由账本处理，不建立会话。
	node.add("b", "b", { cancel: true });
	await node.tick();
	assert.deepEqual([node.count("create"), node.kinds("b")], [1, []]);
});

test("结果在送出前被账本撤回时只补报停止，不重新执行", async (t) => {
	const node = setup(t);
	const item = node.add("a");
	await node.tick();
	await node.host.report(item.session, { task: "a", round: "a", kind: "result", text: "未送出" });
	node.reports.pop();
	item.cancel = true;
	await node.tick();
	await node.tick(minute);
	assert.deepEqual([node.kinds("a"), node.count("submit")], [["running", "stopped"], 1]);
});

test("运行满 10 分钟停止，重启不重新计时，停止时的回报不改变结论", async (t) => {
	const node = setup(t);
	const item = node.add("a");
	await node.tick();
	await node.tick(6 * minute);
	await node.restart();
	node.executor.stop = async () => {
		await node.host.report(item.session, { task: "a", round: "a", kind: "stopped", text: "已中断" });
	};
	await node.tick(3 * minute);
	assert.deepEqual(node.kinds("a"), ["running"]);
	await node.tick(minute);
	assert.deepEqual(node.reports.at(-1), { id: "a", request: "a", kind: "failed", text: reasons.timeout });
});

test("会话隔离失效时停止执行，不回传结果", async (t) => {
	const node = setup(t);
	const a = node.add("a");
	const b = node.add("b");
	await node.tick();
	node.state.isolated = false;
	assert.equal(await node.host.lease(a.session, "a", "a"), false);
	await node.host.report(a.session, { task: "a", round: "a", kind: "result", text: "混入的内容" });
	await node.tick(minute);
	assert.deepEqual(
		node.reports.slice(2).sort((x, y) => x.id.localeCompare(y.id)),
		["a", "b"].map((id) => ({ id, request: id, kind: "failed", text: reasons.changed })),
	);
	assert.deepEqual([node.count("stop a"), node.count("stop b"), b.cancel], [1, 1, false]);
});

test("断线不影响已提交的一轮；核对失败时 lease 抛错等待重试，不当作撤权", async (t) => {
	const node = setup(t);
	const item = node.add("a");
	await node.tick();
	const { session } = item;
	node.state.offline = true;
	assert.equal(await node.host.lease(session, "a", "a"), true);
	const { check } = node.executor;
	node.executor.check = async () => {
		throw new Error("读取超时");
	};
	await assert.rejects(node.host.lease(session, "a", "a"), /读取超时/);
	node.executor.check = check;
	assert.equal(await node.host.lease(session, "a", "a"), true);
	await node.host.report(session, { task: "a", round: "a", kind: "result", text: "完成" });
	assert.deepEqual(node.kinds("a"), ["running", "result"]);
});

test("进程丢失登记时重新提交，建会话反复失败后拒绝", async (t) => {
	const node = setup(t);
	node.add("a");
	node.executor.submit = async () => {
		node.calls.push("lost");
		throw new Error("进程被终止");
	};
	await node.tick();
	assert.deepEqual(node.kinds("a"), ["running"]);
	node.executor.inspect = async () => "unknown";
	node.executor.submit = async () => {
		node.calls.push("submit again");
		return "known";
	};
	await node.tick(minute);
	assert.deepEqual([node.count("create"), node.count("submit again"), node.kinds("a")], [1, 1, ["running"]]);

	node.add("b");
	node.executor.create = async () => {
		node.calls.push("no session");
		throw new Error("没有可用模型");
	};
	for (let i = 0; i < 6; i++) await node.tick(minute);
	assert.equal(node.count("no session"), 3);
	assert.deepEqual(node.reports.at(-1), { id: "b", request: "b", kind: "refused", text: reasons.unavailable });

	// 会话已建立但进程拒绝登记。
	node.add("c", "c", { session: randomUUID() });
	node.executor.submit = async () => "rejected";
	await node.tick();
	assert.deepEqual(node.reports.at(-1), { id: "c", request: "c", kind: "refused", text: reasons.refused });
});

test("本机明确不允许执行时立即拒绝：不建会话、不提交，重新允许后也不补跑", async (t) => {
	const node = setup(t);
	const { session } = node.add("a", "a", { session: randomUUID() });
	await node.tick();
	await node.host.report(session, { task: "a", round: "a", kind: "result", text: "第一轮" });
	const before = [...node.calls];
	node.state.allowed = false;
	node.add("b");
	node.add("a", "a2", { session });
	await node.tick();
	assert.deepEqual(node.calls, before);
	for (const [id, request] of [
		["b", "b"],
		["a", "a2"],
	])
		assert.deepEqual(
			node.reports.filter((r) => r.request === request),
			[{ id, request, kind: "refused", text: reasons.refused }],
		);
	node.state.allowed = true;
	await node.restart();
	await node.tick(minute);
	assert.deepEqual(node.calls, before);
});

test("建会话期间关闭开关时立即拒绝，不报告开始执行", async (t) => {
	const node = setup(t);
	node.add("a");
	node.executor.check = async () => {
		node.state.allowed = false;
		return false;
	};
	await node.tick();
	assert.deepEqual([node.count("create"), node.count("submit")], [1, 0]);
	assert.deepEqual(node.reports, [{ id: "a", request: "a", kind: "refused", text: reasons.refused }]);
});

test("暂时无法核对是否允许时退避重试，恢复后照常执行，连续三次失败才拒绝", async (t) => {
	const node = setup(t);
	const { allowed } = node.executor;
	let tries = 0;
	node.executor.allowed = async () => {
		tries++;
		throw new Error("读取超时");
	};
	node.add("a");
	await node.tick();
	// 未到重试时间。
	await node.tick();
	assert.deepEqual([tries, node.reports, node.count("create")], [1, [], 0]);
	await node.tick(minute);
	assert.deepEqual([tries, node.reports], [2, []]);
	node.executor.allowed = allowed;
	await node.tick(minute);
	assert.deepEqual([node.kinds("a"), node.count("submit a")], [["running"], 1]);

	tries = 0;
	node.executor.allowed = async () => {
		tries++;
		throw new Error("读取超时");
	};
	node.add("b");
	for (let i = 0; i < 6; i++) await node.tick(minute);
	assert.deepEqual([tries, node.count("create")], [3, 1]);
	assert.deepEqual(
		node.reports.filter((r) => r.request === "b"),
		[{ id: "b", request: "b", kind: "refused", text: reasons.unavailable }],
	);
});

test("开关关闭时明确返回不允许，开关对象不存在时抛错", async (t) => {
	const skipped = process.platform === "win32" ? ["ssh"] : [];
	const start = async (leaveOut) => {
		const server = await testServer({ leaveOut }, ctx);
		t.after(() => server.close(ctx));
		return { server, ask: () => server.host.root((root) => permitted(root, nativeSubagents), ctx) };
	};
	const { server, ask } = await start(skipped);
	// 实例刚启动时，开关对象可能还未建立。
	assert.equal(
		await eventually(
			() => ask().catch(() => undefined),
			(value) => value !== undefined,
		),
		true,
	);
	const store = await thingsStore(server.host, ctx);
	const { thing } = (await store.placesIn(store.pi, ctx)).find(({ kind }) => kind === SubagentToolsKind.name);
	const client = await server.client(await owner(server, ctx), ctx);
	await client.root(
		async (root) =>
			withTicks(await root.get(SubagentToolsKind.contract, { workspace: store.pi, thing }), "edit").set({ enabled: false }, root),
		ctx,
	);
	assert.equal(await ask(), false);
	await assert.rejects((await start([...skipped, "subagents"])).ask(), /暂时无法读取/);
});

test("停用时撤销授权并停止任务，重新启用不补跑；建会话期间撤权则不提交", async (t) => {
	const node = setup(t);
	node.add("a");
	await node.tick();
	node.add("b");
	const { create } = node.executor;
	node.executor.create = async () => {
		const session = await create();
		node.state.enabled = false;
		return session;
	};
	await node.tick();
	await node.tick();
	assert.ok(node.state.suspended > 0);
	assert.deepEqual([node.kinds("a"), node.count("submit b"), node.rounds.get("b").session], [["running", "stopped"], 0, undefined]);
	node.state.enabled = true;
	await node.tick(minute);
	assert.equal(node.count("submit"), 1);
});

test("通知按会话依次投递，一个会话失败不阻挡其他会话，只在送达后标记", async (t) => {
	const node = setup(t);
	const notice = (event, session) => ({ id: "desk/x", request: "desk/x", session, event, kind: "result" });
	node.notices.push(notice("e1", "s1"), notice("e2", "s2"), notice("e3", "s1"));
	const { notify } = node.executor;
	node.executor.notify = async (n) => {
		if (n.session === "s1") throw new Error("会话已归档");
		return notify(n);
	};
	await node.tick();
	assert.deepEqual([node.calls, !!node.host.problem], [["notify e2"], true]);
	await node.tick();
	assert.deepEqual(node.calls, ["notify e2"]);
	node.executor.notify = notify;
	await node.tick(minute);
	assert.deepEqual([node.calls, node.host.problem], [["notify e2", "notify e1", "notify e3"], ""]);
	await node.tick(minute);
	assert.equal(node.calls.length, 3);
	// 设置已变更，本次未投递。
	node.notices.push(notice("e4", "s1"));
	node.executor.notify = async () => "disabled";
	await node.tick();
	assert.equal(node.notices.at(-1).done, undefined);
});

test("发起会话归档时定时复查，恢复后补投一次；删除后不再重试；暂时故障仍报告", async (t) => {
	const node = setup(t);
	const notice = (event, session) => ({ id: "desk/x", request: "desk/x", session, event, kind: "result" });
	node.notices.push(notice("e1", "s1"), notice("e2", "s1"), notice("e3", "s2"), notice("e4", "s3"));
	const now = { s1: "error", s2: "deleted", s3: "sent" };
	const asked = [];
	node.executor.notify = async ({ event, session }) => {
		asked.push(event);
		if (now[session] === "error") throw new Error("会话无响应");
		return now[session];
	};
	const take = () => asked.splice(0);
	await node.tick();
	assert.deepEqual([take(), !!node.host.problem], [["e1", "e3", "e4"], true]);
	// 归档后警告消失，间隔未到不复查，也不标记为已通知。
	now.s1 = "paused";
	await node.tick(minute);
	assert.deepEqual([take(), node.host.problem], [["e1"], ""]);
	await node.tick(20_000);
	assert.deepEqual(take(), []);
	await node.tick(10_000);
	assert.deepEqual(take(), ["e1"]);
	assert.deepEqual(
		node.notices.filter((n) => n.done).map((n) => n.event),
		["e4"],
	);
	now.s1 = "sent";
	await node.tick(30_000);
	await node.tick(minute);
	assert.deepEqual([take(), node.host.problem], [["e1", "e2"], ""]);
	// 重启后只确认一次会话仍不存在。
	await node.restart();
	await node.tick(minute);
	await node.tick(60 * minute);
	assert.deepEqual([take(), node.host.problem, node.notices.find((n) => n.event === "e3").done], [["e3"], "", undefined]);
});

test("手动同步清除任务通道的拒收提示，保留队列和暂停状态；服务不支持任务时不发起请求", async (t) => {
	const homes = await startHomesServer(t);
	const dir = await mkdtemp(join(tmpdir(), "task-desk-"));
	configureHub(dir, { url: homes.url, device: "desk", token: homes.register("desk") });
	let supported = true;
	const options = {
		mail: { supportsTasks: () => supported },
		dir,
		host: {},
		enabled: () => true,
		native: async () => true,
		ctx,
	};
	let desk = new TaskDesk(options);
	const db = new DatabaseSync(join(dir, "tasks.sqlite"));
	t.after(async () => {
		db.close();
		await desk.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	const ready = () => eventually(() => desk.book?.access(true, []).supported);
	const count = (sql) => Number(db.prepare(`SELECT count(*) AS n FROM ${sql}`).get().n);
	const refuse = () => db.exec("INSERT OR REPLACE INTO hub_rejected VALUES ('desk/x',NULL,'{}','本设备无权提交该内容')");
	await ready();
	refuse();
	assert.match(desk.problem, /拒绝/);
	// 服务不支持任务时不发起请求，也不改动本机记录。
	supported = false;
	desk.sync();
	assert.equal(count("hub_rejected"), 1);
	supported = true;
	// 断线期间排队的内容不受影响。
	await homes.stop();
	desk.book.policy({ peer: "laptop", send: true, receive: false, revision: "" });
	desk.sync();
	assert.deepEqual([count("hub_rejected"), count("hub_updates WHERE seq=0")], [0, 1]);
	// 历史分叉造成的暂停只能由 resume 解除。
	db.exec("UPDATE hub_state SET paused=1");
	refuse();
	desk.sync();
	await eventually(() => /已暂停收发/.test(desk.problem));
	assert.deepEqual([count("hub_rejected"), count("hub_updates WHERE seq=0"), count("hub_state WHERE paused=1")], [0, 1, 1]);
	db.exec("UPDATE hub_state SET paused=0");
	await homes.restart();
	homes.register("laptop");
	await desk.close();
	desk = new TaskDesk(options);
	await ready();
	await eventually(() => count("hub_updates WHERE seq=0") === 0);
	assert.equal(desk.problem, "");
});
