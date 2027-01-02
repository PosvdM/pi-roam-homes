import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "@earendil-works/pi-roam/v1";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import {
	advance,
	allowHandoff,
	begin,
	checklist,
	LETTER,
	STALE,
	sessionOf,
	startProbe,
	stepsOf,
	twoContinuity,
	waitIdle,
	waitLetter,
} from "./continuity-roam.mjs";
import { ctx, eventually, makeProject, setDefaultModel, workspaceSession } from "./homes-roam.mjs";
import { runCourierTool } from "./task-roam.mjs";

const limit = { timeout: 300_000 };
const stopped = /自动交接已停止/;

/** 为会话创建查看者邀请链接，实例仍只有一位成员。返回撤销链接的函数。 */
async function share(node, session) {
	const by = { kind: "person", person: (await owner(node.server, ctx)).person };
	const store = await thingsStore(node.server.host, ctx);
	const { invite } = await store.createInvite({ workspace: session, role: "viewer", by }, ctx);
	return () =>
		node.server.host.root(
			async (root) => (await root.get(Workspace, { workspace: session })).revokeInvite({ invite, removePeople: false }, root),
			ctx,
		);
}
/** 让访客以查看者身份加入会话，实例有两位成员。返回移除访客的函数。 */
async function admit(node, session) {
	const guest = await person(node.server, { name: "Guest", in: [session], role: "viewer" }, ctx);
	return async () => {
		const store = await thingsStore(node.server.host, ctx);
		await store.unsetRole({ party: { kind: "person", person: guest.person }, workspace: session }, ctx);
	};
}
const settled = (node) =>
	eventually(
		() => node.call("manage", "status"),
		({ pending, status }) => pending === 0 && status !== "syncing",
	);
const refused = (gate) =>
	eventually(
		() => gate.refused,
		(count) => count > 0,
		60_000,
	);

for (const { action, restart, reason, open } of [
	{ action: "release", restart: false, reason: "创建邀请链接", open: share },
	{ action: "take", restart: true, reason: "创建邀请链接", open: share },
	{ action: "take", restart: false, reason: "加入访客", open: admit },
	{ action: "release", restart: true, reason: "加入访客", open: admit },
])
	test(
		`待发的 ${action} 在原会话${reason}后不再提交${restart ? "，重启后相同" : ""}，停止共享后只能取消或退回`,
		limit,
		async (t) => {
			const pair = await twoContinuity(t, { gated: true });
			const { a, b, homes, gates } = pair;
			await allowHandoff(a, b);
			await setDefaultModel(b, [advance, "已核对", advance, "等待确认", STALE]);
			const sending = action === "release";
			const [node, other, gate] = sending ? [a, b, gates.desk] : [b, a, gates.laptop];
			gate.block((data) => data.action === action);
			const { id, source, target } = await begin(pair);
			await refused(gate);
			const session = sending ? source : target;
			await waitIdle(node, session, sending ? 5 : 4);
			const unshare = await open(node, session);
			gate.open();
			// 重启后由首轮同步核对。手动同步会清除已有的提示。
			if (restart) await node.restart();
			else await node.call("manage", "sync");
			const { status, problem } = await settled(node);
			assert.equal(status, "error");
			assert.match(problem, stopped);
			const before = sending ? ["ready"] : ["ready", "release"];
			assert.deepEqual(stepsOf(homes, id), before);

			await unshare();
			await (await startProbe(pair)).settle();
			assert.deepEqual(stepsOf(homes, id), before, "停止共享后不能自动恢复");
			const now = await runCourierTool(node, session, "handoff_status", { id });
			assert.deepEqual([now.value.automatic, now.value.next, now.value.source], [false, "wait", undefined]);
			const again = await runCourierTool(node, session, "respond", { id, action, text: "再次提交", checklist });
			assert.equal(again.ok, false);
			const closing = sending ? "cancel" : "return";
			const closed = await runCourierTool(node, session, "respond", { id, action: closing, text: "共享过会话，结束本次交接" });
			assert.equal(closed.ok, true, closed.error);
			await waitLetter(other, id, sending ? "cancelled" : "returned");
			assert.deepEqual(stepsOf(homes, id), [...before, closing]);
			assert.equal((await settled(node)).problem, "");
		},
	);

test("放行已提交但响应丢失时创建邀请链接，两端都显示服务端确认的放行，不提示已停止", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", "稍后接手", STALE]);
	gates.desk.lose(({ action }) => action === "release");
	const { id, source, target } = await begin(pair);
	await refused(gates.desk);
	await share(a, source);
	gates.desk.open();
	await a.call("manage", "sync");
	assert.doesNotMatch((await settled(a)).problem, stopped);
	await waitLetter(a, id, "released");
	await waitLetter(b, id, "released");
	await waitIdle(b, target, 3);
	assert.deepEqual(stepsOf(homes, id), ["ready", "release"]);
});

test("待发的原信在会话共享后不再提交，其他主题的普通信照常送达", limit, async (t) => {
	const pair = await twoContinuity(t, { gated: true });
	const { a, b, homes, gates } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, ["已读", STALE]);
	const project = await makeProject(a, "共享");
	const from = await workspaceSession(a, project, ["就绪"], { name: "共享" });
	const plain = await workspaceSession(a, project, ["就绪"], { name: "普通" });
	gates.desk.block(({ kind }) => kind === "handoff" || kind === "message");
	const handoff = (key) =>
		runCourierTool(a, from.session, "handoff", { key, to: "laptop", title: "共享", text: LETTER, checklist });
	const sent = await handoff("one");
	assert.equal(sent.ok, true, sent.error);
	const other = await runCourierTool(a, plain.session, "send", {
		key: "plain",
		to: "laptop",
		kind: "message",
		title: "普通",
		text: "普通信",
	});
	assert.equal(other.ok, true, other.error);
	await refused(gates.desk);
	const unshare = await share(a, from.session);
	gates.desk.open();
	await a.call("manage", "sync");
	assert.match((await settled(a)).problem, stopped);
	await eventually(async () => (await b.call("use", "list", { id: other.value.id })).letters[0]);
	assert.ok(!homes.snapshot().courier.some((item) => item.id === sent.value.id));

	await unshare();
	const repeated = await handoff("one");
	assert.equal(repeated.ok, false);
	assert.match(repeated.error, /换用新的幂等键/);
	const renewed = await handoff("two");
	assert.equal(renewed.ok, true, renewed.error);
	await waitLetter(b, renewed.value.id, "received");
	for (const { topic } of [other.value, renewed.value]) await waitIdle(b, await sessionOf(b, topic), 1);
});
