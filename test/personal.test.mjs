import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { InviteLinks, until, Workspace } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { personal } from "../packages/core/personal.ts";
import { ctx, eventually } from "./roam.mjs";

test("真实 Roam：按角色继承判断上级的邀请和群组，不误禁单人使用的会话", async (t) => {
	const server = await testServer({ leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30000 }, ctx);
	t.after(() => server.close(ctx));
	const store = await thingsStore(server.host, ctx);
	const by = { kind: "person", person: (await owner(server, ctx)).person };
	const { pi } = store;
	const make = (kind, workspace, name, input) =>
		server.host.root(
			async (root) => (await makeWorkspace(await root.get(Things, {}), kind, { name, workspace, input, by }, root)).workspace,
			ctx,
		);
	const project = async (name) => {
		const folder = join(server.home, name);
		await mkdir(folder, { recursive: true });
		return make(Project, pi, name, { folder });
	};
	const family = await project("family");
	const sealed = await project("sealed");
	await store.setPrivate({ workspace: sealed, private: true }, ctx);
	const sessions = {
		根会话: await make(SessionWorkspace, pi, "根会话", {}),
		根私有会话: await make(SessionWorkspace, pi, "根私有会话", { shared: false }),
		项目会话: await make(SessionWorkspace, family, "项目会话", {}),
		项目私有会话: await make(SessionWorkspace, family, "项目私有会话", { shared: false }),
		私有项目会话: await make(SessionWorkspace, sealed, "私有项目会话", {}),
	};
	const all = Object.keys(sessions);
	/** 断言只有 `blocked` 中的会话不适用全局授权。 */
	const only = async (label, blocked) => {
		const found = [];
		for (const name of all) if (!(await server.host.root((root) => personal(root, sessions[name]), ctx))) found.push(name);
		assert.deepEqual(found, blocked, label);
	};
	const links = (workspace) =>
		server.host.root(async (root) => (await until((await root.get(InviteLinks, { workspace })).list, () => true, root)).rows, ctx);
	/** 建立邀请，检查受影响的会话，撤销后应全部恢复。 */
	const invite = async (label, args, blocked) => {
		const { invite: id } = await store.createInvite({ by, ...args }, ctx);
		await only(label, blocked);
		await server.host.root(
			async (root) =>
				(await root.get(Workspace, { workspace: args.workspace })).revokeInvite({ invite: id, removePeople: false }, root),
			ctx,
		);
		await only(`${label}（已撤销）`, []);
	};

	await only("没有邀请", []);
	await invite("根工作区邀请", { workspace: pi, role: "viewer" }, ["根会话", "项目会话"]);
	await invite("根工作区 Admin 邀请", { workspace: pi, role: "admin" }, all);
	await invite("项目邀请", { workspace: family, role: "editor" }, ["项目会话"]);
	await invite("项目 Admin 邀请", { workspace: family, role: "admin" }, ["项目会话", "项目私有会话"]);
	await invite("私有项目自身的邀请", { workspace: sealed, role: "viewer" }, ["私有项目会话"]);
	await invite("私有会话自身的邀请", { workspace: sessions.项目私有会话, role: "viewer" }, ["项目私有会话"]);

	// 只指向上级某个对象的链接不给出会话的权限，指向会话代理的链接则可以读取对话。
	const [thing] = await store.placesIn(family, ctx);
	assert.ok(thing);
	await invite("项目中某个对象的邀请", { workspace: family, target: thing.thing, role: "viewer" }, []);
	const agentOf = async (session) => (await store.placesIn(session, ctx)).find(({ kind }) => kind === AgentKind.name).thing;
	const agent = await agentOf(sessions.根会话);
	await invite("会话代理的邀请", { workspace: sessions.根会话, target: agent, role: "viewer" }, ["根会话"]);

	const { invite: brief } = await store.createInvite({ workspace: pi, role: "viewer", expires: 1000, by }, ctx);
	await only("即将过期的邀请", ["根会话", "项目会话"]);
	await eventually(async () => (await links(pi)).every((link) => link.invite !== brief || link.expiresAt <= Date.now()));
	await only("已过期的邀请", []);

	// 群组没有成员时也算共享，因为邀请可以让人加入群组。
	const group = await store.makeWorkspaceGroup({ workspace: pi, name: "空群组" }, ctx);
	const grouped = async (label, rows, blocked) => {
		const party = { kind: "group", group };
		for (const row of rows) await store.setRole({ party, source: { kind: "manual" }, by, ...row }, ctx);
		await only(label, blocked);
		for (const { workspace, thing } of rows) await store.unsetRole({ party, workspace, ...(thing && { thing }) }, ctx);
		await only(`${label}（已移除）`, []);
	};
	await grouped("项目的群组", [{ workspace: family, role: "viewer" }], ["项目会话"]);
	await grouped("项目的 Admin 群组", [{ workspace: family, role: "admin" }], ["项目会话", "项目私有会话"]);
	await grouped(
		"会话中移除的群组",
		[
			{ workspace: family, role: "viewer" },
			{ workspace: sessions.项目会话, role: "none" },
		],
		[],
	);
	await grouped("只对会话代理有权限的群组", [{ workspace: sessions.根会话, thing: agent, role: "viewer" }], ["根会话"]);

	await person(server, { name: "Guest", in: [family], role: "viewer" }, ctx);
	await only("加入其他成员", all);
	assert.deepEqual(server.errors, []);
});
