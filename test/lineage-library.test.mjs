// 分支来源的提交、跨设备读取，以及接续关系的可见性。Homes 通道用内存替身。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Library } from "../packages/chronicle/library.ts";
import { init, load, pair } from "../packages/core/config.ts";

const id = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const session = id(1);
const other = id(2);
const message = (entry, text = `灯塔 ${entry}`) => ({ entry, at: 1000 + entry, role: entry % 2 ? "user" : "assistant", text });
const batch = (conversation, after, entries, parent) => ({
	conversation,
	after,
	through: entries.at(-1),
	messages: entries.map((entry) => message(entry)),
	...(parent && { parent: { conversation: parent[0], entry: parent[1] } }),
});
const numbers = ({ messages }) => messages.map(({ entry }) => entry);
const at = (conversation, entry, rest = {}) => ({ device: "desk", session, conversation, entry, ...rest });

/** 只实现 Library 用到的部分。`deliver` 模拟收到其他设备的内容。 */
async function open(t) {
	const db = new DatabaseSync(":memory:");
	const pages = [];
	let consume;
	const hub = {
		channel: "chronicle",
		db,
		device: "desk",
		links: [],
		devices: () => [],
		status: () => ({ device: "desk", status: "ready", pending: 0, lastSync: 0, problem: "" }),
		continuations: () => hub.links,
		atomic(fn) {
			db.exec("BEGIN");
			try {
				fn();
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		start: async (receive) => {
			consume = receive;
		},
		publish({ key, data }, commit) {
			const item = { id: `desk/${key}`, key, device: "desk", seq: 0, data: structuredClone(data) };
			hub.atomic(() => {
				commit?.();
				consume(item);
			});
			pages.push(item);
			return item;
		},
		sync: async () => {},
		close: async () => db.close(),
	};
	const library = new Library(hub);
	await library.start();
	t.after(() => library.close());
	let seq = 0;
	const deliver = (device, data) => consume({ id: `${device}/${++seq}`, key: String(seq), device, seq, data });
	return { library, hub, pages, deliver };
}

test("随页面提交分支来源，升级前没有来源的分支由此后的消息补上", async (t) => {
	const { library, pages } = await open(t);
	library.grant({ session, archive: "all", read: false });
	library.append(session, batch("1", 0, [1, 2, 3]));
	library.append(session, batch("2", 0, [4, 5]));
	assert.ok(pages.every(({ data }) => !("parent" in data)));
	assert.deepEqual(numbers(library.path(at("2", 9))), [4, 5]);
	assert.equal(library.path(at("2", 9)).complete, false);

	library.append(session, batch("2", 5, [6], ["1", 2]));
	assert.deepEqual(pages.at(-1).data.parent, { conversation: "1", entry: 2 });
	assert.deepEqual(numbers(library.path(at("2", 9))), [1, 2, 4, 5, 6]);
	assert.equal(library.path(at("2", 9)).complete, true);
});

test("仅新消息模式只带分叉点编号，不收录授权前的内容", async (t) => {
	const { library, pages } = await open(t);
	library.grant({ session, archive: "new", read: false }, 3);
	assert.equal(library.append(session, batch("1", 0, [1, 2, 3])), null);
	assert.equal(library.append(session, batch("2", 3, [4, 5], ["1", 2])), 5);
	assert.deepEqual(pages[0].data.parent, { conversation: "1", entry: 2 });
	const page = library.path(at("2", 9));
	assert.deepEqual(numbers(page), [4, 5]);
	assert.equal(page.complete, true);
	assert.deepEqual(numbers(library.branch({ device: "desk", session, conversation: "2", direction: "older" })), [4, 5]);
});

test("路径读取沿用检索授权，禁录后立即不可读", async (t) => {
	const { library, hub } = await open(t);
	library.grant({ session, archive: "all", read: false });
	library.append(session, batch("1", 0, [1, 2]));
	assert.throws(() => library.path(at("1", 2), other), /没有检索档案/);
	library.grant({ session: other, archive: "off", read: true });
	assert.deepEqual(numbers(library.path(at("1", 2), other)), [1, 2]);
	hub.links = [{ id: "desk/a", at: 1, from: at("1", 2), to: { device: "laptop", session: other, conversation: "1", entry: 1 } }];
	library.forget(session);
	assert.deepEqual(library.path(at("1", 2), other), { messages: [], complete: false });
	assert.deepEqual(library.connections({}), { links: [] });
});

test("只列出双方档案都可见的接续关系，按设备和会话筛选，最近的在前", async (t) => {
	const { library, hub, deliver } = await open(t);
	library.grant({ session, archive: "all", read: false });
	library.append(session, batch("1", 0, [1, 2, 3, 4]));
	library.append(session, batch("2", 0, [6], ["1", 2]));
	const to = { device: "laptop", session: other, conversation: "1", entry: 5 };
	const link = (name, from, target = to, time = 10) => ({ id: `desk/${name}`, at: time, from, to: target });
	const seen = (query = {}) => library.connections(query).links.map((item) => item.id);
	hub.links = [link("first", at("1", 3))];
	assert.deepEqual(seen(), [], "接手一侧的档案尚未同步");
	// 接手点之前没有收录消息时仍可确认。
	deliver("laptop", { kind: "page", session: other, conversation: "1", messages: [message(8)] });
	assert.deepEqual(seen(), ["desk/first"]);

	hub.links = [
		link("first", at("1", 3)),
		link("first", at("1", 3)),
		link("later", at("2", 5), to, 20),
		link("unknown-branch", at("7", 9)),
		link("before-archive", { ...at("1", 3), device: "laptop", session: other, entry: 7 }, at("1", 4)),
		link("unknown-target", at("1", 3), { ...to, conversation: "4" }),
		link("missing-device", { ...at("1", 3), device: "phone" }),
		{ id: "desk/broken", at: 1, from: at("1", 3) },
		{ ...link("extra", at("1", 1), to, 5), title: "不应传出" },
	];
	assert.deepEqual(seen(), ["desk/later", "desk/first"]);
	delete hub.links.at(-1).title;
	assert.deepEqual(seen(), ["desk/later", "desk/first", "desk/extra"]);
	assert.deepEqual(seen({ device: "laptop", session: other }), ["desk/later", "desk/first", "desk/extra"]);
	assert.deepEqual(seen({ device: "laptop", session }), [], "设备和会话须属于同一侧");
	assert.deepEqual(library.connections({ session }).links[0], link("later", at("2", 5), to, 20));
	deliver("laptop", { kind: "forget", session: other });
	assert.deepEqual(seen(), []);

	// 旧版 Hub 没有此能力。
	hub.continuations = undefined;
	assert.deepEqual(seen(), []);
});

test("数量超过上限时只返回最近的接续关系", async (t) => {
	const { library, hub, deliver } = await open(t);
	deliver("laptop", { kind: "page", session: other, conversation: "1", messages: [message(1)] });
	deliver("phone", { kind: "page", session, conversation: "1", messages: [message(1)] });
	hub.links = Array.from({ length: 230 }, (_, i) => ({
		id: `phone/${i}`,
		at: i,
		from: at("1", 1, { device: "phone" }),
		to: { device: "laptop", session: other, conversation: "1", entry: 1 },
	}));
	const { links } = library.connections({});
	assert.equal(links.length, 200);
	assert.equal(links[0].at, 229);
	assert.equal(links.at(-1).at, 30);
});

test("本地文件夹模式：分支来源随密文同步，重启后仍可按路径读取", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "h40-lineage-"));
	const folder = join(root, "transfer");
	await mkdir(folder);
	const dirs = ["desk", "laptop"].map((name) => join(root, name));
	const desk = init("chronicle", dirs[0], "desk", { folder });
	const laptop = init("chronicle", dirs[1], "laptop", { folder }, desk.secret);
	pair("chronicle", dirs[0], "laptop", laptop.trusted.laptop);
	pair("chronicle", dirs[1], "desk", desk.trusted.desk);
	const libraries = new Set();
	const start = async (dir) => {
		const library = new Library(load("chronicle", dir));
		libraries.add(library);
		await library.start();
		return library;
	};
	t.after(async () => {
		for (const library of libraries) await library.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const a = await start(dirs[0]);
	a.grant({ session, archive: "all", read: false });
	a.append(session, batch("1", 0, [1, 2, 3]));
	a.append(session, batch("2", 0, [4], ["1", 2]));
	a.append(session, batch("2", 4, [5], ["1", 2]));
	await a.sync();
	let b = await start(dirs[1]);
	await b.sync();
	await b.sync();
	assert.deepEqual(numbers(b.path(at("2", 5))), [1, 2, 4, 5]);
	await b.close();
	libraries.delete(b);
	b = await start(dirs[1]);
	assert.deepEqual(numbers(b.path(at("2", 5))), [1, 2, 4, 5]);
	assert.deepEqual(b.connections({}), { links: [] });
});
