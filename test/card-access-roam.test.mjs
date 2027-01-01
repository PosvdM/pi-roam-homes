import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { drawnInput } from "@earendil-works/pi-roam/v1/harness";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { deliver } from "../packages/courier/card-access.ts";
import { CardWriter } from "../packages/courier/card-access-contract.ts";
import { Cards, Delivery } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { Reports } from "../packages/courier/work-contract.ts";
import { capsuleWorld } from "./courier-capsule-fixture.mjs";
import { ctx, entriesOf, eventually, runCodeModeInSession, setDefaultModel, twoHomes, workspaceSession } from "./homes-roam.mjs";

async function tool(node, session, method, args) {
	const code = `return await tools.posvdm__courier__inbox__${method}(${JSON.stringify(args)});`;
	const { text, isError } = await runCodeModeInSession(node, session, code);
	assert.equal(isError, false, text);
	return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}
const get = (client, session, id, kind = "mail") =>
	client.root(async (root) => (await root.get(Cards, { session })).get({ kind, id }, root), ctx);
/** 会话中显示的卡片引用。唤醒模型的卡片以输入形式写入，其余直接写入。 */
const cards = (entries) =>
	entries.filter(({ kind }) => kind === Delivery.kind).map((entry) => drawnInput(entry)?.data ?? entry.data);
const answers = (entries) => entries.filter(({ kind }) => kind === "pi.assistant").length;

test("来信在双方会话中显示原文卡片：关闭提醒时不运行模型，其他会话和成员不可读", async (t) => {
	const { a, b } = await twoHomes(t, "courier", Inbox);
	await setDefaultModel(b, ["不应被唤醒"]);
	for (const node of [a, b]) await node.call("manage", "route", { topics: true, session: "", notify: false });
	const store = await thingsStore(a.server.host, ctx);
	const sender = await workspaceSession(a, store.pi, ["准备"], { name: "发起" });
	const other = await workspaceSession(a, store.pi, ["准备"], { name: "无关" });
	const body = `第一行\n${"长文".repeat(2900)}\n末行`;
	const sent = await tool(a, sender.session, "send", { to: "laptop", key: "one", kind: "message", title: "演示", text: body });

	const { session: receiver } = await eventually(
		async () => (await b.call("manage", "status")).topics[0],
		(topic) => !!topic?.session,
	);
	const first = await eventually(
		() => entriesOf(b, receiver),
		(entries) => cards(entries).length > 0,
	);
	assert.deepEqual(cards(first), [{ kind: "mail", id: sent.id }]);
	assert.doesNotMatch(JSON.stringify(first), /第一行|演示/);

	const [clientA, clientB] = await Promise.all([a, b].map(async ({ server }) => server.client(await owner(server, ctx), ctx)));
	for (const [client, session] of [
		[clientA, sender.session],
		[clientB, receiver],
	]) {
		const view = await get(client, session, sent.id);
		assert.equal(view.letter.text, body);
	}
	assert.equal(await get(clientA, other.session, sent.id), null);
	assert.equal(await get(clientA, sender.session, "laptop/none"), null);
	assert.equal(await get(clientA, sender.session, sent.id, "task"), null);

	// 卡片只供所有者查看，写入只接受本机服务端。
	const guest = await a.server.client(await person(a.server, { name: "访客" }, ctx), ctx);
	await assert.rejects(get(guest, sender.session, sent.id), { code: "forbidden" });
	const write = (client, session) =>
		client.root(
			async (root) => (await root.get(CardWriter, { session })).show({ ref: { kind: "mail", id: "x" }, requestId: "x" }, root),
			ctx,
		);
	await assert.rejects(write(clientB, receiver), { code: "forbidden" });

	// 超过两轮投递和一次重启后仍只有一张卡片，模型没有运行。
	await wait(7000);
	await b.restart();
	await wait(4000);
	const later = await entriesOf(b, receiver);
	assert.deepEqual([cards(later).length, answers(later)], [1, 0]);
});

test("开启提醒后每封来信各有一张卡片，提示不含正文，新增邀请后卡片不可读", async (t) => {
	const { a, b } = await twoHomes(t, "courier", Inbox);
	await a.call("manage", "route", { topics: true, session: "", notify: false });
	await b.call("manage", "route", { topics: true, session: "", notify: false });
	const store = await thingsStore(b.server.host, ctx);
	const from = await workspaceSession(a, (await thingsStore(a.server.host, ctx)).pi, ["准备"], { name: "发起" });
	const first = await tool(a, from.session, "send", { to: "laptop", key: "k0", kind: "message", title: "演示", text: "首封" });
	await eventually(async () => (await b.call("use", "list", { id: first.id })).letters.length === 1);
	const to = await workspaceSession(b, store.pi, ["已读"], { name: "收信" });
	await b.call("manage", "link", { topic: first.topic, session: to.session });
	await b.call("manage", "route", { topics: true, session: "", notify: true });
	const ids = [];
	for (const key of ["k1", "k2", "k3"])
		ids.push((await tool(a, from.session, "send", { to: "laptop", key, kind: "message", text: `秘密正文 ${key}` })).id);
	const entries = await eventually(
		() => entriesOf(b, to.session),
		(items) => cards(items).length >= 3 && answers(items) > 0,
	);
	assert.deepEqual(
		cards(entries).map(({ id }) => id),
		ids,
	);
	assert.match(JSON.stringify(entries), /信使有新信件/);
	assert.doesNotMatch(JSON.stringify(entries), /秘密正文/);

	const by = await owner(b.server, ctx);
	const client = await b.server.client(by, ctx);
	assert.equal((await get(client, to.session, ids[0])).letter.text, "秘密正文 k1");
	await store.createInvite({ workspace: to.session, role: "viewer", by: { kind: "person", person: by.person } }, ctx);
	assert.equal(await get(client, to.session, ids[0]), null);
});

test("任务会话中只显示卡片：不运行模型，不破坏隔离，其他身份不能回传结果", async (t) => {
	const world = await capsuleWorld(t, { plugins: [resolve(process.env.HOMES_PACKED_DIR ?? "dist", "courier")] });
	const session = await world.create("演示任务");
	const card = { session, ref: { kind: "task", id: "desk/演示" }, requestId: "courier:task:demo" };
	for (let i = 0; i < 2; i++) assert.equal(await deliver(world.server.host, card, () => true, ctx), true);
	assert.equal(await deliver(world.server.host, { ...card, requestId: "courier:task:other" }, () => false, ctx), false);
	const entries = await entriesOf(world, session);
	assert.deepEqual([cards(entries), answers(entries)], [[card.ref], 0]);
	assert.deepEqual(await world.requests(), []);
	assert.equal(await world.check(session), true);

	const round = { task: "desk/演示", round: "desk/演示" };
	const lease = async (root) => (await root.get(Reports, { session })).lease(round, root);
	const client = await world.server.client(await owner(world.server, ctx), ctx);
	await assert.rejects(world.root(lease), { code: "forbidden" });
	await assert.rejects(client.root(lease, ctx), { code: "forbidden" });

	await world.place(world.pi, "move", (place, root) => place.archiveWorkspace({ workspace: session, archived: true }, root));
	await assert.rejects(
		deliver(world.server.host, { ...card, requestId: "courier:task:late" }, () => true, ctx),
		/已归档/,
	);
});
