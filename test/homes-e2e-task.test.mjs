import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { callAnswer } from "@earendil-works/pi-roam/v1/testing";
import { entriesOf, eventually, makeProject, setDefaultModel, workspaceSession } from "./homes-roam.mjs";
import {
	assertCapsuleIsolated,
	assertToolsUnavailable,
	enableTaskPair,
	enableTaskRoute,
	entryModelText,
	findDeliveryEntries,
	findTaskCapsule,
	findToolCardRefs,
	listLiveSessions,
	readCard,
	runCourierTool,
	setPeerPolicy,
	setSubagentsEnabled,
	twoTaskHomes,
	waitTaskPeer,
	waitTaskState,
} from "./task-roam.mjs";

const TASK_ID = /^desk\/[A-Za-z0-9._:-]+$/;

test("Homes 跨设备任务：默认拒派、未授权拒绝、真实受限执行、自动回传唤醒与双端卡片追溯", async (t) => {
	const { a, b, homes, tokens } = await twoTaskHomes(t);

	// 1. 默认状态必须关闭所有方向授权，不因升级自动扩大权限。
	const initialA = await a.call("manage", "taskAccess", {});
	const initialB = await b.call("manage", "taskAccess", {});
	assert.equal(initialA.supported, true);
	assert.equal(initialB.supported, true);
	assert.equal(initialA.enabled, false);
	assert.equal(initialB.enabled, false);
	for (const peer of [...initialA.peers, ...initialB.peers]) {
		assert.deepEqual([peer.send, peer.receive, peer.canSend, peer.canReceive], [false, false, false, false]);
	}

	await enableTaskRoute(a);
	await enableTaskRoute(b);
	const enabledA = await a.call("manage", "taskAccess", {});
	assert.equal(enabledA.enabled, true);
	assert.equal(enabledA.peers.find((item) => item.peer === "laptop")?.canSend ?? false, false);

	// 2. 未授权设备、单向未匹配授权与错误策略版本号均须被拒绝。
	await assert.rejects(a.call("manage", "taskPolicy", { peer: "laptop", send: true, receive: false, revision: "stale-rev" }));

	const projectA = await makeProject(a, "任务核验项目");
	const origin = await workspaceSession(a, projectA, ["发起端就绪"], { name: "发起会话" });
	const unrelatedA = await workspaceSession(a, projectA, ["无关会话"], { name: "无关会话" });

	const deniedBeforePolicy = await runCourierTool(a, origin.session, "spawn", {
		key: "deny-before-policy",
		to: "laptop",
		title: "未授权派发",
		text: "未开启策略前不应允许派发",
	});
	assert.equal(deniedBeforePolicy.ok, false, "未开启双方预设时必须拒绝派发");

	// 仅发起端允许发送，接收端尚未允许接收，仍须拒绝；未注册设备同样拒绝。
	await setPeerPolicy(a, "laptop", { send: true, receive: false });
	const deniedOneWay = await runCourierTool(a, origin.session, "spawn", {
		key: "deny-one-way",
		to: "laptop",
		title: "单向未匹配",
		text: "对端未开 receive 不应允许派发",
	});
	assert.equal(deniedOneWay.ok, false, "仅发端允许时必须拒绝派发");

	const deniedUnknownPeer = await runCourierTool(a, origin.session, "spawn", {
		key: "deny-unknown-peer",
		to: "tablet",
		title: "未知设备",
		text: "未配对设备不应允许派发",
	});
	assert.equal(deniedUnknownPeer.ok, false, "未知设备必须拒绝派发");

	// 3. 接收端开启 receive 后双端能力匹配；关闭原生子代理开关时仍不可发起新派发。
	await setPeerPolicy(b, "desk", { send: false, receive: true });
	await waitTaskPeer(a, "laptop", (row) => row.canSend === true && row.canReceive === false);
	await waitTaskPeer(b, "desk", (row) => row.canReceive === true && row.canSend === false);

	await setSubagentsEnabled(a, false);
	const deniedWithoutSubagents = await runCourierTool(a, origin.session, "spawn", {
		key: "deny-subagents-off",
		to: "laptop",
		title: "关闭子代理时派发",
		text: "原生子代理关闭时不得发起派发",
	});
	assert.equal(deniedWithoutSubagents.ok, false, "原生子代理关闭时必须拒绝新派发");
	await setSubagentsEnabled(a, true);

	// 4. 在接收端配置脚本模型：先尝试调用 bash 与 codemode，再给出真实正文结论。
	// 测试全程不对接收端调用 submit 或 respond，验证全自动隔离执行与自动回传。
	const canaryPath = join(homes.root, "bash-should-not-run.txt");
	const round1Result = "远端受限执行完成：已分析任务正文并确认无 shell 与代码模式权限";
	await setDefaultModel(b, [
		callAnswer("bash", { command: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryPath)}, 'leaked')"` }),
		callAnswer("codemode", { code: "return await tools.posvdm__courier__inbox__list({})" }),
		round1Result,
	]);

	const dispatched = await runCourierTool(a, origin.session, "spawn", {
		key: "task-round-1",
		to: "laptop",
		title: "受限执行核验",
		text: "请只基于这段正文输出核验结论，不要访问本机工具",
	});
	assert.equal(dispatched.ok, true, dispatched.error);
	const taskId = dispatched.value.id;
	assert.match(taskId, TASK_ID);
	assert.equal(dispatched.value.from, "desk");
	assert.equal(dispatched.value.to, "laptop");
	assert.equal(dispatched.value.title, "受限执行核验");

	// 同会话同幂等键重试返回同一任务；同键篡改正文必须拒绝。
	const retried = await runCourierTool(a, origin.session, "spawn", {
		key: "task-round-1",
		to: "laptop",
		title: "受限执行核验",
		text: "请只基于这段正文输出核验结论，不要访问本机工具",
	});
	assert.equal(retried.ok, true, retried.error);
	assert.equal(retried.value.id, taskId);

	const tampered = await runCourierTool(a, origin.session, "spawn", {
		key: "task-round-1",
		to: "laptop",
		title: "受限执行核验",
		text: "试图用同一幂等键替换为不同正文",
	});
	assert.equal(tampered.ok, false, "同幂等键不同内容必须被拒绝");

	// 5. 被动等待远端自动执行并自动回传至 result 终态，确认 bash 探针文件从未生成。
	const settledOnA = await waitTaskState(a, origin.session, taskId, ["result"]);
	assert.equal(existsSync(canaryPath), false, "接收端任务子代理不得实际执行 bash");
	const resultEvent = settledOnA.events.find((item) => item.kind === "result");
	assert.ok(resultEvent, "发端任务视图必须包含真实 result 事件");
	assert.equal(resultEvent.from, "laptop");
	assert.ok(resultEvent.text.includes(round1Result), `远端结果不匹配：${resultEvent.text}`);

	// 6. 核对发端真实工具 CardRef、自动唤醒 Delivery 条目、真实 plugin 来源与会话隐私边界。
	const originEntriesAfter = await eventually(
		() => entriesOf(a, origin.session, undefined, 100),
		(items) => {
			const deliveries = findDeliveryEntries(items, { kind: "task", id: taskId });
			if (deliveries.length === 0) return false;
			const latest = deliveries.at(-1);
			return items.some((entry) => entry.kind === "pi.assistant" && entry.id > latest.entry.id);
		},
	);
	const spawnRefs = findToolCardRefs(originEntriesAfter, "posvdm__courier__inbox__spawn");
	assert.ok(
		spawnRefs.some((item) => item.ref.kind === "task" && item.ref.id === taskId),
		"发端 spawn 工具调用必须记录任务 CardRef",
	);

	const originDeliveries = findDeliveryEntries(originEntriesAfter, { kind: "task", id: taskId });
	assert.ok(originDeliveries.length >= 1, "发端必须收到自动回传的任务 Delivery 条目");
	const wakeupDelivery = originDeliveries.at(-1);
	assert.equal(wakeupDelivery.author?.kind, "plugin", "回传唤醒来源必须是真实 plugin");
	assert.equal(wakeupDelivery.author?.plugin, "posvdm.courier", "回传唤醒来源插件必须是 posvdm.courier");
	assert.notEqual(wakeupDelivery.author?.kind, "person", "回传唤醒不得冒充真人");
	assert.deepEqual(wakeupDelivery.ref, { kind: "task", id: taskId });
	assert.equal(
		entryModelText(wakeupDelivery.entry).includes(round1Result),
		false,
		"发端回传提示不得直接把远端正文拼入模型提示，应由模型通过 tasks 工具按引用读取",
	);

	// 发端与无关会话通过 Cards.get 核对可追溯性与隐私隔离。
	const cardOnA = await readCard(a, origin.session, wakeupDelivery.ref);
	assert.equal(cardOnA?.kind, "task");
	assert.equal(cardOnA.task.state, "result");
	assert.ok(cardOnA.task.events.some((item) => item.kind === "result" && item.text.includes(round1Result)));
	assert.equal(await readCard(a, unrelatedA.session, wakeupDelivery.ref), null, "无关会话不得通过 Cards.get 读取任务卡片");

	// 发端代理通过 tasks 工具精确查询也必须拿到完整结果。
	const listedOnA = await runCourierTool(a, origin.session, "tasks", { id: taskId });
	assert.equal(listedOnA.ok, true, listedOnA.error);
	assert.equal(listedOnA.value.tasks.length, 1);
	assert.equal(listedOnA.value.tasks[0].id, taskId);
	assert.ok(listedOnA.value.tasks[0].events.some((item) => item.kind === "result" && item.text.includes(round1Result)));

	// 7. 核对接收端专用私人容器、静默卡片、空工具集与 bash/codemode 真实拒权记录。
	const capsuleMatch = await findTaskCapsule(b, taskId);
	const capsuleSession = capsuleMatch.workspace.workspace;
	const { subEntries } = await assertCapsuleIsolated(b, capsuleSession, taskId);
	assertToolsUnavailable(subEntries, ["bash", "codemode"]);

	const cardOnB = await readCard(b, capsuleSession, { kind: "task", id: taskId });
	assert.equal(cardOnB?.kind, "task");
	assert.ok(cardOnB.task.events.some((item) => item.kind === "dispatch" && item.text.includes("不要访问本机工具")));
	assert.ok(cardOnB.task.events.some((item) => item.kind === "result" && item.text.includes(round1Result)));

	// 8. Homes 服务端快照记录 tasks 事件且绝不含设备令牌。
	const snapshot = homes.snapshot();
	assert.ok(Array.isArray(snapshot.tasks) && snapshot.tasks.length > 0, "Homes 快照必须保留 tasks 通道记录");
	const rawSnapshot = JSON.stringify(snapshot);
	assert.ok(rawSnapshot.includes(round1Result));
	assert.equal(rawSnapshot.includes(tokens.desk), false, "快照不得包含 desk 令牌");
	assert.equal(rawSnapshot.includes(tokens.laptop), false, "快照不得包含 laptop 令牌");
});

