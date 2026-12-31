import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import test from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { person } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const find = async (node, query) => (await node.call("query", "search", { query })).messages;
async function sync(node) {
	await node.call("manage", "sync");
	return eventually(
		() => node.call("manage", "status"),
		(v) => v.status !== "syncing",
	);
}

test("独立安装：两个 Roam 实例补录、增量同步、断线重试、离线查询和永久禁录", async (t) => {
	const { a, b, folder } = await two(t, "chronicle", Archive);
	assert.equal((await sync(a)).status, "ready");
	const h = await sessionWorker(a, ["虚构海岛的第一盏灯。", "确认", "第二盏灯在虚构港口。"]);
	await h.ask("海岛的灯塔在哪儿？", ctx);
	assert.deepEqual(await find(a, "海岛"), []);
	const session = h.session;
	await a.call("manage", "grant", { session, archive: "new", read: false });
	await h.ask("只有授权后才收录的岛屿");
	await eventually(
		() => find(a, "岛屿"),
		(rows) => rows.length === 1,
	);
	assert.deepEqual(await find(a, "海岛"), []);
	await a.call("manage", "grant", { session, archive: "all", read: false });

	const old = await eventually(
		() => find(a, "海岛"),
		(rows) => rows.length === 2,
	);
	assert.equal(old.find((row) => row.role === "user").text, "海岛的灯塔在哪儿？");

	await a.call("manage", "grant", { session, archive: "new", read: false });
	await rename(folder, `${folder}.offline`);

	await h.ask("那第二盏灯呢？", ctx);
	await eventually(
		() => find(a, "第二盏灯"),
		(rows) => rows.length === 2,
	);
	const offline = await sync(a);
	assert.equal(offline.status, "error");
	assert.equal(offline.pending, 1);
	assert.deepEqual(await find(b, "海岛"), []);
	await rename(`${folder}.offline`, folder);
	assert.equal((await sync(a)).pending, 0);
	assert.equal((await sync(b)).status, "ready");
	await sync(b);
	assert.deepEqual(await find(b, "海岛"), old);
	const { device, conversation, entry } = old[0];
	const read = await b.call("query", "read", { device, conversation, entry, session, radius: 4 });
	assert.equal(read.messages.length, 6);
	await rename(folder, `${folder}.offline`);
	await b.restart();
	assert.equal((await sync(b)).status, "error");
	assert.deepEqual(await find(b, "海岛"), old);
	const h2 = await b.harness();
	async function lookup() {
		h2.respond([
			reply([fauxToolCall("codemode", { code: 'return await tools.posvdm__chronicle__archive__search({query:"海岛"})' })], {
				stopReason: "toolUse",
			}),
			reply("结束"),
		]);
		await h2.ask("请找海岛", ctx);
		return h2.results().at(-1);
	}
	assert.match((await lookup()).text, /没有检索档案|forbidden/);
	await b.call("manage", "grant", { session: h2.session, archive: "off", read: true });
	const result = await lookup();
	assert.equal(result.isError, false, result.text);
	assert.match(result.text, /海岛的灯塔/);
	await a.call("manage", "grant", { session, archive: "new", read: true });
	await person(a.server, { name: "Guest", in: [session], role: "viewer" }, ctx);
	const restricted = await a.call("manage", "grant", { session, archive: "new", read: false });
	assert.equal(restricted.grants.find((g) => g.session === session).read, false);
	await a.call("manage", "forget", { session });
	assert.deepEqual(await find(a, "海岛"), []);
	await rename(`${folder}.offline`, folder);
	await sync(a);
	await a.stop();
	await sync(b);
	assert.deepEqual(await find(b, "海岛的灯塔"), []);
});
