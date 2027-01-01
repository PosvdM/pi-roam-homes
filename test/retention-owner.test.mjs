import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { admin, method, obj, PI_WORKSPACE, str, until, viewer, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive, Around, Defaults, Grant, messages, Overview, Query, Results } from "../packages/chronicle/contract.ts";
import { SearchIndex } from "../packages/chronicle/index.ts";
import { Library } from "../packages/chronicle/library.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { chronicle } from "../packages/chronicle/plugin.ts";
import { RetentionOwner } from "../packages/chronicle/retention-owner.ts";
import { init, load } from "../packages/core/config.ts";
import { chronicleEntityHash } from "../services/homes/backup-lineage.mjs";
import { makeProject, twoHomes, workspaceSession } from "./homes-roam.mjs";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const sessionQuery = obj({ session: str({ min: 1, max: 100 }) });
const ArchiveV2 = chronicle.thing("archive", {
	version: 2,
	seed: { name: "Chronicle", input: {} },
	methods: {
		search: method(Query, Results),
		read: method(Around, Results),
		status: method(obj({}), Overview),
		grant: method(Grant, Overview),
		defaults: method(Defaults, Overview),
		inherit: method(sessionQuery, Overview),
		rescan: method(obj({}), Overview),
		forget: method(sessionQuery, Overview),
		sync: method(obj({}), Overview),
	},
	ticks: {
		query: { label: messages.message("search"), gives: ["search", "read"], atLeast: viewer },
		manage: {
			label: messages.message("manage"),
			for: "people",
			gives: ["status", "grant", "defaults", "inherit", "rescan", "forget", "sync"],
			atLeast: admin,
		},
	},
});

async function connect({ server }, kind, by) {
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: kind.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const client = await server.client(by ?? (await owner(server, ctx)), ctx);
	return (tick, method, args = {}) =>
		client.root(async (root) => {
			const held = await root.get(kind.contract, { workspace: PI_WORKSPACE, thing });
			const api = withTicks(held, tick);
			assert.ok(api, `缺少权限 ${tick}`);
			return api[method](args, root);
		}, ctx);
}

async function sync(node) {
	await node.call("manage", "sync");
	await eventually(
		() => node.call("manage", "status"),
		(state) => state.status === "ready" && state.pending === 0,
	);
}

test("正式宿主只允许本机所有者按详情版本管理，旧持有者不能禁录仅远端存在的会话", async (t) => {
	const { a, b } = await two(t, "chronicle", Archive);
	const old = await connect(a, ArchiveV2);
	const browse = await connect(a, Browse);
	const remote = await connect(b, Browse);
	const manage = (method, args) => a.call("manage", method, args);
	assert.equal((await old("manage", "status")).device, "desk");
	const settings = await manage("retention");
	assert.equal(settings.days, 14);
	assert.ok(settings.revision.length > 0 && settings.revision.length <= 200);
	for (const days of [0, 1.5, 3651]) await assert.rejects(() => manage("setRetention", { ...settings, days }));
	const writes = await Promise.allSettled([1, 3650].map((days) => manage("setRetention", { ...settings, days })));
	assert.equal(writes.filter((r) => r.status === "fulfilled").length, 1);
	assert.match(writes.find((r) => r.status === "rejected").reason.message, /刷新/);
	assert.equal((await b.call("manage", "retention")).days, 14);

	const chat = await sessionWorker(a, ["日出", "日落", "晚霞"]);
	const { session } = chat;
	const id = { device: "desk", session };
	const detail = (call = browse) => call("view", "messages", { ...id, direction: "older" });
	const target = async () => ({ ...id, revision: (await detail()).retention.revision });
	const remove = (args) => browse("curate", "remove", args);
	await chat.ask("晨光");
	await old("manage", "grant", { session, archive: "all", read: false });
	await eventually(detail, (page) => page.messages.length === 2 && page.retention.phase === "active");
	const summary = (await browse("view", "sessions")).sessions[0];
	assert.deepEqual(await remove({ ...id, revision: summary.retention.revision }), { status: "stale" });
	const before = await target();
	await chat.ask("黄昏");
	await eventually(detail, (page) => page.messages.length === 4);
	assert.deepEqual(await remove(before), { status: "stale" });
	const policy = await target();
	await manage("setRetention", { ...(await manage("retention")), days: 14 });
	assert.deepEqual(await remove(policy), { status: "stale" });
	const access = await target();
	for (const read of [true, false]) await manage("grant", { session, archive: "all", read });
	assert.deepEqual(await remove(access), { status: "stale" });
	const request = await target();
	const result = await Promise.all([1, 2].map(() => browse("curate", "keep", request)));
	assert.deepEqual(result.map((r) => r.status).sort(), ["kept", "stale"]);
	assert.deepEqual(await remove(request), { status: "stale" });
	const kept = (await detail()).retention;
	assert.equal(kept.phase, "permanent");
	assert.equal(kept.transport, "folder");
	assert.equal(kept.sync, "local");

	await sync(a);
	await sync(b);
	const other = (await detail(remote)).retention;
	assert.equal(other.local, false);
	assert.equal(other.phase, "unknown");
	assert.equal(other.sync, "unknown");
	for (const action of ["keep", "remove"]) {
		await assert.rejects(() => remote("curate", action, { ...id, revision: other.revision }), /来源设备/);
		await assert.rejects(() => browse("curate", action, { ...request, device: "laptop" }), /来源设备/);
	}
	assert.deepEqual(await b.call("manage", "locate", { session }), { state: "missing" });
	const oldRemote = await connect(b, ArchiveV2);
	await assert.rejects(() => oldRemote("manage", "forget", { session }), /本机/);
	assert.equal((await detail(remote)).messages.length, 4);
	const prior = await target();
	const admin = await person(a.server, { name: "管理员", in: [(await thingsStore(a.server.host, ctx)).pi], role: "admin" }, ctx);
	for (const by of [{ kind: "worker", session }, admin]) {
		const client = await connect(a, Browse, by);
		const management = await connect(a, Archive, by);
		const denied = /所有者|nothing given|forbidden|缺少权限/;
		for (const action of ["remove", "keep"]) await assert.rejects(() => client("curate", action, prior), denied);
		await assert.rejects(() => management("manage", "retention"), denied);
		await assert.rejects(() => management("manage", "setRetention", settings), denied);
		await assert.rejects(() => management("manage", "forget", { session }), denied);
	}
	assert.deepEqual(await remove(prior), { status: "stale" });
	const latest = await target();
	assert.deepEqual(await remove(latest), { status: "removed" });
	assert.deepEqual(await browse("curate", "keep", latest), { status: "missing" });
	assert.deepEqual((await detail()).messages, []);
	assert.ok((await chat.entries()).length > 0);
	await assert.rejects(() => manage("grant", { session, archive: "all", read: false }), /禁录|单人/);
});

