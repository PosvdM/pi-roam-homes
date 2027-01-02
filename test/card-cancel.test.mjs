import assert from "node:assert/strict";
import test from "node:test";
import { until, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { CancelHandoff } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { checklist } from "./card-page-fixtures.mjs";
import { ctx, entriesOf, eventually, runCodeModeInSession, setDefaultModel, twoHomes, workspaceSession } from "./homes-roam.mjs";

const call = (client, session, method, args) =>
	client.root(async (root) => (await root.get(CancelHandoff, { session }))[method](args, root), ctx);
const letter = async (node, id) => (await node.call("use", "list", { id })).letters[0];
const access = async (node) => (await node.call("manage", "handoffAccess")).peers[0];

async function allow(node, send, receive) {
	const { peer, revision } = await access(node);
	await node.call("manage", "handoffPolicy", { peer, revision, send, receive });
}

async function tool(node, session, name, args) {
	const code = `return await tools.posvdm__courier__inbox__${name}(${JSON.stringify(args)});`;
	const result = await runCodeModeInSession(node, session, code, "请按测试步骤与 laptop 交接");
	assert.equal(result.isError, false, result.text);
	return JSON.parse(result.text.slice(result.text.indexOf("{"), result.text.lastIndexOf("}") + 1));
}

test("交接卡片的专用取消入口只允许原会话的单人所有者取消已核对的本机交接", async (t) => {
	const { a, b } = await twoHomes(t, "courier", Inbox);
	await setDefaultModel(b, ["只查看", "等待"]);
	for (const node of [a, b]) await node.call("manage", "route", { topics: true, session: "", notify: true });
	await allow(a, true, false);
	await allow(b, false, true);
	await eventually(
		() => access(a),
		(p) => p?.canSend,
	);
	const store = await thingsStore(a.server.host, ctx);
	const by = await owner(a.server, ctx);
	const client = await a.server.client(by, ctx);
	const other = await b.server.client(await owner(b.server, ctx), ctx);
	const newSession = async () => (await workspaceSession(a, store.pi, ["准备"], { shared: false })).session;
	const launch = async () => {
		const session = await newSession();
		const { id, topic } = await tool(a, session, "handoff", { key: "auto", to: "laptop", text: "请核对", checklist });
		await eventually(
			() => letter(a, id),
			(item) => item?.state === "received",
		);
		const candidate = { id, state: "received" };
		const check = await eventually(() => call(client, session, "check", candidate));
		assert.ok(check?.revision);
		return { session, id, topic, candidate, request: { ...candidate, revision: check.revision } };
	};
	const { session, id, topic, candidate, request } = await launch();
	const receiver = await eventually(async () => (await b.call("manage", "status")).topics.find((row) => row.id === topic)?.session);
	const worker = await a.server.client({ kind: "worker", session }, ctx);
	const unrelated = await newSession();
	for (const [who, where] of [
		[other, receiver],
		[client, unrelated],
		[worker, session],
		[a.server.host, session],
	]) {
		await assert.rejects(call(who, where, "cancel", request), { code: "forbidden" });
	}
	assert.equal(await call(other, receiver, "check", candidate), null);
	await assert.rejects(call(client, session, "cancel", { ...request, action: "release", text: "伪造理由" }), { code: "invalid" });
	await assert.rejects(call(client, session, "cancel", { ...request, revision: "z".repeat(64) }), { code: "forbidden" });
	await assert.rejects(call(client, session, "cancel", { ...request, state: "sent" }), { code: "forbidden" });
	await call(client, session, "cancel", request);
	await assert.rejects(call(client, session, "cancel", request), { code: "forbidden" });
	const cancelled = await eventually(
		() => letter(b, id),
		(item) => item?.state === "cancelled",
	);
	assert.equal(cancelled.steps.at(-1).text, "发起设备的所有者申请取消交接。");
	assert.equal(cancelled.steps.filter((step) => step.action === "cancel").length, 1);
	// 提交放行后即便页面还停留在 ready，已打开的确认也不能绕过最新步骤。
	const releasing = await launch();
	const receiving = await eventually(
		async () => (await b.call("manage", "status")).topics.find((row) => row.id === releasing.topic)?.session,
	);
	const act = async (node, target, action) => {
		const caller = await node.server.client({ kind: "worker", session: target }, ctx);
		const thing = await node.server.host.root(
			async (root) => until((await root.get(OneThing, { kind: Inbox.name })).thing, (id) => !!id, root),
			ctx,
		);
		return caller.root(
			async (root) =>
				withTicks(await root.get(Inbox.contract, { workspace: target, thing }), "use").respond(
					{ id: releasing.id, action, text: "核对完成", checklist },
					root,
				),
			ctx,
		);
	};
	await eventually(
		() => entriesOf(b, receiving),
		(items) => items.some((item) => item.kind === "pi.assistant"),
	);
	await act(b, receiving, "ready");
	await eventually(
		() => letter(a, releasing.id),
		(item) => item?.state === "ready",
	);
	await assert.rejects(call(client, releasing.session, "cancel", releasing.request), { code: "forbidden" });
	const ready = { id: releasing.id, state: "ready" };
	const checked = await eventually(() => call(client, releasing.session, "check", ready));
	assert.ok(checked?.revision);
	await act(a, releasing.session, "release");
	await assert.rejects(call(client, releasing.session, "cancel", { ...ready, revision: checked.revision }), { code: "forbidden" });
	await eventually(
		() => letter(a, releasing.id),
		(item) => item?.state === "released",
	);
	assert.equal(await call(client, releasing.session, "check", ready), null);
	const rebound = await launch();
	await a.call("manage", "link", { topic: rebound.topic, session: unrelated });
	await assert.rejects(call(client, rebound.session, "cancel", rebound.request), { code: "forbidden" });
	assert.equal(await call(client, unrelated, "check", rebound.candidate), null);
	const revoked = await launch();
	await allow(a, false, false);
	await assert.rejects(call(client, revoked.session, "cancel", revoked.request), { code: "forbidden" });
	assert.equal((await letter(a, revoked.id)).state, "received");
	await allow(a, true, false);
	await eventually(
		() => access(a),
		(p) => p?.canSend,
	);
	const shared = await launch();
	await store.createInvite({ workspace: shared.session, role: "viewer", by: { kind: "person", person: by.person } }, ctx);
	await assert.rejects(call(client, shared.session, "cancel", shared.request), { code: "forbidden" });
	const manualSession = await newSession();
	const manual = await tool(a, manualSession, "send", { kind: "handoff", key: "old", to: "laptop", text: "手动交接", checklist });
	await eventually(
		() => letter(a, manual.id),
		(item) => item?.state === "received",
	);
	assert.equal(await call(client, manualSession, "check", { id: manual.id, state: "received" }), null);
	const multi = await launch();
	const guest = await a.server.client(await person(a.server, { name: "访客", in: [store.pi], role: "admin" }, ctx), ctx);
	for (const caller of [guest, client])
		await assert.rejects(call(caller, multi.session, "cancel", multi.request), { code: "forbidden" });
});
