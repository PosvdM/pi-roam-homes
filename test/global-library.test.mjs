import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { SearchIndex } from "../packages/chronicle/index.ts";
import { Library } from "../packages/chronicle/library.ts";
import { Sweep } from "../packages/chronicle/sweep.ts";
import { Codec, identity } from "../packages/core/device.ts";
import { personal } from "../packages/core/personal.ts";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const demo = "虚构港口的灯塔";
const conversation = "1";
const me = "owner";
const id = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const session = id(1);
const dirs = [];
after(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});
async function open(t) {
	const dir = await mkdtemp(join(tmpdir(), "aspen-global-"));
	dirs.push(dir);
	const setup = { dir, codec: new Codec("chronicle", identity("desk")), remote: {} };
	const box = { library: new Library(setup) };
	box.restart = async () => {
		await box.library.close();
		box.library = new Library(setup);
		await box.library.journal.start(0);
	};
	t.after(() => box.library.close());
	return box;
}
const page = (entry, { text = demo, author = me, role = "user" } = {}) => ({
	conversation,
	after: entry - 1,
	through: entry,
	messages: [{ entry, at: 1000, role, text, ...(role === "user" ? { author } : {}) }],
});
const count = (library) => library.search({ query: "灯塔" }).messages.length;

test("全局授权默认关闭，两个开关独立，且只适用于未共享的会话", async (t) => {
	const box = await open(t);
	const { library } = box;
	assert.deepEqual(library.status().defaults, { archive: false, read: false });
	assert.equal(library.cursor(session, conversation, true), null);
	assert.throws(() => library.search({ query: "灯塔" }, session, true));

	library.setDefaults({ archive: true, read: false });
	assert.equal(library.cursor(session, conversation), null);
	assert.equal(library.append(session, page(1)), null);
	assert.equal(library.append(session, page(1), me), 1);
	assert.throws(() => library.search({ query: "灯塔" }, session, true));

	library.setDefaults({ archive: false, read: true });
	assert.equal(library.cursor(session, conversation, true), null);
	assert.throws(() => library.search({ query: "灯塔" }, session));
	assert.equal(library.search({ query: "灯塔" }, session, true).messages.length, 1);
	await box.restart();
	assert.deepEqual(box.library.status().defaults, { archive: false, read: true });
});

test("手动授权优先，恢复继承后从头补录", async (t) => {
	const { library } = await open(t);
	library.setDefaults({ archive: true, read: true });
	library.grant({ session, archive: "off", read: false });
	assert.equal(library.cursor(session, conversation, true), null);
	assert.throws(() => library.search({ query: "灯塔" }, session, true));
	library.grant({ session, archive: "new", read: false }, 5);
	assert.equal(library.cursor(session, conversation, true), 5);
	library.append(session, page(6));
	assert.deepEqual(library.inherit(session).grants, []);
	assert.equal(library.cursor(session, conversation, true), 0);
	assert.equal(library.search({ query: "灯塔" }, session, true).messages.length, 1);
	library.setDefaults({ archive: false, read: false });
	assert.equal(library.cursor(session, conversation, true), null);
});

test("永久禁录优先于全局授权，重启后仍有效", async (t) => {
	const box = await open(t);
	box.library.setDefaults({ archive: true, read: true });
	box.library.append(session, page(1), me);
	box.library.forget(session);
	const check = () => {
		const { library } = box;
		assert.equal(library.cursor(session, conversation, true), null);
		assert.equal(library.append(session, page(1), me), null);
		assert.equal(count(library), 0);
		assert.throws(() => library.inherit(session));
		assert.throws(() => library.grant({ session, archive: "all", read: true }));
		assert.throws(() => library.search({ query: "灯塔" }, session, true));
	};
	check();
	await box.restart();
	check();
});

test("禁录从索引中删除全部消息，不受 FTS5 内部编号超过 2^53 的影响", () => {
	const row = (session, entry) => ({ device: "desk", session, conversation, entry, at: entry, role: "user", text: demo });
	// 编号是否超限取决于已写入的分段数，因此逐个检查。
	for (let total = 2; total <= 50; total++) {
		const index = new SearchIndex();
		for (let i = 1; i <= total; i++) index.add([row(i > total - 2 ? "a" : "b", i)]);
		index.remove("desk", "a");
		assert.ok(index.search({ query: "灯塔", limit: 30 }).every((found) => found.session === "b"));
		index.close();
	}
});