test("Homes 跨设备任务：逐轮追问复用专用容器且持续禁工具，停止后不可执行或续问", async (t) => {
	const { a, b, homes } = await twoTaskHomes(t);
	await enableTaskPair(a, b, { aToB: true, bToA: false });

	const projectA = await makeProject(a, "追问与停止项目");
	const origin = await workspaceSession(a, projectA, ["就绪"], { name: "追问会话" });

	const round1Text = "第一轮结果：已列出初步方案，等待补充范围";
	const round2Text = "第二轮结果：已按追问收敛为最终方案";
	await setDefaultModel(b, [round1Text, callAnswer("bash", { command: "echo FOLLOWUP_MUST_NOT_RUN_BASH" }), round2Text]);

	// 1. 首轮派发并等待自动返回。
	const spawned = await runCourierTool(a, origin.session, "spawn", {
		key: "multi-r1",
		to: "laptop",
		title: "多轮追问任务",
		text: "请先给出第一轮初步方案",
	});
	assert.equal(spawned.ok, true, spawned.error);
	const taskId = spawned.value.id;

	const afterRound1 = await waitTaskState(a, origin.session, taskId, ["result"]);
	const round1Event = afterRound1.events.find((item) => item.kind === "result");
	assert.ok(round1Event, "首轮必须返回 result 事件");
	const capsule1 = (await findTaskCapsule(b, taskId)).workspace.workspace;

	// 使用错误的 after 事件编号追问必须被拒绝。
	const badAfter = await runCourierTool(a, origin.session, "followup", {
		key: "multi-bad-after",
		id: taskId,
		after: "laptop/nonexistent-event",
		text: "无效的 after 不应通过",
	});
	assert.equal(badAfter.ok, false, "错误的 after 事件编号必须被拒绝");

	// 2. 使用首轮 result 事件编号发起第二轮追问，验证自动执行、复用原容器且继续拦截 bash。
	const deliveriesBeforeR2 = findDeliveryEntries(await entriesOf(a, origin.session, undefined, 100), {
		kind: "task",
		id: taskId,
	}).length;

	const followed = await runCourierTool(a, origin.session, "followup", {
		key: "multi-r2",
		id: taskId,
		after: round1Event.id,
		text: "补充约束：仅覆盖只读场景，请给最终结论",
	});
	assert.equal(followed.ok, true, followed.error);

	const afterRound2 = await eventually(
		async () => (await readCard(a, origin.session, { kind: "task", id: taskId }))?.task,
		(task) => task?.state === "result" && task.events.filter((item) => item.kind === "result").length >= 2,
	);
	const round2Event = afterRound2.events.filter((item) => item.kind === "result").at(-1);
	assert.ok(round2Event?.text.includes(round2Text), `第二轮结果不匹配：${round2Event?.text}`);

	// 确认接收端复用同一个专用容器，未重复建容器，且追问轮次仍强制禁工具。
	const capsule2 = (await findTaskCapsule(b, taskId)).workspace.workspace;
	assert.equal(capsule2, capsule1, "同一任务追问必须复用同一个专用容器");
	const { subEntries } = await assertCapsuleIsolated(b, capsule2, taskId);
	assertToolsUnavailable(subEntries, ["bash"]);

	// 确认发端收到第二轮的自动 plugin 唤醒，且在 Delivery 之后产生了真实助手响应。
	const entriesAfterR2 = await eventually(
		() => entriesOf(a, origin.session, undefined, 100),
		(items) => {
			const deliveries = findDeliveryEntries(items, { kind: "task", id: taskId });
			return (
				deliveries.length > deliveriesBeforeR2 &&
				items.some((entry) => entry.kind === "pi.assistant" && entry.id > deliveries.at(-1).entry.id)
			);
		},
	);
	const latestDelivery = findDeliveryEntries(entriesAfterR2, { kind: "task", id: taskId }).at(-1);
	assert.equal(latestDelivery.author?.kind, "plugin");
	assert.equal(latestDelivery.author?.plugin, "posvdm.courier");

	// 对已有结果的任务执行 stop：保留原有 result 状态并写入 stop 事件，但此后必须拒绝合法 after 的追问。
	const stopDoneTask = await runCourierTool(a, origin.session, "stop", { id: taskId });
	assert.equal(stopDoneTask.ok, true, stopDoneTask.error);
	assert.equal(stopDoneTask.value.state, "result");
	assert.ok(stopDoneTask.value.events.some((item) => item.kind === "stop"));

	const followupAfterStopDone = await runCourierTool(a, origin.session, "followup", {
		key: "followup-after-stop-done",
		id: taskId,
		after: round2Event.id,
		text: "已停止的任务不应允许继续追问",
	});
	assert.equal(followupAfterStopDone.ok, false, "对已停止任务使用原合法 after 追问也必须被拒绝");

	// 3. 停止在途未执行任务：断网派发后立刻 stop，恢复联网后不得上传未发正文或启动远端容器产出结果。
	const sessionsOnBBeforeStop = new Set((await listLiveSessions(b)).map((ws) => ws.workspace));
	await setDefaultModel(b, ["已停止的任务绝不应产出此正文"]);

	await homes.stop();
	const queued = await runCourierTool(a, origin.session, "spawn", {
		key: "stop-before-run",
		to: "laptop",
		title: "停机前取消任务",
		text: "此任务将在送达前被停止",
	});
	assert.equal(queued.ok, true, queued.error);
	const stoppedId = queued.value.id;

	const stoppedCall = await runCourierTool(a, origin.session, "stop", { id: stoppedId });
	assert.equal(stoppedCall.ok, true, stoppedCall.error);
	assert.ok(["stopping", "stopped"].includes(stoppedCall.value.state), `停止后状态异常：${stoppedCall.value.state}`);

	await homes.restart();
	await eventually(
		async () => readCard(a, origin.session, { kind: "task", id: stoppedId }),
		(card) => card === null || ["stopped", "refused", "failed"].includes(card.task.state),
	);

	// 额外观察一个调度周期，确认接收端不会为已停止任务新建容器、不会产出结果，且停止后不可再追问。
	await wait(3500);
	const finalStoppedCard = await readCard(a, origin.session, { kind: "task", id: stoppedId });
	assert.ok(
		finalStoppedCard === null || ["stopped", "refused", "failed"].includes(finalStoppedCard.task.state),
		`停止后任务状态异常：${JSON.stringify(finalStoppedCard)}`,
	);
	assert.equal(finalStoppedCard?.task.events.some((item) => item.kind === "result") ?? false, false, "已停止任务不得产生 result");
	const tasksSnapshot = homes.snapshot().tasks ?? [];
	assert.equal(
		tasksSnapshot.some((item) => item.data.kind === "result" && item.data.task === stoppedId),
		false,
		"Homes 快照中已停止任务不得存在 result 事件",
	);
	if (finalStoppedCard === null) {
		assert.equal(
			tasksSnapshot.some((item) => item.id === stoppedId && item.data.kind === "dispatch"),
			false,
			"队列发送前已拦截的任务正文不得上传至 Homes",
		);
	}

	const sessionsOnBAfterStop = await listLiveSessions(b);
	const unexpectedCapsules = sessionsOnBAfterStop.filter((ws) => !sessionsOnBBeforeStop.has(ws.workspace));
	assert.deepEqual(unexpectedCapsules, [], "未曾启动就被停止的任务不应在接收端新建专用容器");

	const followupAfterOfflineStop = await runCourierTool(a, origin.session, "followup", {
		key: "followup-after-offline-stop",
		id: stoppedId,
		after: round2Event.id,
		text: "停止后的任务不应允许追问",
	});
	assert.equal(followupAfterOfflineStop.ok, false, "停止后的任务必须拒绝追问");
});