test("本机所有者能直接禁录已归档但尚未收录的会话，恢复和重扫后仍不收录", async (t) => {
	const { a, b, homes } = await twoHomes(t, "chronicle", Archive, { retention: true });
	const old = await connect(a, ArchiveV2);
	const client = await a.server.client(await owner(a.server, ctx), ctx);
	const move = (method, args) =>
		client.root(async (root) => {
			const held = await root.get(Workspace, { workspace: PI_WORKSPACE });
			return withTicks(held, "move")[method](args, root);
		}, ctx);
	const archive = (workspace, archived) => move("archiveWorkspace", { workspace, archived });
	const forget = (session) => old("manage", "forget", { session });
	const things = (run) => a.server.host.root(async (root) => run(await root.get(Things, {}), root), ctx);

	const locate = async (session, state) => assert.deepEqual(await a.call("manage", "locate", { session }), { state });
	const missing = "abcdef00-1234-7777-8888-000000000099";
	for (const id of ["无效", missing.toUpperCase(), `${missing}/${missing}`])
		await assert.rejects(() => a.call("manage", "locate", { session: id }), /会话 ID 无效/);
	await locate(missing, "missing");
	await assert.rejects(() => forget(missing), /本机/);
	const project = await makeProject(a, "航标");
	const nested = await workspaceSession(a, project, []);
	await locate(project, "other");
	await locate(nested.session, "active");
	await assert.rejects(() => forget(project), /本机/);
	await archive(project, true);
	await locate(project, "other");
	await locate(nested.session, "archived");
	await assert.rejects(() => forget(project), /本机/);
	await archive(project, false);
	await locate(nested.session, "active");
	await move("removeWorkspace", { workspace: project });
	await locate(nested.session, "missing");
	await assert.rejects(() => forget(nested.session), /本机/);
	const gone = await sessionWorker(a, []);
	await locate(gone.session, "active");
	await move("removeWorkspace", { workspace: gone.session });
	await locate(gone.session, "missing");
	await assert.rejects(() => forget(gone.session), /本机/);

	const chat = await sessionWorker(a, ["归档前的回声", "恢复后的回声"]);
	const { session } = chat;
	await chat.ask("归档前的纸船");
	await archive(session, true);
	const archived = () => things((api, root) => api.archivedOf({ workspaces: [session] }, root));
	assert.deepEqual(await archived(), [{ workspace: session, archived: true }]);
	await locate(session, "archived");
	await assert.rejects(() => b.call("manage", "forget", { session }), /本机/);
	const { restore } = await things((api, root) => api.beginRestore({ kind: "pi.backup.backup" }, root));
	try {
		// 备份还原期间，宿主在调用编年史之前拒绝所有方法，页面不能据此认定会话不存在。
		await assert.rejects(
			() => a.call("manage", "locate", { session }),
			(error) => error.code === "unavailable" && error.details?.message?.key === "restoreInProgress",
		);
		await assert.rejects(() => forget(session), /restore|还原|forbidden/i);
	} finally {
		await things((api, root) => api.endRestore({ restore }, root));
	}
	await locate(session, "archived");
	await old("manage", "inherit", { session });
	await sync(a);
	assert.deepEqual(homes.snapshot().retention.forgotten, []);
	await forget(session);
	await sync(a);
	assert.deepEqual(homes.snapshot().retention.forgotten, [chronicleEntityHash(a.device, session)]);
	assert.deepEqual(await archived(), [{ workspace: session, archived: true }]);
	await old("manage", "defaults", { archive: true, read: false });
	await archive(session, false);
	await locate(session, "active");
	await chat.ask("恢复后的纸船");
	await old("manage", "rescan");
	await eventually(
		() => old("manage", "status"),
		(s) => !s.progress.running,
	);
	assert.deepEqual((await old("query", "search", { query: "纸船" })).messages, []);
	await assert.rejects(() => old("manage", "inherit", { session }), /禁录/);
	assert.ok((await chat.entries()).length > 0);
});

