import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Inbox } from "../packages/courier/contract.ts";
import {
	ctx,
	entriesOf,
	eventually,
	makeProject,
	runCodeModeInSession,
	setDefaultModel,
	twoHomes,
	workspaceSession,
} from "./homes-roam.mjs";

const TOPIC_ID = /^desk\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function inboxCode(method, args) {
	return `try { return { ok: true, value: await tools.posvdm__courier__inbox__${method}(${JSON.stringify(args)}) }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }`;
}

function parseToolResult(result) {
	const text = result?.text ?? "";
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (result?.isError || start < 0 || end < start) return { ok: false, error: text };
	try {
		return JSON.parse(text.slice(start, end + 1));
	} catch {
		return { ok: false, error: text };
	}
}

async function runInbox(node, session, method, args) {
	return parseToolResult(await runCodeModeInSession(node, session, inboxCode(method, args), "执行信使操作"));
}

async function waitTopic(node, topicId) {
	const overview = await eventually(
		() => node.call("manage", "status"),
		(v) => v.topics.some((item) => item.id === topicId && item.session !== ""),
	);
	return overview.topics.find((item) => item.id === topicId);
}

async function waitLetterState(node, id, state) {
	return eventually(
		async () => (await node.call("use", "list", { id })).letters[0],
		(letter) => letter?.state === state,
	);
}

