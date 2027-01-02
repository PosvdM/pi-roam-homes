import assert from "node:assert/strict";
import test from "node:test";
import { Archive } from "../packages/chronicle/contract.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { Inbox } from "../packages/courier/contract.ts";
import {
	advance,
	advanceInOneRun,
	allowHandoff,
	begin,
	branchAt,
	callOn,
	checklist,
	checkOnly,
	checkUntilCut,
	findArchived,
	handoffCall,
	LETTER,
	RESUMED,
	record,
	replaceToken,
	STALE,
	say,
	sessionOf,
	setHandoff,
	startProbe,
	stepsOf,
	takeAfter,
	twoContinuity,
	waitHandoff,
	waitIdle,
	waitLetter,
} from "./continuity-roam.mjs";
import { eventually, makeProject, runCodeModeInSession, setDefaultModel, workspaceSession } from "./homes-roam.mjs";
import { enableTaskPair, runCourierTool, TASK_LEAVE_OUT, waitTaskReady } from "./task-roam.mjs";

const limit = { timeout: 300_000 };

const steps = ["ready", "release", "take"];

/** 授权失效的自动交接不能推进，也不会转为手动交接，不再给出来源。 */
function assertStopped({ automatic, next, source }) {
	assert.deepEqual([automatic, source], [false, undefined]);
	assert.ok(["wait", "closed"].includes(next), `授权失效后不应给出下一步：${next}`);
}

async function statusIn(node, session, id) {
	const result = await runCourierTool(node, session, "handoff_status", { id });
	assert.equal(result.ok, true, result.error);
	return result.value;
}

test("自动交接：真人只发起一次，两端各核对一步，接手确认后按来源接续一次，不多唤醒", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, RESUMED, STALE]);
	const { id, data, from, source, target } = await begin(pair);
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 4);
	await waitIdle(a, source, 5);
	const probe = await startProbe(pair);
	const other = await probe.settle();

	// 接手端：来信和放行各唤醒一次，每次运行含一次工具调用和一次回答。
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers], [2, 4], "接手端应只因来信和放行各运行一次");
	assert.deepEqual([receiver.calls("respond"), receiver.calls("handoff_status"), receiver.calls("path")], [2, 3, 1]);
	assert.deepEqual([receiver.cards, receiver.updates], [[id], [id]], "一封信只有一张主卡片，放行只显示进度");
	// 发起端：收件回执和对方接手都不唤醒，只有 ready 唤醒。
	const sender = await waitIdle(a, source);
	assert.deepEqual([sender.wakes.length, sender.answers], [1, 5], "发起端应只因对方就绪运行一次");
	assert.deepEqual([sender.calls("handoff"), sender.calls("respond")], [1, 1]);
	assert.deepEqual([sender.cards, sender.updates], [[id], [id]]);
	assert.deepEqual(stepsOf(homes, id), steps);
	for (const wake of [...receiver.wakes, ...sender.wakes]) {
		assert.ok(wake.includes(id) && wake.includes("handoff_status"), `提醒应写明信件编号和核对方法：${wake}`);
		assert.doesNotMatch(wake, /赤霞三号|青松七号|缓存方案/, "提醒不得含来信或讨论内容");
	}

	// 原信带有双方当时的策略编号和发起端的位置，接手步骤带有接手端的位置，讨论原文不进入信使。
	const { courier } = homes.snapshot();
	const policy = (device) => courier.findLast((item) => item.device === device && item.data.kind === "handoffPolicy").id;
	assert.deepEqual(data.permit, { consent: policy("desk"), grant: policy("laptop") });
	assert.equal(data.point.session, source);
	const take = courier.find((item) => item.data.letter === id && item.data.action === "take");
	assert.equal(take.device, "laptop");
	assert.equal(take.data.point.session, target);
	assert.doesNotMatch(JSON.stringify(courier), /青松七号|沧海九号/);

	// 来源截止到发起交接时，可以读到之前的讨论。
	const resumed = receiver.results.at(-1);
	assert.match(resumed, /青松七号/);
	const status = await statusIn(b, target, id);
	assert.deepEqual([status.automatic, status.next, status.letter.state], [true, "continue", "taken"]);
	assert.deepEqual(status.source, { device: "desk", ...data.point });
	const [decision] = (await findArchived(b, "青松七号")).filter(({ session }) => session === source);
	assert.equal(data.point.conversation, decision.conversation);
	assert.ok(data.point.entry >= decision.entry);

	// 交接后发起端继续说的话不在来源范围内。
	await from.ask("交接后的补充，代号白露五号");
	await eventually(
		() => findArchived(b, "白露五号"),
		(found) => found.length > 0,
	);
	const pathCode = `try { return { text: JSON.stringify(await tools.posvdm__chronicle__archive__path(${JSON.stringify(status.source)})) }; } catch (error) { return { refused: String(error?.message ?? error) }; }`;
	const readPath = async () => (await runCodeModeInSession(b, target, pathCode)).text;
	const bounded = await readPath();
	assert.match(bounded, /青松七号/);
	assert.doesNotMatch(bounded, /白露五号/);

	// 双方档案都可见时，两端显示同一条接续关系，接续后的讨论也已归档。
	await eventually(
		() => findArchived(a, "沧海九号"),
		(found) => found.some(({ session, device }) => session === target && device === "laptop"),
	);
	for (const node of [a, b]) {
		const { links } = await eventually(
			() => callOn(node, Browse, "view", "connections", {}),
			(value) => value.links.length > 0,
		);
		assert.deepEqual(
			links.map((link) => [link.id, link.from, link.to]),
			[[id, { device: "desk", ...data.point }, { device: "laptop", ...take.data.point }]],
		);
	}

	// 无关会话不能核对这封信；关闭检索授权后，已知来源编号也读不到原文。
	assert.equal((await runCourierTool(b, other, "handoff_status", { id })).ok, false);
	await callOn(b, Archive, "manage", "defaults", { archive: true, read: false });
	assert.doesNotMatch(await readPath(), /青松七号/);
});

