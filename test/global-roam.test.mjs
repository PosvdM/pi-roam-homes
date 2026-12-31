import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, person, ROOT_CONVERSATION, testModelProvider, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const find = async (node, query) => (await node.call("query", "search", { query })).messages;

async function waitSweep(node) {
	return eventually(
		() => node.call("manage", "status"),
		(overview) => !overview.progress.running,
	);
}

/** 在指定工作区下启动由服务端路由的真实会话工作进程，默认继承 Roam 的 shared 设置。 */
async function workspaceSession(node, workspace, script, options = {}) {
	const { server } = node;
	const by = await owner(server, ctx);
	const provider = await testModelProvider(server, { workspace, by, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const input = options.shared === undefined ? { model } : { model, shared: options.shared };
	const { workspace: session } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				SessionWorkspace,
				{ name: options.name ?? "工作区演示", workspace, input, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	const client = await server.client(by, ctx);
	const get = (root) => root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
	const entries = () =>
		client.root(async (root) => (await withTicks(await get(root), "read").entries({ limit: 20 }, root)).items, ctx);
	return {
		session,
		entries,
		ask: async (text) => {
			const answers = async () => (await entries()).filter((e) => e.kind === "pi.assistant").length;
			const before = await answers();
			await client.root(
				async (root) => withTicks(await get(root), "send").submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, root),
				ctx,
			);
			await eventually(answers, (n) => n > before);
		},
	};
}

/** 在根工作区下创建真实项目工作区，用于验证跨工作区的全局采集。 */
async function makeProject(node, name) {
	const { server } = node;
	const by = await owner(server, ctx);
	const { pi } = await thingsStore(server.host, ctx);
	const folder = join(server.home, name);
	await mkdir(folder, { recursive: true });
	const { workspace } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				Project,
				{ name, workspace: pi, input: { folder }, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	return workspace;
}

/** 通过会话代理执行一次档案检索工具调用。 */
async function agentSearch(harness, query, prompt = "查档案") {
	harness.respond([
		reply(
			[fauxToolCall("codemode", { code: `return await tools.posvdm__chronicle__archive__search(${JSON.stringify({ query })})` })],
			{
				stopReason: "toolUse",
			},
		),
		reply("完成"),
	]);
	await harness.ask(prompt, ctx);
	return harness.results().at(-1);
}

/** 通过会话代理执行一次上下文读取工具调用。 */
async function agentRead(harness, args) {
	harness.respond([
		reply([fauxToolCall("codemode", { code: `return await tools.posvdm__chronicle__archive__read(${JSON.stringify(args)})` })], {
			stopReason: "toolUse",
		}),
		reply("完成"),
	]);
	await harness.ask("读上下文", ctx);
	return harness.results().at(-1);
}

test("全局归档：默认关闭、跨工作区历史补录、排除与恢复继承、共享与归档排除、关闭停录及永久禁录", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const store = await thingsStore(a.server.host, ctx);
	const by = await owner(a.server, ctx);
	const actor = { kind: "person", person: by.person };

	// 默认关闭，开启前不采集任何普通或子工作区会话。
	const initial = await a.call("manage", "status");
	assert.deepEqual(initial.defaults, { archive: false, read: false });
	assert.equal(initial.progress.running, false);

	const rootOrdinary = await sessionWorker(a, [
		"根工作区普通历史回复",
		"根工作区开启后新回复",
		"根工作区关闭期间回复",
		"禁录对照组回复",
	]);
	const project = await makeProject(a, "global-project");
	const projectSession = await workspaceSession(a, project, ["子工作区普通历史回复", "手动授权极光回复"]);
	const denied = await sessionWorker(a, ["显式排除历史回复", "显式排除新回复", "恢复继承后的回复"]);
	const invited = await sessionWorker(a, ["有效邀请会话回复", "有效邀请后续回复"]);
	const grouped = await sessionWorker(a, ["群组授权会话回复"]);
	const archived = await sessionWorker(a, ["已归档会话回复"]);
	const removed = await sessionWorker(a, ["已删除会话回复"]);

	await rootOrdinary.ask("根工作区普通历史星塔");
	await projectSession.ask("子工作区普通历史木屋");
	await denied.ask("显式排除历史山谷");
	await invited.ask("有效邀请历史码头");
	await grouped.ask("群组授权历史草甸");
	await archived.ask("已归档历史雪原");
	await removed.ask("已删除历史沙漠");

	// 配置显式拒绝、有效邀请、群组授权、已归档和已删除会话。
	await a.call("manage", "grant", { session: denied.session, archive: "off", read: false });
	await store.createInvite({ workspace: invited.session, role: "viewer", by: actor }, ctx);
	const group = await store.makeWorkspaceGroup({ workspace: store.pi, name: "测试群组" }, ctx);
	await store.setRole(
		{ workspace: grouped.session, party: { kind: "group", group }, role: "viewer", source: { kind: "manual" }, by: actor },
		ctx,
	);
	await store.setArchived({ parent: store.pi, workspace: archived.session, archived: true }, ctx);
	await store.removeWorkspace({ parent: store.pi, workspace: removed.session }, ctx);

	assert.deepEqual(await find(a, "历史"), []);

	// 开启全局归档：根工作区与子工作区的普通会话均补录；显式拒绝、邀请、群组、归档和删除会话均不收录。
	const enabled = await a.call("manage", "defaults", { archive: true, read: false });
	assert.deepEqual(enabled.defaults, { archive: true, read: false });
	await eventually(
		() => find(a, "根工作区普通历史星塔"),
		(rows) => rows.length === 1,
	);
	await eventually(
		() => find(a, "子工作区普通历史木屋"),
		(rows) => rows.length === 1,
	);
	const swept = await waitSweep(a);
	assert.equal(swept.progress.failed, 0);
	assert.equal(swept.progress.total, 2);
	assert.equal(swept.progress.done, 2);
	assert.deepEqual(
		swept.grants.map((g) => g.session),
		[denied.session],
	);
	assert.deepEqual(await find(a, "显式排除历史山谷"), []);
	assert.deepEqual(await find(a, "有效邀请历史码头"), []);
	assert.deepEqual(await find(a, "群组授权历史草甸"), []);
	assert.deepEqual(await find(a, "已归档历史雪原"), []);
	assert.deepEqual(await find(a, "已删除历史沙漠"), []);

	// 显式排除和有有效邀请的会话发送新消息仍不采集；普通会话后续消息正常采集。
	await denied.ask("显式排除新溪流");
	await invited.ask("有效邀请新栈桥");
	await rootOrdinary.ask("开启后新海浪");
	await eventually(
		() => find(a, "开启后新海浪"),
		(rows) => rows.length === 1,
	);
	assert.deepEqual(await find(a, "显式排除新溪流"), []);
	assert.deepEqual(await find(a, "有效邀请新栈桥"), []);

	// 全局开启后新建普通会话无需手动授权即可自动采集。
	const fresh = await sessionWorker(a, ["新会话自动回复", "禁录后绝不收录回复"]);
	await fresh.ask("新会话自动晨雾");
	await eventually(
		() => find(a, "新会话自动晨雾"),
		(rows) => rows.length === 1,
	);
	assert.equal(
		(await a.call("manage", "status")).grants.some((g) => g.session === fresh.session),
		false,
	);

	// 恢复继承：显式排除会话从 grants 移除，历史与后续消息恢复自动补录和采集。
	const inherited = await a.call("manage", "inherit", { session: denied.session });
	assert.equal(
		inherited.grants.some((g) => g.session === denied.session),
		false,
	);
	await eventually(
		() => find(a, "显式排除历史山谷"),
		(rows) => rows.length === 1,
	);
	await eventually(
		() => find(a, "显式排除新溪流"),
		(rows) => rows.length === 1,
	);
	await denied.ask("恢复继承晚霞");
	await eventually(
		() => find(a, "恢复继承晚霞"),
		(rows) => rows.length === 1,
	);

	// 关闭全局归档后，全局继承会话停止采集，显式手动授权会话仍按手动授权采集。
	await a.call("manage", "grant", { session: projectSession.session, archive: "new", read: false });
	const closed = await a.call("manage", "defaults", { archive: false, read: false });
	assert.deepEqual(closed.defaults, { archive: false, read: false });
	await waitSweep(a);

	await rootOrdinary.ask("关闭期间不采集的陨石");
	await projectSession.ask("手动授权仍采集的极光");
	await eventually(
		() => find(a, "手动授权仍采集的极光"),
		(rows) => rows.length === 1,
	);
	assert.deepEqual(await find(a, "关闭期间不采集的陨石"), []);

	// 重新开启全局归档后，关闭期间的消息会补录；rescan 返回进度并顺利结束。
	await a.call("manage", "defaults", { archive: true, read: false });
	await eventually(
		() => find(a, "关闭期间不采集的陨石"),
		(rows) => rows.length === 1,
	);
	await waitSweep(a);
	const rescanned = await a.call("manage", "rescan", {});
	assert.deepEqual(rescanned.defaults, { archive: true, read: false });
	const afterRescan = await waitSweep(a);
	assert.equal(afterRescan.progress.failed, 0);

	// 全局收录的会话可直接按会话 ID 永久禁录，且不能被全局授权或 rescan 覆盖。
	await a.call("manage", "forget", { session: fresh.session });
	assert.deepEqual(await find(a, "新会话自动晨雾"), []);
	await fresh.ask("禁录后绝不收录的流星");
	await rootOrdinary.ask("禁录对照组恒星");
	await eventually(
		() => find(a, "禁录对照组恒星"),
		(rows) => rows.length === 1,
	);
	await a.call("manage", "defaults", { archive: false, read: false });
	await waitSweep(a);
	await a.call("manage", "defaults", { archive: true, read: true });
	await waitSweep(a);
	await a.call("manage", "rescan", {});
	await waitSweep(a);
	assert.deepEqual(await find(a, "新会话自动晨雾"), []);
	assert.deepEqual(await find(a, "禁录后绝不收录的流星"), []);
	await assert.rejects(() => a.call("manage", "grant", { session: fresh.session, archive: "all", read: true }));
	await assert.rejects(() => a.call("manage", "inherit", { session: fresh.session }));
});

test("父项目或根工作区有未兑换的邀请时，继承权限的会话不归档也不能检索，私有会话不受影响", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const store = await thingsStore(a.server.host, ctx);
	const by = { kind: "person", person: (await owner(a.server, ctx)).person };
	const invite = (workspace) => store.createInvite({ workspace, role: "viewer", by }, ctx);
	const project = await makeProject(a, "invited-project");
	const inherited = await workspaceSession(a, project, ["项目继承回复", "项目后续回复"]);
	const sealed = await workspaceSession(a, project, ["项目私有回复", "私有后续回复"], { shared: false });
	const outside = await sessionWorker(a, ["项目外回复", "项目外后续回复"]);
	await inherited.ask("项目继承的灯塔");
	await sealed.ask("项目私有的灯塔");
	await outside.ask("项目外的灯塔");
	await invite(project);

	const texts = async () => (await find(a, "灯塔")).map(({ text }) => text).toSorted();
	await a.call("manage", "defaults", { archive: true, read: true });
	const { progress } = await waitSweep(a);
	assert.deepEqual(progress, { total: 2, done: 2, failed: 0, running: false });
	assert.deepEqual(await texts(), ["项目外的灯塔", "项目私有的灯塔"].toSorted());

	const reader = await a.harness();
	assert.equal((await agentSearch(reader, "灯塔")).isError, false);
	await invite(store.pi);
	assert.match((await agentSearch(reader, "灯塔", "邀请后的提问")).text, /没有检索档案|forbidden/);
	await inherited.ask("项目后续的灯塔");
	await outside.ask("项目外后续的灯塔");
	await sealed.ask("私有后续的灯塔");
	await eventually(
		() => texts(),
		(found) => found.includes("私有后续的灯塔"),
	);
	assert.deepEqual(await texts(), ["项目外的灯塔", "项目私有的灯塔", "私有后续的灯塔"].toSorted());
});

test("全局检索独立开关、显式拒绝与恢复继承、邀请及非单人实例 Guest 拒绝", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const store = await thingsStore(a.server.host, ctx);
	const by = await owner(a.server, ctx);
	const actor = { kind: "person", person: by.person };

	// 先通过手动授权准备一条档案消息，全局默认保持关闭。
	const seed = await sessionWorker(a, ["独立检索档案回复"]);
	await seed.ask("独立检索秘境灯塔");
	await a.call("manage", "grant", { session: seed.session, archive: "all", read: false });
	const stored = await eventually(
		() => find(a, "独立检索秘境灯塔"),
		(rows) => rows.length === 1,
	);
	const target = stored[0];

	const h1 = await a.harness();
	const h2 = await a.harness();
	const hInvited = await a.harness();
	await store.createInvite({ workspace: hInvited.session, role: "viewer", by: actor }, ctx);

	// 默认关闭时普通会话无权检索。
	assert.match((await agentSearch(h1, "秘境灯塔")).text, /没有检索档案|forbidden/);

	// 仅开启全局检索（关闭全局归档）：普通会话可 search/read，且不会触发全局采集；有邀请链接的会话被拒绝。
	await a.call("manage", "defaults", { archive: false, read: true });
	const searched = await agentSearch(h1, "秘境灯塔", "仅检索开启时的不采集暗号");
	assert.equal(searched.isError, false, searched.text);
	assert.match(searched.text, /独立检索秘境灯塔/);
	const loaded = await agentRead(h1, {
		device: target.device,
		session: target.session,
		conversation: target.conversation,
		entry: target.entry,
		radius: 1,
	});
	assert.equal(loaded.isError, false, loaded.text);
	assert.match(loaded.text, /独立检索档案回复/);
	assert.match((await agentSearch(hInvited, "秘境灯塔")).text, /没有检索档案|forbidden/);
	assert.deepEqual(await find(a, "仅检索开启时的不采集暗号"), []);

	// 显式拒绝优先阻断全局检索；恢复继承后可再次检索。
	await a.call("manage", "grant", { session: h2.session, archive: "off", read: false });
	assert.match((await agentSearch(h2, "秘境灯塔")).text, /没有检索档案|forbidden/);
	await a.call("manage", "inherit", { session: h2.session });
	const restored = await agentSearch(h2, "秘境灯塔");
	assert.equal(restored.isError, false, restored.text);
	assert.match(restored.text, /独立检索秘境灯塔/);

	// 永久禁录的会话即使开启全局检索与归档也不能检索。
	await a.call("manage", "forget", { session: h2.session });
	assert.match((await agentSearch(h2, "秘境灯塔")).text, /没有检索档案|forbidden/);

	// 全局归档开启但全局检索关闭时，检索被拒绝，普通会话消息正常采集。
	await a.call("manage", "defaults", { archive: true, read: false });
	await waitSweep(a);
	assert.match((await agentSearch(h1, "秘境灯塔", "归档开检索关测试词")).text, /没有检索档案|forbidden/);
	await eventually(
		() => find(a, "归档开检索关测试词"),
		(rows) => rows.length === 1,
	);

	// 再次开启全局检索确认单人实例正常，然后加入 Guest：非单人实例拒绝检索、拒绝开启全局授权并停止全局采集。
	await a.call("manage", "defaults", { archive: true, read: true });
	const beforeGuest = await agentSearch(h1, "秘境灯塔");
	assert.equal(beforeGuest.isError, false, beforeGuest.text);

	await person(a.server, { name: "Guest", in: [h1.session], role: "viewer" }, ctx);
	assert.match((await agentSearch(h1, "秘境灯塔", "加入Guest后不应采集的新词")).text, /单人实例|没有检索档案|forbidden/);

	// 关闭后在非单人实例下再次尝试开启全局归档或全局检索均被拒绝。
	await a.call("manage", "defaults", { archive: false, read: false });
	await waitSweep(a);
	await assert.rejects(() => a.call("manage", "defaults", { archive: true, read: false }), /单人实例|forbidden/);
	await assert.rejects(() => a.call("manage", "defaults", { archive: false, read: true }), /单人实例|forbidden/);
	assert.deepEqual(await find(a, "加入Guest后不应采集的新词"), []);
});
