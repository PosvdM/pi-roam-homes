import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { AgentConversation, AgentKind, SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	person,
	ROOT_CONVERSATION,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-roam/v1/worker";
import { Inbox } from "../packages/courier/contract.ts";
import { ctx, eventually, two } from "./roam.mjs";

const TOPIC_ID = /^desk\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

async function sync(node) {
	await node.call("manage", "sync");
	return eventually(
		() => node.call("manage", "status"),
		(v) => v.status !== "syncing",
	);
}

function toolScript(method, args) {
	return `try { return { ok: true, value: await tools.posvdm__courier__inbox__${method}(${JSON.stringify(args)}) }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }`;
}

function parseResult(result) {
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

async function runHarness(h, method, args) {
	h.respond([reply([fauxToolCall("codemode", { code: toolScript(method, args) })], { stopReason: "toolUse" }), reply("结束")]);
	assert.equal((await h.ask("执行信使操作", ctx)).status, "done");
	return parseResult(h.results().at(-1));
}

async function setDefaultModel(node, script) {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const provider = await testModelProvider(node.server, { workspace: store.pi, by, script }, ctx);
	const place = (await store.placesIn(store.pi, ctx)).find((p) => p.kind === SessionDefaultsKind.name);
	assert.ok(place, "缺少默认会话设置");
	const client = await node.server.client(by, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	await client.root(
		async (root) =>
			withTicks(await root.get(SessionDefaultsKind.contract, { workspace: store.pi, thing: place.thing }), "edit").setFields(
				{ model },
				root,
			),
		ctx,
	);
	return model;
}

async function entriesOf(node, session) {
	const by = await owner(node.server, ctx);
	const client = await node.server.client(by, ctx);
	return client.root(async (root) => {
		const conv = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
		return (await withTicks(conv, "read").entries({ limit: 50 }, root)).items;
	}, ctx);
}

function toolResultText(entry) {
	const msg = entry?.model?.[0];
	const parts = Array.isArray(msg?.content) ? msg.content : [];
	return {
		isError: !!msg?.isError,
		text: parts
			.filter((part) => part?.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n"),
	};
}

/** 通过服务端路由的真实工作进程在指定会话内调用信使工具，用于验证自动建出的会话和重启后的既有会话。 */
async function runInSession(node, session, method, args) {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const agentPlace = (await store.placesIn(session, ctx)).find((p) => p.kind === AgentKind.name);
	assert.ok(agentPlace, `会话 ${session} 缺少 Agent 对象`);
	const beforeEntries = await entriesOf(node, session);
	const beforeAssistants = beforeEntries.filter((e) => e.kind === "pi.assistant").length;
	const beforeResults = beforeEntries.filter((e) => e.kind === "pi.tool-result").length;
	const script = [...Array(beforeAssistants).fill("继续"), callAnswer("codemode", { code: toolScript(method, args) }), "结束"];
	const provider = await testModelProvider(node.server, { workspace: store.pi, by, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const client = await node.server.client(by, ctx);
	await client.root(
		async (root) =>
			withTicks(await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing }), "configure").setModel(
				{ conversation: ROOT_CONVERSATION, model },
				root,
			),
		ctx,
	);
	await client.root(async (root) => {
		const agent = await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing });
		await until(
			agent.conversations,
			({ rows }) => rows.find((item) => item.conversation === ROOT_CONVERSATION)?.model?.provider === provider,
			root,
		);
	}, ctx);
	await client.root(async (root) => {
		const conv = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
		await withTicks(conv, "send").submit({ parts: ["执行信使操作"], whenBusy: "steer", requestId: uuidv7() }, root);
	}, ctx);
	const afterEntries = await eventually(
		() => entriesOf(node, session),
		(items) =>
			items.filter((e) => e.kind === "pi.assistant").length >= beforeAssistants + 2 &&
			items.filter((e) => e.kind === "pi.tool-result").length > beforeResults,
	);
	const latest = afterEntries.filter((e) => e.kind === "pi.tool-result").at(-1);
	return parseResult(toolResultText(latest));
}

async function waitTopic(node, topicId) {
	const overview = await eventually(
		() => node.call("manage", "status"),
		(v) => v.topics.some((item) => item.id === topicId && item.session !== ""),
	);
	return overview.topics.find((item) => item.id === topicId);
}

test("按任务会话通信：同标题同键隔离、自动建私人会话、延迟回信不串、换绑、重启与旧信隔离", async (t) => {
	const { a, b } = await two(t, "courier", Inbox);

	// 1. 默认关闭；先在单一信箱模式留下历史旧信，验证切换后旧信隔离与回切恢复。
	const initial = await a.call("manage", "status");
	assert.equal(Boolean(initial.route.topics), false);
	assert.deepEqual(initial.topics, []);

	const legacyA = await a.harness();
	const legacyB = await b.harness();
	await a.call("manage", "route", { session: legacyA.session, notify: false });
	await b.call("manage", "route", { session: legacyB.session, notify: false });

	const legacySent = await runHarness(legacyA, "send", {
		to: "laptop",
		key: "legacy-1",
		kind: "help",
		text: "历史旧信正文",
	});
	assert.equal(legacySent.ok, true, legacySent.error);
	assert.equal(legacySent.value.topic, undefined);
	await sync(a);
	await sync(b);
	const legacyBefore = await runHarness(legacyB, "list", {});
	assert.equal(legacyBefore.ok, true, legacyBefore.error);
	assert.equal(legacyBefore.value.letters.length, 1);
	assert.equal(legacyBefore.value.letters[0].text, "历史旧信正文");

	// 启用 topics 时 session 必须为空；未启用时不允许换绑。
	await assert.rejects(a.call("manage", "route", { topics: true, session: legacyA.session, notify: false }));
	await assert.rejects(b.call("manage", "link", { topic: "desk/00000000-0000-7000-8000-000000000000", session: legacyB.session }));

	// 仅配置收端默认模型，保持 SessionDefaults.shared=true，以验证收端仍会显式创建私人会话。
	const defaultModelB = await setDefaultModel(b, ["若被主动调用则不应出现"]);
	await a.call("manage", "route", { topics: true, session: "", notify: false });
	await b.call("manage", "route", { topics: true, session: "", notify: false });

	// 2. 普通默认会话（shared:true）可用；未发信的新会话不读历史旧信，返回空列表。
	const h1 = await a.harness();
	const h2 = await a.harness();
	const storeA = await thingsStore(a.server.host, ctx);
	assert.equal((await storeA.workspace(h1.session, ctx))?.private, false);
	assert.equal((await storeA.workspace(h2.session, ctx))?.private, false);

	const emptyH1 = await runHarness(h1, "list", {});
	assert.equal(emptyH1.ok, true, emptyH1.error);
	assert.deepEqual(emptyH1.value.letters, []);

	// 两个新对话使用相同项目标题和相同 key，应区分出不同主题与不同信件 ID。
	const send1 = await runHarness(h1, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "一号任务内容",
	});
	const send2 = await runHarness(h2, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "二号任务内容",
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

	// 同一任务重复同 key 幂等；改正文被拒；新 key 复用同一主题且不改标题。
	const retry1 = await runHarness(h1, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		title: "同一项目",
		text: "一号任务内容",
	});
	assert.equal(retry1.ok, true, retry1.error);
	assert.equal(retry1.value.id, letter1.id);
	assert.equal(retry1.value.topic, letter1.topic);

	const conflict1 = await runHarness(h1, "send", {
		to: "laptop",
		key: "step-1",
		kind: "help",
		text: "试图篡改同一幂等键",
	});
	assert.equal(conflict1.ok, false);

	const follow1 = await runHarness(h1, "send", {
		to: "laptop",
		key: "step-2",
		kind: "help",
		title: "尝试改名",
		text: "一号任务补充说明",
	});
	assert.equal(follow1.ok, true, follow1.error);
	const letter1b = follow1.value;
	assert.equal(letter1b.topic, letter1.topic);
	assert.equal(letter1b.title, "同一项目");

	const statusA = await a.call("manage", "status");
	assert.equal(statusA.topics.length, 2);
	assert.equal(statusA.topics.find((item) => item.id === letter1.topic)?.session, h1.session);
	assert.equal(statusA.topics.find((item) => item.id === letter2.topic)?.session, h2.session);

	// 3. 收端同步后自动建两个独立私人会话，继承默认模型，notify:false 时不主动调用模型。
	await sync(a);
	await sync(b);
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

	// 等一轮确认 notify:false 下没有主动唤醒模型。
	await wait(1200);
	for (const session of [recv1, recv2]) {
		const entries = await entriesOf(b, session);
		assert.equal(
			entries.some((e) => e.kind === "pi.assistant"),
			false,
			"关闭 notify 时不应主动调用模型",
		);
		assert.doesNotMatch(JSON.stringify(entries), /信使有新信件/);
	}

	// 本地列表严格按主题隔离，且不可跨主题回复。
	const listB1 = await runInSession(b, recv1, "list", {});
	assert.equal(listB1.ok, true, listB1.error);
	assert.deepEqual(listB1.value.letters.map((l) => l.id).sort(), [letter1.id, letter1b.id].sort());
	assert.doesNotMatch(JSON.stringify(listB1.value.letters), /二号任务内容|历史旧信正文/);

	const listB2 = await runInSession(b, recv2, "list", {});
	assert.equal(listB2.ok, true, listB2.error);
	assert.deepEqual(
		listB2.value.letters.map((l) => l.id),
		[letter2.id],
	);
	assert.doesNotMatch(JSON.stringify(listB2.value.letters), /一号任务内容|历史旧信正文/);

	const crossReply = await runInSession(b, recv1, "respond", {
		id: letter2.id,
		action: "reply",
		text: "越权回复二号",
	});
	assert.equal(crossReply.ok, false);

	// 二号先回信，一号较早任务延迟回信：各自回到原会话，互不串信。
	const reply2 = await runInSession(b, recv2, "respond", {
		id: letter2.id,
		action: "reply",
		text: "二号先回复",
	});
	assert.equal(reply2.ok, true, reply2.error);
	await sync(b);
	await sync(a);

	const h2AfterReply2 = await runHarness(h2, "list", {});
	assert.equal(h2AfterReply2.ok, true, h2AfterReply2.error);
	assert.equal(h2AfterReply2.value.letters[0].state, "replied");
	assert.match(JSON.stringify(h2AfterReply2.value.letters), /二号先回复/);

	const h1BeforeDelayed = await runHarness(h1, "list", {});
	assert.equal(h1BeforeDelayed.ok, true, h1BeforeDelayed.error);
	assert.equal(h1BeforeDelayed.value.letters.find((l) => l.id === letter1.id)?.state, "received");
	assert.doesNotMatch(JSON.stringify(h1BeforeDelayed.value.letters), /二号先回复/);

	const reply1 = await runInSession(b, recv1, "respond", {
		id: letter1.id,
		action: "reply",
		text: "一号延迟回复",
	});
	assert.equal(reply1.ok, true, reply1.error);
	await sync(b);
	await sync(a);

	const h1AfterDelayed = await runHarness(h1, "list", {});
	assert.equal(h1AfterDelayed.ok, true, h1AfterDelayed.error);
	const got1 = h1AfterDelayed.value.letters.find((l) => l.id === letter1.id);
	assert.equal(got1?.state, "replied");
	assert.match(JSON.stringify(got1), /一号延迟回复/);

	const h2StillClean = await runHarness(h2, "list", {});
	assert.equal(h2StillClean.ok, true, h2StillClean.error);
	assert.equal(h2StillClean.value.letters.length, 1);
	assert.doesNotMatch(JSON.stringify(h2StillClean.value.letters), /一号延迟回复/);

	// 4. 换绑边界校验与转交：原会话不可再读取/回复，新普通会话接管同一主题。
	const targetB = await b.harness();
	assert.equal((await storeB.workspace(targetB.session, ctx))?.private, false);

	await assert.rejects(b.call("manage", "link", { topic: letter1.topic, session: "" }));
	await assert.rejects(b.call("manage", "link", { topic: letter1.topic, session: storeB.pi }));
	await assert.rejects(b.call("manage", "link", { topic: "desk/00000000-0000-7000-8000-000000000000", session: targetB.session }));
	await assert.rejects(b.call("manage", "link", { topic: letter1.topic, session: recv2 }));

	const relinked = await b.call("manage", "link", { topic: letter1.topic, session: targetB.session });
	assert.equal(relinked.topics.find((item) => item.id === letter1.topic)?.session, targetB.session);

	const oldList = await runInSession(b, recv1, "list", {});
	assert.equal(oldList.ok, true, oldList.error);
	assert.deepEqual(oldList.value.letters, []);

	const oldRespond = await runInSession(b, recv1, "respond", {
		id: letter1b.id,
		action: "reply",
		text: "旧会话不应再能回复",
	});
	assert.equal(oldRespond.ok, false);

	const newList = await runHarness(targetB, "list", {});
	assert.equal(newList.ok, true, newList.error);
	assert.deepEqual(newList.value.letters.map((l) => l.id).sort(), [letter1.id, letter1b.id].sort());

	const newRespond = await runHarness(targetB, "respond", {
		id: letter1b.id,
		action: "reply",
		text: "换绑后新会话回复",
	});
	assert.equal(newRespond.ok, true, newRespond.error);
	await sync(b);
	await sync(a);
	const h1GotNewReply = await runHarness(h1, "list", { id: letter1b.id });
	assert.equal(h1GotNewReply.ok, true, h1GotNewReply.error);
	assert.equal(h1GotNewReply.value.letters[0]?.state, "replied");
	assert.match(JSON.stringify(h1GotNewReply.value.letters[0]), /换绑后新会话回复/);

	// 5. 重启双方实例：保留主题模式与换绑后的映射，原发端继续发信复用同一主题且不重复建会话。
	const h1Session = h1.session;
	const targetBSession = targetB.session;
	const legacyBSession = legacyB.session;
	await a.restart();
	await b.restart();

	const afterRestartA = await a.call("manage", "status");
	const afterRestartB = await b.call("manage", "status");
	assert.equal(afterRestartA.route.topics, true);
	assert.equal(afterRestartB.route.topics, true);
	assert.equal(afterRestartB.topics.find((item) => item.id === letter1.topic)?.session, targetBSession);
	assert.equal(afterRestartB.topics.find((item) => item.id === letter2.topic)?.session, recv2);

	const afterRestartSend = await runInSession(a, h1Session, "send", {
		to: "laptop",
		key: "step-3",
		kind: "help",
		text: "重启后延续原任务",
	});
	assert.equal(afterRestartSend.ok, true, afterRestartSend.error);
	assert.equal(afterRestartSend.value.topic, letter1.topic);

	await sync(a);
	await sync(b);
	assert.equal((await b.call("manage", "status")).topics.length, 2);

	const targetAfterRestart = await runInSession(b, targetBSession, "list", {});
	assert.equal(targetAfterRestart.ok, true, targetAfterRestart.error);
	assert.match(JSON.stringify(targetAfterRestart.value.letters), /重启后延续原任务/);

	// 6. 切回单一信箱模式：原会话仍可读旧信，且看不到主题信。
	await b.call("manage", "route", { topics: false, session: legacyBSession, notify: false });
	const legacyRestored = await runInSession(b, legacyBSession, "list", {});
	assert.equal(legacyRestored.ok, true, legacyRestored.error);
	assert.equal(legacyRestored.value.letters.length, 1);
	assert.equal(legacyRestored.value.letters[0].text, "历史旧信正文");
	assert.doesNotMatch(JSON.stringify(legacyRestored.value.letters), /一号任务内容|二号任务内容|重启后延续原任务/);
});

test("按任务会话通信：独立提醒开关唤醒自动会话与单人边界限制", async (t) => {
	const { a, b } = await two(t, "courier", Inbox);

	await setDefaultModel(b, ["收到主题提醒"]);
	await a.call("manage", "route", { topics: true, session: "", notify: false });
	await b.call("manage", "route", { topics: true, session: "", notify: true });

	const h1 = await a.harness();
	const sent = await runHarness(h1, "send", {
		to: "laptop",
		key: "wake-1",
		kind: "help",
		title: "提醒验证",
		text: "不应拼进提醒提示的正文内容",
	});
	assert.equal(sent.ok, true, sent.error);
	const topicId = sent.value.topic;

	await sync(a);
	await sync(b);
	const mapped = await waitTopic(b, topicId);
	const noticed = await eventually(
		() => entriesOf(b, mapped.session),
		(items) => items.some((e) => e.kind === "pi.assistant"),
	);
	assert.match(JSON.stringify(noticed), /信使有新信件/);
	assert.doesNotMatch(JSON.stringify(noticed), /不应拼进提醒提示的正文内容/);

	// 单人边界：加入其他成员后，会话工具、非所有者管理与换绑均被拒绝。
	const otherA = await a.harness();
	const guest = await person(a.server, { name: "Guest", in: [h1.workspace], role: "viewer" }, ctx);
	const guestClient = await a.server.client(guest, ctx);

	const blockedList = await runHarness(h1, "list", {});
	assert.equal(blockedList.ok, false);
	assert.match(blockedList.error, /单人|仅自己|forbidden|无权/);

	const blockedSend = await runHarness(otherA, "send", {
		to: "laptop",
		key: "blocked-1",
		kind: "help",
		text: "多成员实例不应允许发信",
	});
	assert.equal(blockedSend.ok, false);
	assert.match(blockedSend.error, /单人|仅自己|forbidden|无权/);

	await assert.rejects(a.call("manage", "link", { topic: topicId, session: otherA.session }, guestClient));
	await assert.rejects(a.call("manage", "link", { topic: topicId, session: otherA.session }));
	await assert.rejects(a.call("manage", "route", { topics: true, session: "", notify: false }));
});
