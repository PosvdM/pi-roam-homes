import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { entriesOf, eventually, makeProject, setDefaultModel, workspaceSession } from "./homes-roam.mjs";
import {
	assertCapsuleIsolated,
	enableTaskPair,
	entryModelText,
	findDeliveryEntries,
	findTaskCapsule,
	findToolCardRefs,
	inspectAgent,
	listAllSessions,
	readCard,
	runCourierTool,
	setPeerPolicy,
	setSubagentsEnabled,
	startTaskRelay,
	twoTaskHomes,
	waitTaskReady,
	waitTaskState,
} from "./task-roam.mjs";

test("Homes 跨设备任务：running 确认前撤权拒执行不调模型、已确认 running 重启恢复与双端卡片状态", async (t) => {
	let homesRef;
	let aRef;
	let revokedTaskId = "";
	let interceptedRunning = false;
	let runningStatus = 0;

	let recoverTaskId = "";
	let blockRecoverResult = false;
	let resolveRecoverRunning;
	const recoverRunningConfirmed = new Promise((resolve) => {
		resolveRecoverRunning = resolve;
	});

	const relay = await startTaskRelay(t, () => homesRef.url, {
		beforeTaskPost: async (submission) => {
			const data = submission?.data;
			if (!data) return;
			// 场景 1：拦在接收端上报 running 到达服务端之前，由发端真实所有者撤销授权，再原样转发给真实 Homes 校验。
			if (data.kind === "running" && revokedTaskId && data.task === revokedTaskId && !interceptedRunning) {
				interceptedRunning = true;
				const beforePolicies = (homesRef.snapshot().tasks ?? []).filter(
					(item) => item.device === "desk" && item.data.kind === "policy" && !item.data.send && !item.data.receive,
				).length;
				await setPeerPolicy(aRef, "laptop", { send: false, receive: false });
				await eventually(
					() =>
						(homesRef.snapshot().tasks ?? []).filter(
							(item) => item.device === "desk" && item.data.kind === "policy" && !item.data.send && !item.data.receive,
						).length,
					(count) => count > beforePolicies,
				);
				return;
			}
			// 场景 2：已确认 running 后暂缓 result 送达（返回非协议 503 模拟断链），以便执行端重启后验证恢复。
			if (data.kind === "result" && recoverTaskId && data.task === recoverTaskId && blockRecoverResult) {
				return { status: 503, body: "temporary disconnect before restart" };
			}
		},
		afterTaskPost: async (submission, reply) => {
			const data = submission?.data;
			if (!data) return;
			if (data.kind === "running" && revokedTaskId && data.task === revokedTaskId && runningStatus === 0) {
				runningStatus = reply.status;
			}
			if (data.kind === "running" && recoverTaskId && data.task === recoverTaskId && reply.status === 200) {
				resolveRecoverRunning();
			}
		},
	});

	const { a, b, homes } = await twoTaskHomes(t, {
		hubUrl: (device, service) => {
			homesRef = service;
			return device === "laptop" ? relay.url : service.url;
		},
	});
	aRef = a;

	await enableTaskPair(a, b, { aToB: true, bToA: false });
	const projectA = await makeProject(a, "确认前撤权核验项目");
	const origin = await workspaceSession(a, projectA, ["发端就绪"], { name: "确认前撤权会话" });

	// 1. 确认前撤权：接收端上报 running 前被发端撤销授权，真实 Homes 以 403 拒绝 running，接收端绝不提交模型。
	const forbiddenAnswer = "确认前被拒任务绝不应产生此模型回复";
	await setDefaultModel(b, [forbiddenAnswer]);

	const dispatched = await runCourierTool(a, origin.session, "spawn", {
		key: "revoke-before-confirm",
		to: "laptop",
		title: "确认前撤权任务",
		text: "若 running 未获服务端确认则不得调用模型",
	});
	assert.equal(dispatched.ok, true, dispatched.error);
	revokedTaskId = dispatched.value.id;

	const settledRevoked = await waitTaskState(a, origin.session, revokedTaskId, ["stopped", "refused"]);
	assert.equal(interceptedRunning, true, "应拦截到接收端上报的 running 请求");
	assert.equal(runningStatus, 403, `真实 Homes 应对撤权后的 running 返回 403，实际为 ${runningStatus}`);
	assert.equal(
		settledRevoked.events.some((item) => item.kind === "result"),
		false,
		"确认前被拒任务不得产生 result",
	);

	// 核对发端工具引用、自动 plugin 唤醒与只读卡片状态。
	const originEntries1 = await eventually(
		() => entriesOf(a, origin.session, ROOT_CONVERSATION, 100),
		(items) => {
			const deliveries = findDeliveryEntries(items, { kind: "task", id: revokedTaskId });
			return (
				deliveries.length >= 1 && items.some((entry) => entry.kind === "pi.assistant" && entry.id > deliveries.at(-1).entry.id)
			);
		},
	);
	assert.ok(
		findToolCardRefs(originEntries1, "posvdm__courier__inbox__spawn").some(
			(item) => item.ref.kind === "task" && item.ref.id === revokedTaskId,
		),
		"spawn 工具结果必须记录任务 CardRef",
	);
	const wakeup1 = findDeliveryEntries(originEntries1, { kind: "task", id: revokedTaskId }).at(-1);
	assert.equal(wakeup1.author?.kind, "plugin");
	assert.equal(wakeup1.author?.plugin, "posvdm.courier");

	// 核对接收端虽建容器展示卡片，但从未登记执行子代理、从未产生模型回复，快照也不含 running 或模型正文。
	const capsuleMatch1 = await findTaskCapsule(b, revokedTaskId);
	const capsule1 = capsuleMatch1.workspace.workspace;
	const rootEntries1 = await entriesOf(b, capsule1, ROOT_CONVERSATION, 100);
	assert.ok(findDeliveryEntries(rootEntries1, { kind: "task", id: revokedTaskId }).length >= 1);
	assert.equal(
		rootEntries1.some((entry) => entry.kind === "pi.assistant"),
		false,
		"接收容器主对话不得产生模型回复",
	);
	const agent1 = await inspectAgent(b, capsule1);
	assert.deepEqual(
		agent1.settings.filter((item) => item.conversation !== ROOT_CONVERSATION),
		[],
		"running 未确认前不得登记执行子代理或提交模型请求",
	);
	assert.deepEqual([...agent1.subagents, ...agent1.archivedSubagents], []);

	const snap1 = homes.snapshot().tasks ?? [];
	assert.equal(
		snap1.some((item) => item.data.task === revokedTaskId && (item.data.kind === "running" || item.data.kind === "result")),
		false,
		"确认前被 403 拒绝的任务不得在 Homes 留下 running 或 result",
	);
	assert.equal(JSON.stringify(snap1).includes(forbiddenAnswer), false, "未确认任务不得泄露模型输出");

	// 拒收提示按“立即同步”清除，重启后不再出现，任务状态不变。
	const problemOf = async (node) => (await node.call("manage", "status")).problem;
	assert.match(await problemOf(b), /跨设备任务：有 \d+ 项内容被 Homes 服务拒绝.*立即同步/);
	assert.equal((await b.call("manage", "sync")).problem, "", "返回值应与清除后的状态一致");
	await eventually(
		() => problemOf(b),
		(problem) => problem === "",
		10_000,
	);
	assert.deepEqual(homes.snapshot().tasks, snap1, "手动同步不得改动任务记录");

	// 任务通道因历史分叉暂停时，手动同步不解除，返回值与 status 显示同样的问题。
	const cache = new DatabaseSync(join(b.dir, "tasks.sqlite"));
	try {
		cache.exec("UPDATE hub_state SET paused=1");
		await b.call("manage", "sync");
		const paused = await eventually(
			() => problemOf(b),
			(problem) => /跨设备任务：.*已暂停收发/.test(problem),
			10_000,
		);
		const synced = await b.call("manage", "sync");
		assert.equal(synced.problem, paused);
		assert.notEqual(synced.status, "ready");
		await wait(1000);
		assert.equal(await problemOf(b), paused);
		cache.exec("UPDATE hub_state SET paused=0");
	} finally {
		cache.close();
	}
	await b.call("manage", "sync");
	await eventually(
		() => problemOf(b),
		(problem) => problem === "",
		10_000,
	);

	// 双方重启后确认未确认/被拒轮次绝不会重放执行。
	await a.restart();
	await b.restart();
	await Promise.all([waitTaskReady(a), waitTaskReady(b)]);
	assert.equal(await problemOf(b), "", "重启后不得再次出现已清除的拒收提示");
	const agent1AfterRestart = await inspectAgent(b, capsule1);
	assert.deepEqual(
		agent1AfterRestart.settings.filter((item) => item.conversation !== ROOT_CONVERSATION),
		[],
		"重启后不得对确认前被拒轮次补跑模型",
	);
	const card1AfterRestart = await readCard(a, origin.session, { kind: "task", id: revokedTaskId });
	assert.ok(card1AfterRestart?.kind === "task" && ["stopped", "refused"].includes(card1AfterRestart.task.state));

	// 2. 重新授权后派发新任务：等待 Homes 200 确认 running，期间暂缓 result 并重启接收端，验证已确认轮次恢复完成。
	await enableTaskPair(a, b, { aToB: true, bToA: false });
	const recoveredAnswer = "已确认 running 在接收端重启后恢复并唯一回传的结论";
	await setDefaultModel(b, [recoveredAnswer]);
	blockRecoverResult = true;

	const dispatched2 = await runCourierTool(a, origin.session, "spawn", {
		key: "recover-confirmed-running",
		to: "laptop",
		title: "已确认运行重启恢复",
		text: "请完成本次分析并在重启恢复后返回唯一结论",
	});
	assert.equal(dispatched2.ok, true, dispatched2.error);
	recoverTaskId = dispatched2.value.id;

	await eventually(
		async () => (homes.snapshot().tasks ?? []).some((item) => item.data.task === recoverTaskId && item.data.kind === "running"),
		(confirmed) => confirmed === true,
	);
	await recoverRunningConfirmed;
	assert.equal(
		(homes.snapshot().tasks ?? []).some((item) => item.data.task === recoverTaskId && item.data.kind === "result"),
		false,
		"重启前 result 尚未确认入库",
	);

	// 接收端重启并恢复通路后，已确认的 running 轮次继续结算并回传唯一结果。
	await b.restart();
	blockRecoverResult = false;
	await waitTaskReady(b);

	const settledRecovered = await waitTaskState(a, origin.session, recoverTaskId, ["result"]);
	assert.equal(
		settledRecovered.events.filter((item) => item.kind === "running").length,
		1,
		"已确认轮次重启恢复后应仅记录一次 running",
	);
	assert.equal(
		settledRecovered.events.filter((item) => item.kind === "result").length,
		1,
		"已确认轮次重启恢复后应仅记录一次 result",
	);
	assert.ok(settledRecovered.events.some((item) => item.kind === "result" && item.text.includes(recoveredAnswer)));

	const capsule2 = (await findTaskCapsule(b, recoverTaskId)).workspace.workspace;
	await assertCapsuleIsolated(b, capsule2, recoverTaskId);

	const originEntries2 = await eventually(
		() => entriesOf(a, origin.session, ROOT_CONVERSATION, 100),
		(items) => {
			const deliveries = findDeliveryEntries(items, { kind: "task", id: recoverTaskId });
			return (
				deliveries.length >= 1 && items.some((entry) => entry.kind === "pi.assistant" && entry.id > deliveries.at(-1).entry.id)
			);
		},
	);
	const wakeup2 = findDeliveryEntries(originEntries2, { kind: "task", id: recoverTaskId }).at(-1);
	assert.equal(wakeup2.author?.kind, "plugin");
	assert.equal(wakeup2.author?.plugin, "posvdm.courier");
	assert.equal(entryModelText(wakeup2.entry).includes(recoveredAnswer), false);
});