test("Homes 按任务分信：同一项目两会话同标题同幂等键各自投递、收件默认不唤醒与迟回不串", async (t) => {
	const { a, b, homes, tokens } = await twoHomes(t, "courier", Inbox);

	// 1. Homes 模式下默认关闭按任务分信与提醒，状态报告 transport 与在线设备列表。
	const initialA = await a.call("manage", "status");
	const initialB = await b.call("manage", "status");
	assert.equal(initialA.transport, "homes");
	assert.equal(initialB.transport, "homes");
	assert.equal(Boolean(initialA.route.topics), false);
	assert.equal(Boolean(initialB.route.topics), false);
	assert.equal(initialA.route.notify, false);
	assert.equal(initialB.route.notify, false);
	assert.deepEqual(initialA.topics, []);
	assert.deepEqual(initialB.topics, []);
	assert.equal(initialA.devices?.[0]?.device, "desk");
	assert.equal(initialB.devices?.[0]?.device, "laptop");

	// 收端先配置默认脚本模型并保持提醒关闭，用于验证自动新建私人会话后默认不唤醒模型。
	const defaultModelB = await setDefaultModel(b, ["若被主动唤醒则不应出现"]);
	await a.call("manage", "route", { topics: true, session: "", notify: false });
	await b.call("manage", "route", { topics: true, session: "", notify: false });

	// 2. 在发端同一个项目工作区下创建两个会话，使用相同标题和相同幂等键发信。
	const project = await makeProject(a, "同一项目");
	const s1 = await workspaceSession(a, project, ["准备一号"], { name: "同一项目" });
	const s2 = await workspaceSession(a, project, ["准备二号"], { name: "同一项目" });

	const send1 = await runInbox(a, s1.session, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "一号任务：检查构建脚本",
	});
	const send2 = await runInbox(a, s2.session, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "二号任务：核对备份路径",
	});
	assert.equal(send1.ok, true, send1.error);
	assert.equal(send2.ok, true, send2.error);
	const letter1 = send1.value;
	const letter2 = send2.value;
	assert.match(letter1.topic, TOPIC_ID);
	assert.match(letter2.topic, TOPIC_ID);
	assert.notEqual(letter1.topic, letter2.topic);
	assert.notEqual(letter1.id, letter2.id);
	assert.equal(letter1.title, "同一项目");
	assert.equal(letter2.title, "同一项目");

	// 同会话重复同幂等键幂等返回原信；同键修改正文被拒绝。
	const retry1 = await runInbox(a, s1.session, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "一号任务：检查构建脚本",
	});
	assert.equal(retry1.ok, true, retry1.error);
	assert.equal(retry1.value.id, letter1.id);
	assert.equal(retry1.value.topic, letter1.topic);

	const conflict1 = await runInbox(a, s1.session, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "试图篡改同一幂等键",
	});
	assert.equal(conflict1.ok, false);

	// 3. Homes 自动推送至收端后，各自建立独立私人会话且默认不唤醒。
	const topicB1 = await waitTopic(b, letter1.topic);
	const topicB2 = await waitTopic(b, letter2.topic);
	const recv1 = topicB1.session;
	const recv2 = topicB2.session;
	assert.notEqual(recv1, recv2);

	const storeB = await thingsStore(b.server.host, ctx);
	const ws1 = await storeB.workspace(recv1, ctx);
	const ws2 = await storeB.workspace(recv2, ctx);
	assert.equal(ws1?.private, true);
	assert.equal(ws2?.private, true);
	assert.match(ws1?.name ?? "", /同一项目/);
	assert.match(ws2?.name ?? "", /同一项目/);

	const byB = await owner(b.server, ctx);
	const clientB = await b.server.client(byB, ctx);
	for (const session of [recv1, recv2]) {
		const agentPlace = (await storeB.placesIn(session, ctx)).find((p) => p.kind === AgentKind.name);
		assert.ok(agentPlace);
		const model = await clientB.root(
			async (root) => (await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing })).model.value,
			ctx,
		);
		assert.equal(model?.provider, defaultModelB.provider);
	}

	// 等待超过一轮投递周期，确认 notify:false 时没有向新建会话发送提醒或触发模型。
	await wait(3500);
	for (const session of [recv1, recv2]) {
		const entries = await entriesOf(b, session);
		assert.equal(
			entries.some((e) => e.kind === "pi.assistant"),
			false,
			"关闭提醒时新建会话不应被主动唤醒",
		);
		assert.doesNotMatch(JSON.stringify(entries), /信使有新信件|若被主动唤醒则不应出现/);
	}

	// 4. 收端按主题严格隔离，且不可跨主题回复。
	const listB1 = await runInbox(b, recv1, "list", {});
	assert.equal(listB1.ok, true, listB1.error);
	assert.deepEqual(
		listB1.value.letters.map((l) => l.id),
		[letter1.id],
	);
	assert.doesNotMatch(JSON.stringify(listB1.value.letters), /二号任务：核对备份路径/);

	const listB2 = await runInbox(b, recv2, "list", {});
	assert.equal(listB2.ok, true, listB2.error);
	assert.deepEqual(
		listB2.value.letters.map((l) => l.id),
		[letter2.id],
	);
	assert.doesNotMatch(JSON.stringify(listB2.value.letters), /一号任务：检查构建脚本/);

	const crossReply = await runInbox(b, recv1, "respond", {
		id: letter2.id,
		action: "reply",
		text: "越权回复二号",
	});
	assert.equal(crossReply.ok, false);

	// 5. 二号先回信，一号延迟回信：经 Homes 自动同步后各自回到原会话，互不串信。
	const reply2 = await runInbox(b, recv2, "respond", {
		id: letter2.id,
		action: "reply",
		text: "二号任务先回：路径已核对",
	});
	assert.equal(reply2.ok, true, reply2.error);

	await waitLetterState(a, letter2.id, "replied");
	const s2AfterReply2 = await runInbox(a, s2.session, "list", {});
	assert.equal(s2AfterReply2.ok, true, s2AfterReply2.error);
	assert.equal(s2AfterReply2.value.letters[0]?.state, "replied");
	assert.match(JSON.stringify(s2AfterReply2.value.letters), /二号任务先回：路径已核对/);

	// 此时一号尚未回复，应只处于已收达状态且不含二号回复。
	await waitLetterState(a, letter1.id, "received");
	const s1BeforeDelayed = await runInbox(a, s1.session, "list", {});
	assert.equal(s1BeforeDelayed.ok, true, s1BeforeDelayed.error);
	assert.equal(s1BeforeDelayed.value.letters.find((l) => l.id === letter1.id)?.state, "received");
	assert.doesNotMatch(JSON.stringify(s1BeforeDelayed.value.letters), /二号任务先回：路径已核对/);

	const reply1 = await runInbox(b, recv1, "respond", {
		id: letter1.id,
		action: "reply",
		text: "一号任务迟回：脚本已修好",
	});
	assert.equal(reply1.ok, true, reply1.error);

	await waitLetterState(a, letter1.id, "replied");
	const s1AfterDelayed = await runInbox(a, s1.session, "list", {});
	assert.equal(s1AfterDelayed.ok, true, s1AfterDelayed.error);
	assert.equal(s1AfterDelayed.value.letters.find((l) => l.id === letter1.id)?.state, "replied");
	assert.match(JSON.stringify(s1AfterDelayed.value.letters), /一号任务迟回：脚本已修好/);
	assert.doesNotMatch(JSON.stringify(s1AfterDelayed.value.letters), /二号任务先回：路径已核对/);

	const s2StillClean = await runInbox(a, s2.session, "list", {});
	assert.equal(s2StillClean.ok, true, s2StillClean.error);
	assert.equal(s2StillClean.value.letters.length, 1);
	assert.doesNotMatch(JSON.stringify(s2StillClean.value.letters), /一号任务迟回：脚本已修好/);

	// 6. 服务端快照包含信件与回复，且绝不含设备令牌。
	const snapshot = homes.snapshot();
	const rawSnapshot = JSON.stringify(snapshot);
	assert.match(rawSnapshot, /一号任务：检查构建脚本/);
	assert.match(rawSnapshot, /二号任务先回：路径已核对/);
	assert.match(rawSnapshot, /一号任务迟回：脚本已修好/);
	assert.equal(rawSnapshot.includes(tokens.desk), false, "快照不应包含 desk 令牌");
	assert.equal(rawSnapshot.includes(tokens.laptop), false, "快照不应包含 laptop 令牌");
});
