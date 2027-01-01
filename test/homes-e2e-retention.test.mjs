import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PI_WORKSPACE, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { homesPaths } from "../packages/core/homes.ts";
import { renderBackup } from "../services/homes/backup.mjs";
import { chronicleEntityHash } from "../services/homes/backup-lineage.mjs";
import { ctx, eventually, sessionWorker, twoHomes } from "./homes-roam.mjs";

const address = (node, chat) => ({ device: node.device, session: chat.session });
const backup = (homes) => [...renderBackup(homes.snapshot()).values()].join("\n");
const denied = /所有者|forbidden|nothing given/;

async function reader({ server }, by) {
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: Browse.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const client = await server.client(by ?? (await owner(server, ctx)), ctx);
	const call = (tick, method, args) =>
		client.root(async (root) => {
			const held = await root.get(Browse.contract, { workspace: PI_WORKSPACE, thing });
			const api = withTicks(held, tick);
			assert.ok(api, `缺少权限 ${tick}`);
			return api[method](args, root);
		}, ctx);
	const detail = (id) => call("view", "messages", { ...id, direction: "older" });
	const move = (method, args) =>
		client.root(async (root) => {
			const api = withTicks(await root.get(Workspace, { workspace: PI_WORKSPACE }), "move");
			return api[method](args, root);
		}, ctx);
	return {
		detail,
		list: async () => (await call("view", "sessions", {})).sessions,
		curate: (method, id, revision) => call("curate", method, { ...id, revision }),
		waitFor: (id, text) =>
			eventually(
				() => detail(id),
				(page) => page.messages.some((m) => m.text === text),
			),
		archive: (chat, archived) => move("archiveWorkspace", { workspace: chat.session, archived }),
		removeSession: (chat) => move("removeWorkspace", { workspace: chat.session }),
	};
}

async function otherAdmin({ server }) {
	const { pi } = await thingsStore(server.host, ctx);
	return person(server, { name: "其他管理员", in: [pi], role: "admin" }, ctx);
}

/** 用另一台设备的正式上传接口构造同号会话，不改 Pi 分配的会话 ID。 */
async function uploadTwin(homes, token, session) {
	const response = await fetch(`${homes.url}${homesPaths.chronicle}`, {
		method: "POST",
		redirect: "error",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-homes-checkpoint": "0" },
		body: JSON.stringify({
			key: "twin",
			data: {
				kind: "page",
				session,
				conversation: "root",
				messages: [{ entry: 1, at: Date.now(), role: "user", text: "异机同号的航线" }],
			},
		}),
	});
	assert.equal(response.status, 200);
	await response.json();
}

test("Homes v2 仅同步授权起点后的消息，归档不撤销档案，代理和普通管理员不能浏览", async (t) => {
	const { a, b, homes, tokens } = await twoHomes(t, "chronicle", Archive);
	const local = await reader(a);
	const remote = await reader(b);
	const chat = await sessionWorker(a, ["起点前的答复", "起点后的答复"]);
	const unrelated = await sessionWorker(a, ["不采集的答复"]);
	const id = address(a, chat);
	await unrelated.ask("不采集的对话");
	await chat.ask("起点前的记录");
	await a.call("manage", "grant", { session: chat.session, archive: "new", read: false });
	await chat.ask("起点后的记录");
	await remote.waitFor(id, "起点后的答复");
	await local.removeSession(unrelated);
	await local.archive(chat, true);
	await settled(a);
	await uploadTwin(homes, tokens[b.device], chat.session);
	for (const view of [local, remote]) {
		await view.waitFor(address(b, chat), "异机同号的航线");
		const page = await view.detail(id);
		assert.deepEqual(
			page.messages.map((m) => m.text),
			["起点后的记录", "起点后的答复"],
		);
		assert.equal(page.title, undefined);
		assert.deepEqual((await view.detail(address(a, unrelated))).messages, []);
	}
	const snapshot = homes.snapshot();
	assert.equal(snapshot.retention, undefined);
	assert.doesNotMatch(JSON.stringify(snapshot), /起点前|不采集/);
	assert.ok(!snapshot.chronicle.some(({ data }) => data.session === unrelated.session));
	assert.match(backup(homes), /起点后的记录/);
	await local.archive(chat, false);
	const agent = await reader(a, { kind: "worker", session: chat.session });
	await assert.rejects(() => agent.detail(id), denied);
	const admin = await reader(a, await otherAdmin(a));
	await assert.rejects(() => admin.detail(id), denied);
});

