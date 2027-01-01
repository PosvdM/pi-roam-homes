import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PI_WORKSPACE, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Library } from "../packages/chronicle/library.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { configureHub, openHub, resumeHub } from "../packages/core/hub.ts";
import { ctx, eventually, sessionWorker, startHomesServer, twoHomes } from "./homes-roam.mjs";

async function view(node) {
	const { server } = node;
	const client = await server.client(await owner(server, ctx), ctx);
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: Browse.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const call = (tick, method, args) =>
		client.root(async (root) => {
			const held = await root.get(Browse.contract, { workspace: PI_WORKSPACE, thing });
			return withTicks(held, tick)[method](args, root);
		}, ctx);
	return {
		detail: (id) => call("view", "messages", { ...id, direction: "older" }),
		list: async () => (await call("view", "sessions", {})).sessions,
		keep: (id, revision) => call("curate", "keep", { ...id, revision }),
		removeOriginal: ({ session }) =>
			client.root(async (root) => {
				const held = await root.get(Workspace, { workspace: PI_WORKSPACE });
				return withTicks(held, "move").removeWorkspace({ workspace: session }, root);
			}, ctx),
	};
}

async function record(node, local) {
	const chat = await sessionWorker(node, ["纸船漂到北岸"]);
	const id = { device: node.device, session: chat.session };
	await chat.ask("河边的纸船");
	await node.call("manage", "grant", { session: chat.session, archive: "all", read: false });
	await eventually(
		() => local.detail(id),
		(page) => page.messages.length === 2 && page.retention.phase === "active",
	);
	await eventually(
		() => node.call("manage", "status"),
		(s) => s.pending === 0 && s.status === "ready",
	);
	return id;
}

function changeCache(node, statement) {
	const db = new DatabaseSync(join(node.dir, "homes.sqlite"));
	try {
		db.exec(statement);
	} finally {
		db.close();
	}
}

test("旧服务不自动删除，手动永久收录仅在本机生效；通知写入失败不阻止 Pi 删除", async (t) => {
	const { a, b } = await twoHomes(t, "chronicle", Archive);
	const local = await view(a);
	const remote = await view(b);
	const id = await record(a, local);
	await eventually(
		() => remote.detail(id),
		(page) => page.messages.length === 2,
	);
	await local.removeOriginal(id);
	const blocked = await eventually(
		() => a.call("manage", "status"),
		(s) => s.problem.includes("暂时保留"),
	);
	assert.equal(blocked.pending, 0);
	const page = await local.detail(id);
	assert.equal(page.messages.length, 2);
	assert.deepEqual(await local.keep(id, page.retention.revision), { status: "kept" });
	await a.call("manage", "sync");
	await a.restart();
	const saved = await (await view(a)).detail(id);
	assert.equal(saved.retention.phase, "permanent");
	assert.equal(saved.retention.sync, "local");
	assert.equal((await remote.detail(id)).retention.phase, "unknown");
	assert.equal(existsSync(join(a.dir, "retention.sqlite")), false);

	const next = await view(a);
	const other = await record(a, next);
	changeCache(a, "CREATE TRIGGER broken BEFORE INSERT ON retention_removals BEGIN SELECT RAISE(ABORT, '模拟磁盘错误'); END");
	await next.removeOriginal(other);
	const status = await eventually(
		() => a.call("manage", "status"),
		(s) => s.problem.includes("未能记录"),
	);
	assert.doesNotMatch(status.problem, /模拟磁盘错误|纸船/);
	assert.ok(!status.problem.includes(other.session));
	assert.equal((await next.detail(other)).messages.length, 2);
});

test("已确认的永久档案离线重启后同步状态未知，重新联网后列表和详情恢复确认", async (t) => {
	const { a, homes } = await twoHomes(t, "chronicle", Archive, { retention: true });
	const local = await view(a);
	const id = await record(a, local);
	const check = async (reader, expected) => {
		const row = (await reader.list()).find(({ device, session }) => device === id.device && session === id.session);
		const page = await reader.detail(id);
		for (const info of [row.retention, page.retention]) {
			assert.deepEqual([info.local, info.transport, info.phase, info.sync], [true, "homes", "permanent", expected]);
		}
	};
	const confirmed = (reader) =>
		eventually(
			() => reader.detail(id),
			(page) => page.retention?.sync === "confirmed",
		);
	assert.deepEqual(await local.keep(id, (await local.detail(id)).retention.revision), { status: "kept" });
	await confirmed(local);
	await check(local, "confirmed");
	await homes.stop();
	await a.restart();
	const restored = await view(a);
	await check(restored, "unknown");
	await homes.restart();
	await a.call("manage", "sync");
	await confirmed(restored);
	await check(restored, "confirmed");
});