test("从分叉后的主对话交接，接手端沿分支读到共同前文，读不到放弃的分支", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, RESUMED, STALE]);
	const discuss = async (session, text, mark, conversation) => {
		await say(a, session, `${text}，代号${mark}`, conversation);
		await waitIdle(a, session, 2, conversation);
		await eventually(
			() => findArchived(b, mark),
			(found) => found.length === 1,
		);
	};
	let fork;
	const { id, data, source, target } = await begin(pair, {
		talk: ["已记下"],
		branch: async (session) => {
			const { entries } = await record(a, session);
			const shared = entries.findLast(({ kind }) => kind === "pi.assistant").id;
			await discuss(session, "改用整包缓存", "废墟一号");
			fork = await branchAt(a, session, shared);
			await discuss(session, "只缓存图片", "银杏四号", fork);
			return fork;
		},
	});
	await waitLetter(b, id, "taken");
	const receiver = await waitIdle(b, target, 4);
	const sender = await waitIdle(a, source, 6, fork);

	assert.deepEqual([data.point.session, data.point.conversation], [source, fork]);
	assert.deepEqual([receiver.wakes.length, receiver.calls("path")], [2, 1]);
	assert.deepEqual([sender.wakes.length, sender.cards], [1, [id]]);
	assert.equal((await record(a, source)).wakes.length, 0, "提醒应送到当前主对话");
	const resumed = receiver.results.at(-1);
	assert.match(resumed, /青松七号/, "应包含分叉前的共同讨论");
	assert.match(resumed, /银杏四号/, "应包含分叉后的讨论");
	assert.doesNotMatch(resumed, /废墟一号/, "不应包含放弃的分支");
	assert.deepEqual(stepsOf(homes, id), steps);
	const { links } = await eventually(
		() => callOn(b, Browse, "view", "connections", {}),
		(value) => value.links.length > 0,
	);
	assert.deepEqual(links[0].from, { device: "desk", ...data.point });
});