test("Homes 跨设备任务：发端关原生子代理仅禁派发追问不阻停止，收端关原生子代理无容器且不泄露", async (t) => {
	const { a, b, homes } = await twoTaskHomes(t);
	await enableTaskPair(a, b, { aToB: true, bToA: false });

	const projectA = await makeProject(a, "子代理开关边界项目");
	const origin = await workspaceSession(a, projectA, ["发端就绪"], { name: "开关核验会话" });

	// 1. 先在正常状态下完成一轮任务，获取合法的 result 事件编号。
	const round1Text = "正常开启时的第一轮结果";
	await setDefaultModel(b, [round1Text]);
	const first = await runCourierTool(a, origin.session, "spawn", {
		key: "switch-first-round",
		to: "laptop",
		title: "开关前基线任务",
		text: "请返回第一轮结果供后续测试发端关子代理行为",
	});
	assert.equal(first.ok, true, first.error);
	const firstId = first.value.id;
	const firstSettled = await waitTaskState(a, origin.session, firstId, ["result"]);
	const firstResultEvent = firstSettled.events.find((item) => item.kind === "result");
	assert.ok(firstResultEvent);

	// 2. 发端关闭原生子代理开关：必须拒绝 spawn 与合法 after 的 followup，但允许 tasks 查询与 stop 停止。
	await setSubagentsEnabled(a, false);

	const blockedSpawn = await runCourierTool(a, origin.session, "spawn", {
		key: "origin-subagents-off-spawn",
		to: "laptop",
		title: "发端关子代理派发",
		text: "发端关闭原生子代理时不得派发新任务",
	});
	assert.equal(blockedSpawn.ok, false, "发端关闭原生子代理时必须拒绝 spawn");

	const blockedFollowup = await runCourierTool(a, origin.session, "followup", {
		key: "origin-subagents-off-followup",
		id: firstId,
		after: firstResultEvent.id,
		text: "发端关闭原生子代理时不得追问",
	});
	assert.equal(blockedFollowup.ok, false, "发端关闭原生子代理时必须拒绝 followup");

	const listedWhileOff = await runCourierTool(a, origin.session, "tasks", { id: firstId });
	assert.equal(listedWhileOff.ok, true, listedWhileOff.error);
	assert.equal(listedWhileOff.value.tasks.length, 1);

	const stoppedWhileOff = await runCourierTool(a, origin.session, "stop", { id: firstId });
	assert.equal(stoppedWhileOff.ok, true, stoppedWhileOff.error);
	assert.ok(
		stoppedWhileOff.value.events.some((item) => item.kind === "stop"),
		"发端关闭原生子代理时仍必须允许 stop 停止已有任务",
	);

	// 恢复发端原生子代理开关，准备测试接收端关闭原生子代理开关。
	await setSubagentsEnabled(a, true);

	// 3. 接收端关闭原生子代理开关：绝不创建任何新容器（含已归档会话），不产生 running/result，不泄露本机信息。
	const sessionsOnBBefore = new Set((await listAllSessions(b)).map((ws) => ws.workspace));
	const receiverCanary = "接收端关闭原生子代理后绝不应调用模型";
	await setDefaultModel(b, [receiverCanary]);
	await setSubagentsEnabled(b, false);

	const sentWhenReceiverOff = await runCourierTool(a, origin.session, "spawn", {
		key: "receiver-subagents-off",
		to: "laptop",
		title: "收端关子代理测试",
		text: "接收端关闭原生子代理时应拒绝且不建立容器",
	});
	assert.equal(sentWhenReceiverOff.ok, true, sentWhenReceiverOff.error);
	const refusedId = sentWhenReceiverOff.value.id;

	// 接收端已明确关闭原生子代理，须立即拒绝，不重试也不建立容器。
	// 等待上限覆盖首次轮询和 CI 波动，但短于退避重试到放弃所需的 42 秒（6 + 12 + 24）。
	const refusedTask = await waitTaskState(a, origin.session, refusedId, ["refused"], 30_000);
	const refusedEvent = refusedTask.events.find((item) => item.kind === "refused");
	assert.ok(refusedEvent, "接收端关闭原生子代理后必须回报 refused 事件");
	assert.equal(refusedEvent.from, "laptop");
	assert.equal(
		refusedTask.events.some((item) => item.kind === "running" || item.kind === "result"),
		false,
		"接收端关闭原生子代理时不得进入 running 或产出 result",
	);
	// 拒绝说明只能是固定安全文案，不得包含本机路径、堆栈或模型金丝雀文本。
	assert.equal(refusedEvent.text.includes(b.server.home), false, "拒绝原因不得泄露接收端主目录");
	assert.equal(refusedEvent.text.includes(b.server.dataDir), false, "拒绝原因不得泄露接收端数据目录");
	assert.doesNotMatch(refusedEvent.text, /Error:|at |node_modules|D:|\/tmp\//i, "拒绝原因不得泄露错误堆栈或路径");
	assert.equal(refusedEvent.text.includes(receiverCanary), false);

	// 核对接收端全量会话列表（含已归档）无任何新增容器。
	const sessionsOnBAfter = await listAllSessions(b);
	const createdSessions = sessionsOnBAfter.filter((ws) => !sessionsOnBBefore.has(ws.workspace));
	assert.deepEqual(createdSessions, [], "接收端关闭原生子代理时不得创建或遗留任何专用容器");

	// 核对发端收到自动 plugin 唤醒，且 Homes 快照无 running/result/模型文本泄露。
	const originEntriesRefused = await eventually(
		() => entriesOf(a, origin.session, ROOT_CONVERSATION, 100),
		(items) => {
			const deliveries = findDeliveryEntries(items, { kind: "task", id: refusedId });
			return (
				deliveries.length >= 1 && items.some((entry) => entry.kind === "pi.assistant" && entry.id > deliveries.at(-1).entry.id)
			);
		},
	);
	const refusedWakeup = findDeliveryEntries(originEntriesRefused, { kind: "task", id: refusedId }).at(-1);
	assert.equal(refusedWakeup.author?.kind, "plugin");
	assert.equal(refusedWakeup.author?.plugin, "posvdm.courier");
	assert.deepEqual(refusedWakeup.ref, { kind: "task", id: refusedId });

	const rawTasksSnapshot = JSON.stringify(homes.snapshot().tasks ?? []);
	assert.equal(rawTasksSnapshot.includes(receiverCanary), false);
});