test("全局授权不收录其他人的消息，手动授权不受影响，作者不写入档案", async (t) => {
	const { library } = await open(t);
	library.setDefaults({ archive: true, read: false });
	library.append(session, page(1, { author: "guest" }), me);
	library.append(session, page(2, { author: null }), me);
	assert.equal(count(library), 0);
	library.append(session, page(3), me);
	library.append(session, page(4, { role: "assistant" }), me);
	assert.equal(count(library), 2);
	library.grant({ session, archive: "all", read: false });
	assert.equal(library.append(session, page(1, { author: "guest" })), 1);
	assert.equal(count(library), 3);
	for (const { bytes } of library.journal.db.prepare("SELECT bytes FROM blocks").all())
		assert.doesNotMatch(JSON.stringify(library.journal.codec.open(bytes)), /guest|author/);
});

function fakes(total) {
	const all = Array.from({ length: total }, (_, i) => id(i + 1));
	const fake = {
		all,
		shared: new Set(),
		failing: new Set(),
		calls: [],
		active: 0,
		most: 0,
		alive: new Set(),
		mostAlive: 0,
		gate: undefined,
		list: async () => all,
		personal: async (s) => !fake.shared.has(s),
		running: async () => new Set(fake.alive),
		collect: async (s, release, context) => {
			fake.calls.push(s);
			fake.alive.add(s);
			fake.mostAlive = Math.max(fake.mostAlive, fake.alive.size);
			fake.most = Math.max(fake.most, ++fake.active);
			try {
				await new Promise((resolve, reject) => {
					context.abortSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					(fake.gate ?? Promise.resolve()).then(() => setTimeout(resolve, 2));
				});
				if (fake.failing.has(s)) throw new Error("失败");
				return true;
			} finally {
				fake.active--;
				if (release) setTimeout(() => fake.alive.delete(s), 20);
			}
		},
	};
	return fake;
}

test("补录有限并发，跳过共享、手动授权和禁录的会话，失败可重试，完成的不再启动", async (t) => {
	const box = await open(t);
	const { library } = box;
	const fake = fakes(12);
	const sweep = new Sweep(library, fake, ctx);
	t.after(() => sweep.stop());
	sweep.restart();
	await sweep.settled();
	library.setDefaults({ archive: false, read: true });
	sweep.restart();
	await sweep.settled();
	assert.deepEqual(fake.calls, []);

	fake.shared.add(id(1));
	library.grant({ session: id(2), archive: "off", read: false });
	library.forget(id(3));
	fake.failing.add(id(4));
	library.setDefaults({ archive: true, read: false });
	sweep.restart();
	assert.equal(library.status().progress.running, true);
	await sweep.settled();
	assert.deepEqual(library.status().progress, { total: 9, done: 8, failed: 1, running: false });
	assert.deepEqual(fake.calls.toSorted(), fake.all.slice(3));
	assert.equal(fake.most, 2);
	assert.ok(fake.mostAlive <= 4, `同时存活 ${fake.mostAlive} 个工作进程`);

	fake.failing.clear();
	fake.calls = [];
	await box.restart();
	const again = new Sweep(box.library, fake, ctx);
	again.restart();
	await again.settled();
	assert.deepEqual(fake.calls, [id(4)]);
	assert.deepEqual(box.library.status().progress, { total: 9, done: 9, failed: 0, running: false });

	// 有未完成的会话时，重新扫描只处理它们。全部完成后则重新检查所有会话。
	const rescan = async () => {
		fake.calls = [];
		box.library.rescan();
		again.restart();
		await again.settled();
		return fake.calls.toSorted();
	};
	fake.failing.add(id(5));
	assert.deepEqual(await rescan(), fake.all.slice(3));
	assert.deepEqual(await rescan(), [id(5)]);
	fake.failing.clear();
	assert.deepEqual(await rescan(), [id(5)]);
	assert.deepEqual(await rescan(), fake.all.slice(3));
});