test("非所有者管理员和代理不能核对或禁录本机已归档且未收录的会话", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const { session } = await sessionWorker(a, []);
	const agent = await sessionWorker(a, []);
	const client = await a.server.client(await owner(a.server, ctx), ctx);
	await client.root(async (root) => {
		const held = await root.get(Workspace, { workspace: PI_WORKSPACE });
		await withTicks(held, "move").archiveWorkspace({ workspace: session, archived: true }, root);
	}, ctx);
	const admin = await person(a.server, { name: "管理员", in: [(await thingsStore(a.server.host, ctx)).pi], role: "admin" }, ctx);
	const locate = () => a.call("manage", "locate", { session });
	assert.deepEqual(await locate(), { state: "archived" });
	for (const by of [admin, { kind: "worker", session: agent.session }]) {
		const current = await connect(a, Archive, by);
		await assert.rejects(() => current("manage", "locate", { session }), /所有者|nothing given|forbidden|缺少权限/);
		const old = await connect(a, ArchiveV2, by);
		await assert.rejects(() => old("manage", "forget", { session }), /所有者|nothing given|forbidden|缺少权限/);
	}
	assert.deepEqual(await locate(), { state: "archived" });
	await a.call("manage", "inherit", { session });
	await a.call("manage", "forget", { session });
	await assert.rejects(() => a.call("manage", "inherit", { session }), /禁录/);
});

test("同一时刻的不同分支、原位更正和重建均改变可见消息版本", () => {
	const index = new SearchIndex();
	try {
		const row = { device: "desk", session: "abc", conversation: "1", entry: 1, at: 10, text: "甲", role: "user" };
		const version = () => index.revision(row.device, row.session);
		index.add([row]);
		const first = version();
		index.add([row]);
		assert.equal(version(), first);
		index.add([{ ...row, conversation: "2" }]);
		const second = version();
		index.add([{ ...row, text: "乙" }]);
		const third = version();
		index.remove(row.device, row.session);
		assert.equal(version(), undefined);
		index.add([row]);
		assert.equal(new Set([first, second, third, version()]).size, 4);
	} finally {
		index.close();
	}
});