test("普通档案水位分叉后，即使永久标记通道可用，删除通知也不能触发自动禁录，重启和手动同步不解除暂停", async (t) => {
	const { a, b } = await twoHomes(t, "chronicle", Archive, { retention: true });
	const local = await view(a);
	const remote = await view(b);
	const kept = await record(a, local);
	const id = await record(a, local);
	assert.deepEqual(await local.keep(kept, (await local.detail(kept)).retention.revision), { status: "kept" });
	await eventually(
		() => remote.detail(kept),
		(page) => page.retention?.sync === "confirmed",
	);
	// 模拟还原了另一个有效格式的水位，由正式服务检查点校验触发暂停。
	changeCache(a, "UPDATE hub_state SET anchor=lower(hex(randomblob(16))) WHERE mark>0");
	await a.call("manage", "sync");
	await eventually(
		() => a.call("manage", "status"),
		(s) => s.problem.includes("已暂停收发"),
	);
	await local.removeOriginal(id);
	const waiting = () =>
		eventually(
			() => a.call("manage", "status"),
			(s) => s.problem.includes("暂时保留") && s.problem.includes("已暂停收发"),
		);
	await waiting();
	await a.restart();
	await a.call("manage", "sync");
	assert.equal((await waiting()).pending, 0);
	const restored = await view(a);
	assert.equal((await restored.detail(id)).messages.length, 2);
	assert.equal((await remote.detail(id)).messages.length, 2);
});

function lastRetentionPull(node) {
	const file = join(node.dir, "retention.sqlite");
	if (!existsSync(file)) return 0;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return db.prepare("SELECT last FROM hub_state").get().last;
	} finally {
		db.close();
	}
}

test("普通档案通道单独暂停时跨离线重启保留待发标记与删除通知，核验水位恢复后自动处理", async (t) => {
	const { a, b, homes } = await twoHomes(t, "chronicle", Archive, { retention: true });
	const local = await view(a);
	const remote = await view(b);
	const keep = await record(a, local);
	const remove = await record(a, local);
	const status = () => a.call("manage", "status");
	await eventually(() => lastRetentionPull(a));
	for (const id of [keep, remove])
		await eventually(
			() => remote.detail(id),
			(page) => page.messages.length === 2,
		);

	// 模拟本机留有暂停标记，水位仍与测试服务一致。只通过正式恢复入口解除暂停。
	changeCache(a, "UPDATE hub_state SET paused=1");
	await a.call("manage", "sync");
	await eventually(status, (s) => s.problem.includes("已暂停收发"));
	assert.deepEqual(await local.keep(keep, (await local.detail(keep)).retention.revision), { status: "kept" });
	await local.removeOriginal(remove);
	const held = () =>
		eventually(status, (s) => s.pending === 1 && s.problem.includes("暂时保留") && s.problem.includes("已暂停收发"));
	await held();
	assert.equal((await local.detail(keep)).retention.sync, "pending");
	await homes.stop();
	await a.restart();
	const restored = await view(a);
	await held();
	assert.equal((await restored.detail(keep)).retention.sync, "pending");
	assert.equal((await restored.detail(remove)).messages.length, 2);

	// 让永久通道单独完成一轮同步，确认待发队列仍在，服务端未提前收到标记。
	const previous = lastRetentionPull(a);
	await homes.restart();
	await a.call("manage", "sync");
	await eventually(
		() => lastRetentionPull(a),
		(last) => last > previous,
	);
	await held();
	assert.equal(
		homes.snapshot().chronicle.some(({ data }) => data.kind === "page" && data.session === keep.session),
		false,
	);
	assert.equal((await remote.detail(keep)).retention.phase, "unknown");
	assert.equal((await remote.detail(remove)).messages.length, 2);

	await resumeHub("chronicle", a.dir);
	// 不再手动同步，由普通通道下一次完整拉取唤醒调度和补发。
	await eventually(status, (s) => s.status === "ready" && s.pending === 0 && !s.problem);
	await eventually(
		() => remote.detail(keep),
		(page) => page.retention?.sync === "confirmed",
	);
	await eventually(
		() => remote.detail(remove),
		(page) => page.messages.length === 0,
	);
	assert.equal((await restored.detail(keep)).retention.sync, "confirmed");
	assert.equal((await restored.detail(remove)).messages.length, 0);
});

test("本机档案仅有的页面被拒绝或已禁录后，不再判定活动或发送永久标记", async (t) => {
	const homes = await startHomesServer(t, { manageCleanup: false });
	const dir = join(homes.root, "desk");
	configureHub(dir, { url: homes.url, device: "desk", token: homes.register("desk") });
	const library = new Library(openHub("chronicle", dir), { now: Date.now });
	t.after(async () => {
		await library.close();
		await homes.cleanup();
	});
	await library.start();
	const rejected = "abcdef00-1234-7777-8888-000000000001";
	const removed = "abcdef00-1234-7777-8888-000000000002";
	for (const session of [rejected, removed]) {
		library.grant({ session, archive: "all", read: false });
		// 备份路径不能表示公元 10000 年，服务端会拒绝这一页。
		const at = session === rejected ? 253402300800000 : Date.now();
		const messages = [{ entry: 1, role: "user", at, text: "虚构的灯塔" }];
		library.append(session, { conversation: "1", after: 0, through: 1, messages });
		assert.equal(library.retention.preserve(session), true);
	}
	library.forget(removed);
	await eventually(
		() => library.status(),
		(s) => s.pending === 0 && s.progress.failed === 1,
	);
	for (const session of [rejected, removed]) {
		assert.equal(library.recorded(session), false);
		assert.equal(library.retention.entry(session), undefined);
		assert.equal(library.retention.canPublish(session), false);
	}
	assert.deepEqual([...library.retention.sessions()], []);
});