async function settled(node) {
	return eventually(
		() => node.call("manage", "status"),
		(s) => s.status === "ready" && s.pending === 0 && !s.progress.running,
	);
}

async function revision(view, id, phase) {
	const { retention } = await eventually(
		() => view.detail(id),
		(page) => page.retention?.phase === phase,
	);
	assert.equal(retention.local, true);
	assert.ok(retention.revision);
	return retention.revision;
}

async function confirmed(view, id) {
	const { retention } = await eventually(
		() => view.detail(id),
		(page) => page.retention?.phase === "permanent" && page.retention.sync === "confirmed",
		40000,
	);
	assert.equal(retention.local, false);
	const row = (await view.list()).find((item) => item.device === id.device && item.session === id.session);
	assert.equal(row.retention.phase, "permanent");
	assert.equal(row.retention.sync, "confirmed");
}

async function removed(homes, id, ...views) {
	const hash = chronicleEntityHash(id.device, id.session);
	await eventually(() => homes.snapshot().retention.forgotten.includes(hash));
	for (const view of views) {
		await eventually(
			() => view.detail(id),
			(page) => page.ready && !page.messages.length,
		);
		assert.ok(!(await view.list()).some((row) => row.device === id.device && row.session === id.session));
	}
}

test("Homes v3 仅备份永久对话，原会话删除与档案移除按来源设备和收录状态分别生效", async (t) => {
	const { a, b, homes, tokens } = await twoHomes(t, "chronicle", Archive, { retention: true });
	const local = await reader(a);
	const remote = await reader(b);

	const settings = await a.call("manage", "retention");
	assert.equal(settings.days, 14);
	const changed = await a.call("manage", "setRetention", { days: 7, revision: settings.revision });
	assert.equal(changed.days, 7);
	assert.notEqual(changed.revision, settings.revision);
	await assert.rejects(() => a.call("manage", "setRetention", { days: 5, revision: settings.revision }));
	assert.equal((await a.call("manage", "retention")).days, 7);
	assert.equal((await b.call("manage", "retention")).days, 14);

	await a.call("manage", "defaults", { archive: true, read: false });
	await settled(a);
	const brief = await sessionWorker(a, ["临时泊位答复"]);
	const drop = await sessionWorker(a, ["初稿答复", "修订答复", "删除后答复"]);
	const keep = await sessionWorker(a, ["离线答复", "续聊答复"]);
	const active = address(a, brief);
	const manual = address(a, drop);
	const permanent = address(a, keep);
	await brief.ask("临时泊位");
	await drop.ask("航图初稿");
	const first = await remote.waitFor(active, "临时泊位答复");
	assert.equal(first.retention.local, false);
	assert.equal(first.retention.phase, "unknown");
	await remote.waitFor(manual, "初稿答复");
	await revision(local, active, "active");
	assert.ok(homes.snapshot().retention.events.some((e) => e.kind === "active"));
	assert.doesNotMatch(backup(homes), /临时泊位|航图初稿/);

	// 在两个来源都有同号档案时，即使带上本机有效版本也不得代管另一台设备。
	const twin = address(b, drop);
	await uploadTwin(homes, tokens[b.device], drop.session);
	await local.waitFor(twin, "异机同号的航线");
	await settled(a);
	const seen = await revision(local, manual, "active");
	const agent = await reader(a, { kind: "worker", session: drop.session });
	for (const method of ["keep", "remove"]) {
		await assert.rejects(() => local.curate(method, twin, seen), /来源|本机|本设备|forbidden/);
		await assert.rejects(() => agent.curate(method, manual, seen), denied);
	}
	await drop.ask("修订航图");
	await remote.waitFor(manual, "修订答复");
	await settled(a);
	assert.deepEqual(await local.curate("remove", manual, seen), { status: "stale" });
	assert.ok((await local.detail(manual)).messages.some((m) => m.text === "修订航图"));

	// 服务离线时，首批消息和永久标记都尚未提交。恢复后两者都要抵达对端。
	await homes.stop();
	await keep.ask("离线航海日志");
	await local.waitFor(permanent, "离线答复");
	const offline = await revision(local, permanent, "active");
	assert.deepEqual(await local.curate("keep", permanent, offline), { status: "kept" });
	const saved = await local.detail(permanent);
	assert.equal(saved.retention.phase, "permanent");
	assert.notEqual(saved.retention.sync, "confirmed");
	assert.deepEqual((await remote.detail(permanent)).messages, []);
	await homes.restart();
	await confirmed(remote, permanent);
	await remote.waitFor(permanent, "离线答复");
	assert.match(backup(homes), /离线航海日志/);
	await keep.ask("续聊航海日志");
	await remote.waitFor(permanent, "续聊答复");
	assert.match(backup(homes), /续聊航海日志/);
	assert.doesNotMatch(backup(homes), /临时泊位|航图初稿|修订航图|异机同号/);

	// 旧备份读取器只接受 user_version=2。服务重启和新消息都不得使数据库回到旧格式。
	const db = new DatabaseSync(join(homes.dir, "homes-server.sqlite"), { readOnly: true });
	try {
		assert.equal(db.prepare("PRAGMA user_version").get().user_version, 3);
	} finally {
		db.close();
	}

	// 归档期间完成一次重扫，不能因为会话不在活动列表中就移除档案。
	await local.archive(drop, true);
	await a.call("manage", "rescan");
	await settled(a);
	for (const view of [local, remote]) assert.equal((await view.detail(manual)).messages.length, 4);
	await local.archive(drop, false);

	await local.removeSession(keep);
	await revision(local, active, "active");
	await local.removeSession(brief);
	await removed(homes, active, local, remote);

	// 明确移除永久档案后，原会话还能续聊，但重扫不能重新采集任何一条消息。
	const current = await revision(local, manual, "active");
	assert.deepEqual(await local.curate("keep", manual, current), { status: "kept" });
	await confirmed(remote, manual);
	assert.match(backup(homes), /航图初稿/);
	// 远端可见时，本机可能还没收到确认或清除待办。两次变化都会使详情版本失效。
	const source = new DatabaseSync(join(a.dir, "homes.sqlite"), { readOnly: true });
	try {
		const action = source.prepare("SELECT action FROM retention WHERE session=?");
		await eventually(() => action.get(manual.session)?.action === "none");
	} finally {
		source.close();
	}
	const { retention } = await eventually(
		() => local.detail(manual),
		(page) => page.retention?.phase === "permanent" && page.retention.sync === "confirmed",
	);
	assert.equal(retention.local, true);
	assert.ok(retention.revision);
	const kept = retention.revision;
	assert.deepEqual(await local.curate("remove", manual, kept), { status: "removed" });
	await removed(homes, manual, local, remote);
	await drop.ask("删除后的航图");
	await assert.rejects(() => a.call("manage", "grant", { session: drop.session, archive: "all", read: false }), /禁录/);
	await a.call("manage", "rescan");
	const scanned = await settled(a);
	assert.equal(scanned.progress.failed, 0);
	for (const view of [local, remote]) {
		assert.deepEqual((await view.detail(manual)).messages, []);
		assert.equal((await view.detail(twin)).messages[0].text, "异机同号的航线");
		const survivor = await view.detail(permanent);
		assert.equal(survivor.retention.phase, "permanent");
		assert.equal(survivor.messages.length, 4);
	}
	const output = backup(homes);
	assert.match(output, /离线航海日志/);
	assert.match(output, /续聊航海日志/);
	assert.doesNotMatch(output, /临时泊位|航图|异机同号/);

	// 添加成员会影响采集权限，因此最后才测试非所有者。
	const admin = await reader(a, await otherAdmin(a));
	const version = await revision(local, permanent, "permanent");
	for (const method of ["keep", "remove"]) {
		await assert.rejects(() => admin.curate(method, permanent, version), denied);
	}
});