test("已决定但尚未执行的移除显示为等待移除，不能再永久收录，已确认的永久状态和其他设备不受影响", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "owner-"));
	const folder = join(dir, "folder");
	await mkdir(folder);
	init("chronicle", dir, "desk", { folder });
	let library = new Library(load("chronicle", dir), { now: Date.now });
	t.after(async () => {
		await library.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	await library.start();
	let sync = "unknown";
	const open = () => new RetentionOwner(library, "homes", { state: (device) => (device === "desk" ? sync : "unknown") });
	let api = open();
	const session = "abcdef00-1234-7777-8888-000000000002";
	const id = { device: "desk", session };
	const access = { owner: "甲", members: ["甲"] };
	const detail = () => api.messages({ ...id, direction: "older" }, access).retention;
	const listed = () => api.sessions({}).sessions.find((row) => row.session === session).retention;
	const at = Date.now() - 1000;
	library.grant({ session, archive: "all", read: false });
	library.append(session, {
		messages: [{ entry: 1, role: "user", text: "退潮记录", at }],
		conversation: "1",
		after: 0,
		through: 1,
	});
	assert.ok(library.surveyed(session, { ...library.surveyFrom(session), through: 1, activity: { first: at, last: at, gap: 0 } }));
	assert.equal(detail().phase, "active");

	// 刚收到通知、尚无结论时仍为未核实。
	library.retention.receive(session);
	assert.equal(detail().phase, "unresolved");
	const before = { ...id, revision: detail().revision };
	await library.retention.replay(async () => true);
	assert.equal(library.retention.entry(session).phase, "forgotten");
	for (const info of [detail(), listed()]) {
		assert.equal(info.phase, "removing");
		assert.equal(info.local, true);
		assert.equal(info.sync, "unknown");
		assert.equal(info.due, undefined);
	}
	assert.notEqual(detail().revision, before.revision);
	for (const action of ["keep", "remove"]) assert.deepEqual(api.curate(action, before, access), { status: "stale" });
	const current = () => ({ ...id, revision: detail().revision });
	assert.deepEqual(api.curate("keep", current(), access), { status: "stale" });
	assert.throws(() => api.curate("keep", { ...current(), device: "laptop" }, access), /来源设备/);
	assert.equal(detail().phase, "removing");

	// 已确认的永久状态优先，等待调度恢复本机状态。
	sync = "confirmed";
	for (const info of [detail(), listed()]) assert.deepEqual([info.phase, info.sync], ["permanent", "confirmed"]);
	sync = "unknown";

	// 重新打开后结论仍在，所有者仍可明确删除。
	await library.close();
	library = new Library(load("chronicle", dir), { now: Date.now });
	await library.start();
	api = open();
	assert.equal(detail().phase, "removing");
	assert.deepEqual(api.curate("remove", current(), access), { status: "removed" });
	assert.equal(detail(), undefined);
});

test("未扫描的本机档案只读不改判，重启和删除通知使版本失效，事务失败不报告成功", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "owner-"));
	const folder = join(dir, "folder");
	await mkdir(folder);
	init("chronicle", dir, "desk", { folder });
	let library;
	let api;
	const open = async () => {
		await library?.close();
		library = new Library(load("chronicle", dir), { now: Date.now });
		await library.start();
		api = new RetentionOwner(library, "folder");
	};
	t.after(async () => {
		await library?.close();
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	await open();
	const session = "abcdef00-1234-7777-8888-000000000001";
	const id = { device: "desk", session };
	const access = { owner: "甲", members: ["甲"] };
	const detail = () => api.messages({ ...id, direction: "older" }, access).retention;
	const target = () => ({ ...id, revision: detail().revision });
	library.grant({ session, archive: "all", read: false });
	const messages = [{ entry: 1, role: "user", text: "古老的航标", at: 1 }];
	library.append(session, { messages, conversation: "1", after: 0, through: 1 });
	assert.equal(detail().phase, "unresolved");
	assert.deepEqual(library.retention.entries(), []);
	const first = target();
	const initial = api.settings();
	await open();
	assert.throws(() => api.setSettings({ ...initial, days: 3 }), /刷新/);
	assert.deepEqual(api.curate("remove", first, access), { status: "stale" });
	const prior = target();
	library.retention.receive(session);
	assert.deepEqual(api.curate("remove", prior, access), { status: "stale" });
	const db = library.journal.db;
	const reject = (event, act) => {
		db.exec(`CREATE TRIGGER broken BEFORE ${event} BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END`);
		assert.throws(act, /模拟写入失败/);
		db.exec("DROP TRIGGER broken");
	};
	const settings = api.settings();
	reject("INSERT ON retention_days", () => api.setSettings({ ...settings, days: 7 }));
	assert.deepEqual(api.settings(), settings);
	const pending = target();
	reject("INSERT ON retention", () => api.curate("keep", pending, access));
	assert.equal(detail().phase, "unresolved");
	assert.deepEqual(api.curate("keep", pending, access), { status: "kept" });
	for (const transport of ["folder", "github"]) {
		const legacy = new RetentionOwner(library, transport);
		assert.equal(legacy.messages({ ...id, direction: "older" }, access).retention.sync, "local");
		assert.equal(legacy.sessions({}).sessions[0].retention.sync, "local");
	}
	const kept = target();
	reject("DELETE ON retention", () => api.curate("remove", kept, access));
	assert.deepEqual(target(), kept);
	assert.equal(library.cursor(session, "1"), 1);
	assert.deepEqual(api.curate("remove", kept, access), { status: "removed" });
	assert.throws(() => library.grant({ session, archive: "all", read: false }), /永久禁录/);
});