test("接手端在同一轮运行中已处理放行，结束后不再因旧提醒运行", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	await allowHandoff(a, b);
	const probe = await startProbe(pair);
	// 先建立探针会话，再把默认模型换成被测脚本。
	await setDefaultModel(b, ["探针已读"]);
	await probe.reach();
	await setDefaultModel(b, [advanceInOneRun("玄武二号"), RESUMED, STALE]);
	const { id, source, target } = await begin(pair);
	await waitLetter(b, id, "released");
	// 放行已到达，且投递至少处理过一轮，此时接手端仍在第一轮运行中。
	await probe.reach();
	const during = await record(b, target);
	assert.deepEqual([during.answers, during.calls("respond")], [1, 0], "接手端此时应仍在运行");
	assert.deepEqual(stepsOf(homes, id), ["ready", "release"]);

	const signal = await workspaceSession(a, await makeProject(a, "信号"), ["收到"], { name: "信号" });
	await signal.ask("可以接手了，代号玄武二号");
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 2);
	await probe.settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers], [1, 2], "已处理的放行不应再唤醒接手端");
	assert.deepEqual([receiver.calls("respond"), receiver.calls("path")], [2, 1]);
	assert.deepEqual(receiver.cards, [id]);
	assert.equal((await waitIdle(a, source)).wakes.length, 1);
	assert.deepEqual(stepsOf(homes, id), steps);
});

test("授权不匹配时不能发起自动交接，任务授权和手动交接都不会变成自动", limit, async (t) => {
	const pair = await twoContinuity(t, { leaveOut: TASK_LEAVE_OUT });
	const { a, b, homes } = pair;
	await setDefaultModel(b, [advance, "已核对", STALE]);
	const from = await workspaceSession(a, await makeProject(a, "未授权"), ["就绪"], { name: "未授权" });
	const back = await workspaceSession(b, await makeProject(b, "反向"), ["就绪"], { name: "反向" });
	let attempts = 0;
	const attempt = (node, session, to) =>
		runCourierTool(node, session, "handoff", { key: `try-${++attempts}`, to, title: "未授权", text: LETTER, checklist });
	const refused = async (reason, node = a, session = from.session, to = "laptop") =>
		assert.equal((await attempt(node, session, to)).ok, false, reason);

	for (const node of [a, b])
		for (const peer of (await callOn(node, Inbox, "manage", "handoffAccess")).peers)
			assert.deepEqual([peer.send, peer.receive, peer.canSend, peer.canReceive], [false, false, false, false]);
	await refused("默认不允许自动交接");
	await Promise.all([a, b].map((node) => waitTaskReady(node)));
	await enableTaskPair(a, b, { aToB: true, bToA: true });
	await refused("任务授权不能用于自动交接");
	assert.equal(
		(await callOn(a, Inbox, "manage", "handoffAccess")).peers.find(({ peer }) => peer === "laptop")?.canSend ?? false,
		false,
	);

	await setHandoff(a, b, { send: true });
	await refused("只有发送方同意时不能发起");
	await setHandoff(a, b, {});
	await setHandoff(b, a, { receive: true });
	await refused("只有接收方同意时不能发起");
	await allowHandoff(a, b);
	await refused("反方向未授权", b, back.session, "desk");
	assert.equal(
		homes.snapshot().courier.some(({ data }) => data.kind !== "handoffPolicy"),
		false,
		"被拒绝的交接不应留下信件",
	);

	// 双方已授权自动交接，用 send 发出的交接仍是手动的。
	const manual = await runCourierTool(a, from.session, "send", {
		key: "manual",
		to: "laptop",
		kind: "handoff",
		title: "手动交接",
		text: LETTER,
		checklist,
	});
	assert.equal(manual.ok, true, manual.error);
	const { id, topic } = manual.value;
	const target = await sessionOf(b, topic);
	await waitIdle(b, target, 2);
	const probe = await startProbe(pair);
	await probe.settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers, receiver.calls("respond")], [1, 2, 0]);
	assert.doesNotMatch(receiver.wakes[0], /handoff_status/, "手动交接的提醒不应要求自动推进");
	const letter = homes.snapshot().courier.find((item) => item.id === id);
	assert.deepEqual([letter.data.permit, letter.data.point], [undefined, undefined]);
	for (const [node, session] of [
		[a, from.session],
		[b, target],
	]) {
		const { automatic, next, source } = await statusIn(node, session, id);
		assert.deepEqual([automatic, next, source], [false, "manual", undefined]);
	}
	assert.deepEqual(stepsOf(homes, id), []);

	await a.call("manage", "route", { topics: true, session: "", notify: false });
	await refused("关闭提醒后不能发起自动交接");
});

