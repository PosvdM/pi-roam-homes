import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { Archive } from "../packages/chronicle/contract.ts";
import { SearchIndex } from "../packages/chronicle/index.ts";
import { Library } from "../packages/chronicle/library.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, startHomes } from "../services/homes/server.mjs";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const id = (n) => `abcdef00-1234-7777-8888-${String(n).padStart(12, "0")}`;
const session = id(1);
const conversation = "1";
const me = "owner";
const demo = "虚构港口的灯塔";

/** 回环地址上的 Homes 服务。停止后以相同端口恢复，模拟断网。 */
async function homes(t) {
	const root = await mkdtemp(join(tmpdir(), "archive-homes-"));
	const data = join(root, "service");
	await mkdir(data);
	let service = await startHomes({ dir: data, port: 0 });
	const { url } = service;
	const libraries = [];
	t.after(async () => {
		for (const item of libraries) await item.library.close();
		await service.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	return {
		url,
		data,
		stop: () => service.close(),
		resume: async () => {
			service = await startHomes({ dir: data, port: Number(new URL(url).port) });
		},
		pages: () => readSnapshot(data).chronicle.filter((item) => item.data.kind === "page"),
		async open(device, { name = device, token = registerDevice(data, device) } = {}) {
			const dir = join(root, name);
			configureHub(dir, { url, device, token });
			const item = { token, dir };
			item.start = async () => {
				item.hub = openHub("chronicle", dir);
				item.library = new Library(item.hub);
				await item.library.start();
			};
			item.restart = async () => {
				await item.library.close();
				await item.start();
			};
			await item.start();
			libraries.push(item);
			return item;
		},
	};
}
const message = (entry, { text = demo, author = me, role = "user", at = 1000 + entry } = {}) => ({
	entry,
	at,
	role,
	text,
	...(role === "user" ? { author } : {}),
});
const page = (entry, options = {}) => ({
	conversation,
	after: entry - 1,
	through: entry,
	messages: [message(entry, options)],
	...(options.openings && { openings: options.openings }),
});
const entries = (library) =>
	library
		.search({ query: "灯塔", limit: 30 })
		.messages.map((row) => row.entry)
		.sort((a, b) => a - b);
const synced = (item) =>
	eventually(
		async () => {
			await item.library.sync();
			return item.library.status();
		},
		(status) => status.pending === 0 && !status.problem,
	);

test("离线归档随授权游标一起保存，重启和重新扫描不重复提交，其他设备可离线检索", async (t) => {
	const service = await homes(t);
	const desk = await service.open("desk");
	const laptop = await service.open("laptop");
	assert.equal(desk.library.status().transport, "homes");
	assert.deepEqual(desk.library.status().defaults, { archive: false, read: false });
	assert.equal(desk.library.append(session, page(1), me), null);
	await synced(desk);
	await service.stop();

	desk.library.setDefaults({ archive: true, read: false });
	assert.equal(desk.library.append(session, page(1), me, "灯塔记录"), 1);
	assert.equal(desk.library.append(session, page(2, { role: "assistant" }), me, "灯塔记录"), 2);
	assert.equal(desk.library.append(session, page(2, { role: "assistant" }), me), null);
	assert.throws(() => desk.library.search({ query: "灯塔" }, session, true));
	await desk.restart();
	assert.equal(desk.library.cursor(session, conversation, true), 2);
	assert.deepEqual(entries(desk.library), [1, 2]);
	assert.equal(desk.library.status().pending, 2);

	await service.resume();
	await synced(desk);
	await synced(laptop);
	assert.deepEqual(entries(laptop.library), [1, 2]);
	assert.deepEqual(
		laptop.library
			.status()
			.devices.map(({ device }) => device)
			.sort(),
		["desk", "laptop"],
	);
	const stored = service.pages();
	assert.deepEqual(
		stored.flatMap(({ data }) => data.messages.map((m) => m.entry)),
		[1, 2],
	);
	assert.ok(stored.every(({ device, data }) => device === "desk" && data.title === "灯塔记录"));
	assert.doesNotMatch(JSON.stringify(stored), /author|owner/);

	// 手动授权全部历史会从头扫描，只提交尚未收录的消息。
	desk.library.grant({ session, archive: "all", read: false });
	assert.equal(desk.library.cursor(session, conversation), 0);
	const again = { conversation, after: 0, through: 3, messages: [message(1), message(2, { role: "assistant" }), message(3)] };
	assert.equal(desk.library.append(session, again), 3);
	await synced(desk);
	assert.deepEqual(
		service.pages().map(({ data }) => data.messages.map((m) => m.entry)),
		[[1], [2], [3]],
	);
	await synced(laptop);
	await service.stop();
	await laptop.restart();
	assert.deepEqual(entries(laptop.library), [1, 2, 3]);
	assert.ok(laptop.library.status().devices.every(({ online }) => !online));
});

test("永久禁录清除待发送的正文，重启、重新授权和重建设备都不能恢复", async (t) => {
	const service = await homes(t);
	const desk = await service.open("desk");
	const laptop = await service.open("laptop");
	desk.library.setDefaults({ archive: true, read: true });
	desk.library.append(session, page(1), me);
	desk.library.append(id(2), page(1), me);
	await synced(desk);
	await synced(laptop);
	assert.equal(entries(laptop.library).length, 2);
	await service.stop();
	desk.library.grant({ session, archive: "all", read: true });
	desk.library.append(session, {
		conversation,
		after: 0,
		through: 2,
		messages: [message(1), message(2, { text: "未发送的灯塔" })],
	});
	desk.library.forget(session);
	const check = () => {
		const { library } = desk;
		assert.equal(library.cursor(session, conversation, true), null);
		assert.equal(library.append(session, page(1), me), null);
		assert.deepEqual(entries(library), [1]);
		assert.deepEqual(library.status().grants, []);
		assert.throws(() => library.grant({ session, archive: "all", read: true }));
		assert.throws(() => library.inherit(session));
		assert.throws(() => library.search({ query: "灯塔" }, session, true));
	};
	check();
	await desk.restart();
	check();
	assert.equal(desk.library.status().pending, 1);
	await service.resume();
	await synced(desk);
	assert.deepEqual(
		service.pages().map(({ data }) => data.session),
		[id(2)],
	);
	await synced(laptop);
	assert.equal(entries(laptop.library).length, 1);
	await laptop.restart();
	assert.equal(entries(laptop.library).length, 1);

	// 同名设备使用空的数据目录，在收到禁录标记前就开启了归档。
	await desk.library.close();
	await service.stop();
	const rebuilt = await service.open("desk", { name: "desk-rebuilt", token: desk.token });
	rebuilt.library.grant({ session, archive: "all", read: true });
	assert.equal(rebuilt.library.append(session, page(1)), 1);
	await service.resume();
	await synced(rebuilt);
	assert.equal(rebuilt.library.cursor(session, conversation), null);
	assert.deepEqual(rebuilt.library.status().grants, []);
	assert.equal(entries(rebuilt.library).length, 1);
	assert.equal(service.pages().length, 1);
});

test("服务端拒绝的页面从检索中撤回，不阻塞后续消息，重新扫描可以再次提交", async (t) => {
	const service = await homes(t);
	const desk = await service.open("desk");
	desk.library.grant({ session, archive: "all", read: false });
	// 公元 10000 年无法写入备份路径，服务端返回 400。
	desk.library.append(session, page(1, { at: 253402300800000 }));
	desk.library.append(session, page(2));
	await eventually(async () => {
		await desk.library.sync();
		return desk.library.status().pending === 0;
	});
	assert.match(desk.library.status().problem, /拒绝/);
	assert.deepEqual(entries(desk.library), [2]);
	await desk.restart();
	assert.deepEqual(entries(desk.library), [2]);
	desk.library.grant({ session, archive: "off", read: false });
	desk.library.grant({ session, archive: "all", read: false });
	desk.library.append(session, { conversation, after: 0, through: 2, messages: [message(1), message(2)] });
	await eventually(() => service.pages().length === 2);
	assert.deepEqual(entries(desk.library), [1, 2]);
});

test("本机事务失败时，消息、游标、授权和禁录都不生效，可以重试", async (t) => {
	const service = await homes(t);
	const { library, hub } = await service.open("desk");
	library.grant({ session, archive: "all", read: true });
	const failing = (event) =>
		hub.db.exec(`CREATE TRIGGER broken BEFORE ${event} ON cursors BEGIN SELECT RAISE(ABORT, '磁盘已满'); END`);
	failing("INSERT");
	assert.throws(() => library.append(session, page(1)));
	assert.equal(library.cursor(session, conversation), 0);
	assert.deepEqual(entries(library), []);
	hub.db.exec("DROP TRIGGER broken");
	assert.equal(library.append(session, page(1)), 1);
	assert.deepEqual(entries(library), [1]);

	failing("DELETE");
	assert.throws(() => library.forget(session));
	assert.equal(library.status().grants.length, 1);
	hub.db.exec("DROP TRIGGER broken");
	library.forget(session);
	assert.equal(library.cursor(session, conversation), null);
	assert.equal(library.status().pending, 1);
	assert.deepEqual(entries(library), []);
});

test("标题不取自插件、其他代理、其他人或含凭据的输入", async (t) => {
	const service = await homes(t);
	const { library, hub } = await service.open("desk");
	library.setDefaults({ archive: true, read: false });
	const long = "很长的标题".repeat(100);
	const secret = `部署 ${"说明".repeat(47)} ghp_abcdefghijklmnop`;
	const cases = [
		["手动改过的名称", [{ text: "插件的消息" }], "手动改过的名称"],
		["  两行\n名称\u0000 ", [], "两行 名称"],
		["自己的话", [{ text: "自己的话，后面还有", author: me }], "自己的话"],
		["插件的消息", [{ text: "插件的消息，后面还有" }]],
		["访客的消息", [{ text: "访客的消息", author: "guest" }]],
		["第二条来源", [{ text: "自己的话", author: me }, { text: "第二条来源" }]],
		["token: super-secret", []],
		// Roam 只取开头 100 个字符，令牌被截断后不再匹配凭据规则。
		[secret.slice(0, 100), [{ text: secret, author: me }]],
		["", []],
		[long, [], long.slice(0, 200)],
	];
	for (const [i, [name, openings]] of cases.entries()) library.append(session, page(i + 1, { openings }), me, name);
	const titles = hub.db
		.prepare("SELECT data FROM hub_updates ORDER BY rowid")
		.all()
		.map((row) => JSON.parse(row.data).title);
	assert.deepEqual(
		titles,
		cases.map(([, , title]) => title),
	);
	// 手动授权由所有者决定是否收录其他人的消息，标题按同样范围处理。
	library.grant({ session: id(2), archive: "all", read: false });
	library.append(id(2), page(1, { author: "guest", openings: [{ text: "访客的消息", author: "guest" }] }), undefined, "访客的消息");
	const last = hub.db.prepare("SELECT data FROM hub_updates ORDER BY rowid DESC LIMIT 1").get();
	assert.equal(JSON.parse(last.data).title, "访客的消息");
});

test("索引经过多次独立事务后，更新、撤回和禁录都不受内部编号超过 2^53 的影响", () => {
	const row = (session, entry, text = demo) => ({ device: "desk", session, conversation, entry, at: entry, role: "user", text });
	const find = (index, query) =>
		index
			.search({ query, limit: 30 })
			.map((found) => found.entry)
			.sort((a, b) => a - b);
	// FTS5 每 16 次独立事务合并一次分段，编号是否超限取决于合并进度，因此逐个检查。
	for (let total = 14; total <= 66; total++) {
		const index = new SearchIndex();
		for (let i = 1; i <= total; i++) index.add([row(i > total - 3 ? "a" : "b", i)]);
		index.add([row("a", total, "更新后的雪山")]);
		assert.deepEqual(find(index, "更新后"), [total]);
		index.drop([row("a", total - 1), row("a", total)]);
		assert.equal(index.has(row("a", total - 1)), false);
		assert.deepEqual(find(index, "更新后"), [total]);
		index.remove("desk", "a");
		assert.deepEqual(find(index, "更新后"), []);
		assert.ok(index.search({ query: "灯塔", limit: 30 }).every((found) => found.session === "b"));
		index.close();
	}
});

test("真实 Roam：优先使用 Homes 配置，提交会话名称，重启后续传，配置损坏时不改用旧模式", async (t) => {
	const service = await homes(t);
	const { a, b, folder } = await two(t, "chronicle", Archive);
	for (const [node, device] of [
		[a, "desk"],
		[b, "laptop"],
	]) {
		configureHub(node.dir, { url: service.url, device, token: registerDevice(service.data, device) });
		await node.restart();
	}
	const find = async (node, query) => (await node.call("query", "search", { query })).messages;
	const status = await a.call("manage", "status");
	assert.deepEqual(status.defaults, { archive: false, read: false });
	assert.equal(status.transport, "homes");
	assert.equal(status.devices[0].device, "desk");
	const own = await sessionWorker(a, ["第一座灯塔。", "第二座灯塔。"], { nameFromFirstMessage: true });
	await own.ask("灯塔在哪儿？");
	const other = await sessionWorker(a, ["收到灯塔通知。"], { nameFromFirstMessage: true });
	await a.server.host.root(async (root) => {
		const control = await root.get(SessionControl, { session: other.session }, { readyTimeout: 10000 });
		const author = { kind: "plugin", plugin: "acme.hook", name: "演示插件" };
		await control.send({ text: "插件写入的开头", author, whenBusy: "followUp", requestId: "archive-hook" }, root);
	}, ctx);
	await eventually(async () => (await other.entries()).some((entry) => entry.kind === "pi.assistant"));
	assert.deepEqual(await find(a, "灯塔"), []);
	assert.deepEqual(service.pages(), []);

	await a.call("manage", "defaults", { archive: true, read: false });
	await eventually(
		() => find(b, "灯塔"),
		(rows) => rows.length === 3,
	);
	const titles = (session) => service.pages().flatMap(({ data }) => (data.session === session ? [data.title] : []));
	assert.deepEqual([...new Set(titles(own.session))], ["灯塔在哪儿？"]);
	assert.deepEqual([...new Set(titles(other.session))], [undefined]);
	assert.doesNotMatch(JSON.stringify(service.pages()), /插件写入|演示插件/);

	await eventually(
		() => a.call("manage", "status"),
		(overview) => !overview.progress.running,
	);
	await service.stop();
	await own.ask("断线时的灯塔");
	await eventually(
		() => find(a, "灯塔"),
		(rows) => rows.length === 5,
	);
	await a.restart();
	assert.equal((await find(a, "灯塔")).length, 5);
	await service.resume();
	await a.call("manage", "sync");
	await b.call("manage", "sync");
	await eventually(
		async () => {
			await b.call("manage", "sync");
			return find(b, "灯塔");
		},
		(rows) => rows.length === 5,
	);
	const numbers = service
		.pages()
		.flatMap(({ data }) => data.messages.map((m) => `${data.session}/${data.conversation}/${m.entry}`));
	assert.equal(numbers.length, new Set(numbers).size);

	// 旧模式配置仍在，损坏的 Homes 配置不能使它重新启用。
	const path = join(a.dir, "homes.json");
	const config = await readFile(path, "utf8");
	await writeFile(path, "{}");
	await a.restart();
	const broken = await a.call("manage", "status");
	assert.equal(broken.status, "error");
	assert.match(broken.problem, /Homes/);
	await assert.rejects(find(a, "灯塔"));
	await writeFile(path, config);
	assert.deepEqual(await readdir(join(folder, "chronicle")).catch(() => []), []);
});