test("补录启动的进程一直被使用时，有限等待后结束，不结束进程，也不超出上限，之后可以重试", async (t) => {
	const { library } = await open(t);
	const fake = fakes(8);
	const collect = fake.collect;
	const released = [];
	// 前 4 个会话在采集后被用户打开，进程不退出。
	fake.collect = async (s, release, context) => {
		released.push([s, release]);
		await collect(s, false, context);
		if (release && !fake.busy.has(s)) fake.alive.delete(s);
		return true;
	};
	fake.busy = new Set(fake.all.slice(0, 4));
	const sweep = new Sweep(library, fake, ctx, 300);
	t.after(() => sweep.stop());
	library.setDefaults({ archive: true, read: false });
	sweep.restart();
	await sweep.settled();
	assert.deepEqual(library.status().progress, { total: 8, done: 4, failed: 4, running: false });
	assert.deepEqual([...fake.alive], fake.all.slice(0, 4));

	// 用户自己打开的会话已有进程，不占用名额。其余会话继续等待重试。
	fake.alive.add(id(8));
	fake.calls = [];
	library.rescan();
	sweep.restart();
	await sweep.settled();
	assert.deepEqual(fake.calls, [id(8)]);
	assert.deepEqual(released.at(-1), [id(8), false]);
	assert.deepEqual(library.status().progress, { total: 8, done: 5, failed: 3, running: false });
	assert.equal(fake.mostAlive, 5);

	fake.alive.delete(id(1));
	library.rescan();
	sweep.restart();
	await sweep.settled();
	assert.deepEqual(library.status().progress, { total: 8, done: 8, failed: 0, running: false });
	assert.ok(fake.alive.has(id(2)) && fake.alive.has(id(3)) && fake.alive.has(id(4)));
});

test("关闭全局归档会中止补录，重新开启后检查全部会话", async (t) => {
	const { library } = await open(t);
	const fake = fakes(5);
	fake.gate = new Promise(() => {});
	const sweep = new Sweep(library, fake, ctx);
	library.setDefaults({ archive: true, read: false });
	sweep.restart();
	await eventually(() => fake.active === 2);
	library.setDefaults({ archive: false, read: false });
	sweep.restart();
	await sweep.settled();
	assert.equal(fake.calls.length, 2);
	assert.deepEqual(library.status().progress, { total: 0, done: 0, failed: 0, running: false });

	fake.gate = undefined;
	for (let i = 0; i < 2; i++) {
		fake.calls = [];
		library.setDefaults({ archive: true, read: false });
		sweep.restart();
		await sweep.settled();
		assert.equal(fake.calls.length, 5);
		library.setDefaults({ archive: false, read: false });
	}
});

test("真实 Roam：跨工作区补录未共享的会话，补录进程自行退出，加入成员后停止采集", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const { host } = a.server;
	const h = await sessionWorker(a, ["第一座灯塔。", "第二座灯塔。", "第三座灯塔。"]);
	await h.ask("灯塔在哪儿？");
	const by = await owner(a.server, ctx);
	const make = (name) =>
		host.root(
			async (root) =>
				(
					await makeWorkspace(
						await root.get(Things, {}),
						SessionWorkspace,
						{
							name,
							workspace: await (await root.get(Things, {})).pi({}, root),
							input: {},
							by: { kind: "person", person: by.person },
						},
						root,
					)
				).workspace,
			ctx,
		);
	const extra = [];
	for (let i = 0; i < 5; i++) extra.push(await make(`空会话 ${i}`));
	const invited = extra[0];
	const archived = extra[1];
	const isPersonal = (s) => host.root((root) => personal(root, s), ctx);
	assert.equal(await isPersonal(h.session), true);
	const { url } = await host.root(
		async (root) => (await root.get(Workspace, { workspace: invited })).invite({ role: "viewer" }, root),
		ctx,
	);
	assert.ok(url);
	assert.equal(await isPersonal(invited), false);
	await host.root(
		async (root) =>
			(await root.get(Workspace, { workspace: PI_WORKSPACE })).archiveWorkspace({ workspace: archived, archived: true }, root),
		ctx,
	);
	assert.equal(await isPersonal(archived), false);

	const find = async () => (await a.call("query", "search", { query: "灯塔" })).messages;
	assert.deepEqual(await find(), []);
	await a.call("manage", "defaults", { archive: true, read: false });
	const { progress } = await eventually(
		() => a.call("manage", "status"),
		(v) => !v.progress.running,
	);
	assert.deepEqual(progress, { total: 4, done: 4, failed: 0, running: false });
	assert.equal((await find()).length, 2);
	// 测试实例的空闲时限是 30 秒，等待上限约 21 秒，因此能区分提前退出。
	const runtime = await host.registry(ServerRuntime, ctx);
	await eventually(async () => {
		const state = (await runtime.value.runner(ctx)).state();
		return extra.every((s) => state[s] === undefined);
	});

	await h.ask("还有别的灯塔吗？");
	await eventually(find, (rows) => rows.length === 4);
	await person(a.server, { name: "Guest", in: [h.session], role: "viewer" }, ctx);
	assert.equal(await isPersonal(h.session), false);
	await h.ask("共享之后的灯塔");
	await new Promise((resolve) => setTimeout(resolve, 1000));
	assert.equal((await find()).length, 4);
	await a.call("manage", "defaults", { archive: false, read: false });
	await assert.rejects(a.call("manage", "defaults", { archive: true, read: false }));
});