test("撤回授权后自动交接停止，重新授权不恢复旧信，仍可取消，新交接重新生效", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, ["稍后处理", STALE]);
	const { id, source, target } = await begin(pair, { script: [STALE] });
	await waitIdle(b, target, 1);
	assert.deepEqual(
		await statusIn(b, target, id).then(({ automatic, next }) => [automatic, next]),
		[true, "ready"],
		"撤回前应可自动推进",
	);

	const stopped = async () => {
		for (const [node, session] of [
			[a, source],
			[b, target],
		]) {
			assertStopped(await statusIn(node, session, id));
		}
	};
	await setHandoff(b, a, {});
	await waitHandoff(a, b, {});
	await stopped();
	await allowHandoff(a, b);
	await stopped();
	await runCourierTool(b, target, "respond", { id, action: "ready", text: "尝试沿用旧信", checklist });
	const probe = await startProbe(pair);
	await probe.settle();
	assert.equal((await waitIdle(b, target)).wakes.length, 1, "重新授权不应再次提醒旧交接");
	assert.equal((await waitIdle(a, source)).wakes.length, 0);
	assert.deepEqual(stepsOf(homes, id), [], "撤回授权后的旧信不能再推进");

	const cancelled = await runCourierTool(a, source, "respond", { id, action: "cancel", text: "改为重新发起" });
	assert.equal(cancelled.ok, true, cancelled.error);
	await waitLetter(b, id, "cancelled");
	await eventually(
		async () => (await record(b, target)).wakes.length,
		(count) => count === 2,
	);
	await waitIdle(b, target);
	assert.equal((await statusIn(b, target, id)).next, "closed");

	const again = await runCourierTool(a, source, "handoff", { key: "again", to: "laptop", text: LETTER, checklist });
	assert.equal(again.ok, true, again.error);
	await eventually(
		async () => (await record(b, target)).wakes.length,
		(count) => count === 3,
	);
	await waitIdle(b, target);
	const { automatic, next } = await statusIn(b, target, again.value.id);
	assert.deepEqual([automatic, next], [true, "ready"]);
	assert.deepEqual((await record(b, target)).cards, [id, again.value.id]);

	// 设备撤销后用原名重新登记，原有授权全部失效，两端都要重新授权。
	homes.revoke("laptop");
	await replaceToken(b, homes, homes.register("laptop"));
	// 重新登记不发推送，发起端在下一轮定时同步时得知，这里直接同步。
	await a.call("manage", "sync");
	await waitHandoff(a, b, {});
	await waitHandoff(b, a, {});
	assertStopped(await statusIn(b, target, again.value.id));
	await allowHandoff(a, b);
	assertStopped(await statusIn(b, target, again.value.id));
});

test("接手步骤在工具返回后才获确认时，只补一次接续提醒", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, "等待确认", advance, RESUMED, STALE]);
	gates.laptop.block(({ action }) => action === "take");
	const { id, target } = await begin(pair);
	await eventually(
		() => gates.laptop.refused,
		(count) => count > 0,
		60_000,
	);
	const waiting = await waitIdle(b, target, 4);
	assert.deepEqual([waiting.wakes.length, waiting.calls("path")], [2, 0], "未确认接手前不能接续");
	assert.deepEqual(stepsOf(homes, id), ["ready", "release"]);

	gates.laptop.open();
	await b.call("manage", "sync");
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 6);
	await (await startProbe(pair)).settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers, receiver.calls("path")], [3, 6, 1]);
	assert.match(receiver.results.at(-1), /青松七号/);
	assert.deepEqual(receiver.cards, [id]);
	assert.deepEqual(stepsOf(homes, id), steps);
});

