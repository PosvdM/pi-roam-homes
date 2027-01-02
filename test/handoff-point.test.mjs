import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { CompactionEntry, checkValue, until, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { deliver } from "../packages/courier/card-access.ts";
import { Handoff, Inbox } from "../packages/courier/contract.ts";
import { HandoffPoint } from "../packages/courier/handoff-point.ts";
import { ctx, eventually, sessionWorker } from "./roam.mjs";

async function courierServer(t) {
	const plugin = resolve(process.env.HOMES_PACKED_DIR ?? "dist", "courier");
	const server = await testServer(
		{ plugins: [plugin, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [] },
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		assert.deepEqual(server.errors, []);
	});
	return server;
}

test("交接位置只能由本机服务端取自当前主对话，插件提醒不能冒充真人", async (t) => {
	const server = await courierServer(t);
	const { session, ask, entries } = await sessionWorker({ server }, [
		callAnswer("codemode", { code: 'return await api("posvdm__courier__inbox")' }),
		"确认",
		"仅查看",
	]);
	const ownerClient = await server.client(await owner(server, ctx), ctx);
	const agent = await server.client({ kind: "worker", session }, ctx);
	const read = (client, initiating) =>
		client.root(async (root) => (await root.get(HandoffPoint, { session })).current({ initiating }, root), ctx);
	await ask("请把这次讨论交接给另一台设备");
	const conversation = await eventually(entries, (items) => items.filter((x) => x.kind === "pi.assistant").length >= 2);
	const output = JSON.stringify(conversation.find((x) => x.kind === "pi.tool-result")?.model);
	assert.match(output, /handoff_status\b/);
	assert.match(output, /handoff\b/);
	assert.doesNotMatch(output, /handoffAccess|handoffPolicy/);
	const source = await read(server.host, true);
	assert.equal(source.conversation, ROOT_CONVERSATION);
	assert.ok(source.entry > 0);
	assert.deepEqual(Object.keys(source).sort(), ["conversation", "entry"]);
	for (const client of [agent, ownerClient]) await assert.rejects(read(client, false), { code: "forbidden" });
	const task = {
		key: "test",
		to: "laptop",
		text: "核对",
		checklist: { authorization: "用户", revision: "1", changes: "无", files: "无", progress: "完成" },
	};
	assert.equal(checkValue(Handoff, task), undefined);
	assert.ok(checkValue(Handoff, { ...task, point: source }));
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: Inbox.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const { pi } = await thingsStore(server.host, ctx);
	await agent.root(async (root) => {
		const held = await root.get(Inbox.contract, { workspace: session, thing });
		assert.equal(withTicks(held, "manage"), undefined);
	}, ctx);
	await ownerClient.root(async (root) => {
		const held = await root.get(Inbox.contract, { workspace: pi, thing });
		assert.equal((await withTicks(held, "manage").handoffAccess({}, root)).supported, false);
		await assert.rejects(withTicks(held, "use").handoff(task, root), { code: "forbidden" });
	}, ctx);
	await deliver(
		server.host,
		{ session, ref: { kind: "mail", id: "desk/example" }, requestId: "courier:fake-reminder", text: "仅作提醒" },
		() => true,
		ctx,
	);
	await eventually(entries, (items) => items.filter((x) => x.kind === "pi.assistant").length >= 3);
	await assert.rejects(read(server.host, true), { code: "forbidden" });
	const target = await read(server.host, false);
	assert.ok(target.entry > source.entry);
});

test("主对话压缩后按实际输入核对发起人，不把摘要当作真人或插件的输入", async (t) => {
	const server = await courierServer(t);
	const { session, ask, entries } = await sessionWorker({ server }, ["已核对"]);
	const client = await server.client(await owner(server, ctx), ctx);
	const store = await thingsStore(server.host, ctx);
	const { thing } = (await store.placesIn(session, ctx)).find((p) => p.kind === AgentKind.name);
	const conversation = ROOT_CONVERSATION;
	// 让短对话也能触发 Durable 的真实压缩，无需构造长消息。
	await client.root(async (root) => {
		const agent = await root.get(AgentKind.contract, { workspace: session, thing });
		await withTicks(agent, "configure").setCompaction({ conversation, compaction: { keepRecentTokens: 0 } }, root);
	}, ctx);
	const read = () =>
		server.host.root(async (root) => (await root.get(HandoffPoint, { session })).current({ initiating: true }, root), ctx);
	const compact = async (count) => {
		await client.root(
			async (root) => withTicks(await root.get(AgentConversation, { session, conversation }), "configure").compact({}, root),
			ctx,
		);
		const records = await eventually(entries, (items) => items.filter(CompactionEntry.is).length === count);
		const summary = records.findLast(CompactionEntry.is);
		assert.equal(summary.model[0].role, "user");
		return summary.id;
	};
	await ask("请交接给另一台设备");
	const before = await read();
	const summary = await compact(1);
	const after = await read();
	assert.equal(after.conversation, before.conversation);
	assert.ok(after.entry >= summary && summary > before.entry);
	const card = { session, ref: { kind: "mail", id: "desk/example" }, requestId: "courier:compaction-reminder", text: "仅作提醒" };
	await eventually(() => deliver(server.host, card, () => true, ctx));
	await eventually(entries, (items) => items.filter((x) => x.kind === "pi.assistant").length >= 2);
	await compact(2);
	await assert.rejects(read(), { code: "forbidden" });
});