test("放行已提醒但核对时断线，重启并恢复后只补一次提醒，随后接手并接续", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", checkUntilCut, "暂时无法核对", advance, RESUMED, STALE]);
	const { id, source, target } = await begin(pair);
	await waitLetter(b, id, "released");
	await eventually(
		() => record(b, target),
		({ wakes }) => wakes.length === 2,
		60_000,
	);
	gates.laptop.cut();
	await b.call("manage", "sync");
	const blocked = await waitIdle(b, target, 4);
	assert.match(blocked.results.at(-1), /blocked[^a-z]+wait/);
	assert.deepEqual([blocked.wakes.length, blocked.calls("respond")], [2, 1]);

	await homes.restart();
	await b.restart();
	assert.equal((await waitIdle(b, target)).wakes.length, 2, "断线期间不提醒");
	gates.laptop.open();
	await b.call("manage", "sync");
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 6);
	await (await startProbe(pair)).settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers, receiver.calls("path")], [3, 6, 1]);
	assert.match(receiver.wakes[2], /连接已恢复/);
	assert.match(receiver.results.at(-1), /青松七号/);
	assert.deepEqual([receiver.cards, receiver.updates], [[id], [id, id]]);
	const sender = await waitIdle(a, source);
	assert.deepEqual([sender.wakes.length, sender.answers, sender.cards], [1, 5, [id]]);
	assert.deepEqual(stepsOf(homes, id), steps);
});

test("已核对为可接手但提交时断线，恢复后只补一次提醒，重启不重复，随后接手并接续", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", checkOnly, takeAfter("断线代号霜降"), "未能提交", advance, RESUMED, STALE]);
	const { id, source, target } = await begin(pair);
	// 代理已核对到 take 后才断线。
	await eventually(
		() => record(b, target),
		({ results }) => /checked[^a-z]+take/.test(results.at(-1)),
		60_000,
	);
	gates.laptop.cut();
	await b.call("manage", "sync");
	await eventually(
		() => b.call("manage", "status"),
		({ status, problem }) => status === "error" && problem !== "",
	);
	// 编年史不经过转发入口，断线后仍能把信号送到接手端。
	const signal = await workspaceSession(a, await makeProject(a, "信号"), ["断线代号霜降"], { name: "信号" });
	await signal.ask("发出信号");
	const blocked = await waitIdle(b, target, 5);
	assert.match(blocked.results.at(-1), /连接暂时中断，此步骤未提交/);
	assert.deepEqual([blocked.wakes.length, blocked.calls("respond"), blocked.calls("handoff_status")], [2, 1, 2]);

	await b.restart();
	assert.equal((await waitIdle(b, target)).wakes.length, 2, "断线期间不提醒");
	gates.laptop.open();
	await b.call("manage", "sync");
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 7);
	await b.restart();
	await (await startProbe(pair)).settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers, receiver.calls("path")], [3, 7, 1]);
	assert.match(receiver.wakes[2], /连接已恢复/);
	assert.deepEqual([receiver.cards, receiver.updates], [[id], [id, id]]);
	const sender = await waitIdle(a, source);
	assert.deepEqual([sender.wakes.length, sender.cards], [1, [id]]);
	assert.deepEqual(stepsOf(homes, id), steps);
});

test("放行和接手待确认时重启服务和两端，恢复后各推进一次，不重复唤醒", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, "等待确认", advance, RESUMED, STALE]);
	gates.desk.block(({ action }) => action === "release");
	const { id, source, target } = await begin(pair);
	await eventually(
		() => gates.desk.refused,
		(count) => count > 0,
		60_000,
	);
	await waitIdle(a, source, 5);
	await waitIdle(b, target, 2);
	await homes.restart();
	await Promise.all([a.restart(), b.restart()]);
	await waitLetter(a, id, "ready");
	await waitLetter(b, id, "ready");
	assert.equal((await record(b, target)).wakes.length, 1, "放行未确认时不能唤醒接手端");

	gates.laptop.block(({ action }) => action === "take");
	gates.desk.open();
	await a.call("manage", "sync");
	await eventually(
		() => gates.laptop.refused,
		(count) => count > 0,
		60_000,
	);
	await waitIdle(b, target, 4);
	await b.restart();
	gates.laptop.open();
	await b.call("manage", "sync");
	await waitLetter(b, id, "taken");
	await waitIdle(b, target, 6);

	await Promise.all([a.restart(), b.restart()]);
	await (await startProbe(pair)).settle();
	const receiver = await waitIdle(b, target);
	assert.deepEqual([receiver.wakes.length, receiver.answers, receiver.calls("path")], [3, 6, 1]);
	assert.deepEqual(receiver.cards, [id]);
	const sender = await waitIdle(a, source);
	assert.deepEqual([sender.wakes.length, sender.answers, sender.cards], [1, 5, [id]]);
	assert.deepEqual(stepsOf(homes, id), steps);
});

test("同时到达的多封交接各自完成，每封只推进一次并各有一张主卡片", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, RESUMED, STALE]);
	const all = await Promise.all(["甲", "乙", "丙"].map((name) => begin(pair, { name })));
	assert.equal(new Set(all.map(({ target }) => target)).size, all.length);
	for (const { id, source, target } of all) {
		await waitLetter(a, id, "taken");
		await Promise.all([waitIdle(a, source, 5), waitIdle(b, target, 4)]);
	}
	await (await startProbe(pair)).settle();
	for (const { id, source, target } of all) {
		const receiver = await waitIdle(b, target);
		const sender = await waitIdle(a, source);
		assert.deepEqual([receiver.wakes.length, sender.wakes.length], [2, 1]);
		for (const wake of [...receiver.wakes, ...sender.wakes]) assert.ok(wake.includes(id), `提醒应写明信件编号：${wake}`);
		assert.deepEqual([receiver.cards, sender.cards], [[id], [id]]);
		assert.deepEqual([receiver.calls("path"), receiver.answers, sender.answers], [1, 4, 5]);
		assert.deepEqual(stepsOf(homes, id), steps);
	}
});

test("接手后原发起端不能再次交出同一讨论，接手端可以交回", limit, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b, homes } = pair;
	for (const [node, peer] of [
		[a, b],
		[b, a],
	])
		await setHandoff(node, peer, { send: true, receive: true });
	for (const [node, peer] of [
		[a, b],
		[b, a],
	])
		await waitHandoff(node, peer, { canSend: true, canReceive: true });
	const back = handoffCall({ key: "back", to: "desk", text: "请接着确定最终方案" });
	await setDefaultModel(b, [advance, "已核对", advance, RESUMED, back, "已交回", advance, "已放行", STALE]);
	const repeat = handoffCall({ key: "repeat", to: "laptop", text: LETTER });
	const { id, data, source, target } = await begin(pair, {
		script: [advance, "已放行", repeat, "不能重复交出", advance, "已核对", advance, "已收回讨论", STALE],
	});
	await waitLetter(a, id, "taken");
	await waitIdle(b, target, 4);
	await waitIdle(a, source, 5);
	const letters = () => homes.snapshot().courier.filter((item) => item.data.kind === "handoff");

	await say(a, source, "再交给 laptop 一次");
	await waitIdle(a, source, 7);
	await (await startProbe(pair)).settle();
	assert.deepEqual(
		letters().map((item) => item.id),
		[id],
		"讨论已由对方接手，不能重复交出",
	);

	await eventually(
		() => findArchived(a, "沧海九号"),
		(found) => found.length > 0,
	);
	await say(b, target, "把讨论交回 desk");
	const returned = await eventually(() => letters().find(({ device }) => device === "laptop"));
	assert.equal(returned.data.topic, data.topic);
	await waitLetter(b, returned.id, "taken");
	const owner = await waitIdle(a, source, 11);
	const giver = await waitIdle(b, target, 8);
	assert.deepEqual([owner.wakes.length, owner.answers, owner.calls("path")], [3, 11, 1]);
	assert.deepEqual([giver.wakes.length, giver.answers, giver.calls("path")], [3, 8, 1]);
	assert.match(owner.results.at(-1), /沧海九号/);
	assert.deepEqual([owner.cards.toSorted(), giver.cards.toSorted()], [[id, returned.id].toSorted(), [id, returned.id].toSorted()]);
	assert.deepEqual(stepsOf(homes, returned.id), steps);
});
