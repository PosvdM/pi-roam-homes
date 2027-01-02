// 真实 Roam：路径工具的检索授权、单分支阅读与接续关系的所有者权限，以及已发布契约的兼容。
import assert from "node:assert/strict";
import test from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { admin, method, obj, oneOf, str, until, viewer, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner, person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import {
	Archive,
	Around,
	Defaults,
	Grant,
	messages,
	Overview,
	Query,
	Results,
	RetentionSettings,
} from "../packages/chronicle/contract.ts";
import {
	Browse,
	browseMessages,
	CurateResult,
	CurateTarget,
	MessagesPage,
	MessagesQuery,
	SessionsPage,
	SessionsQuery,
} from "../packages/chronicle/page-kind.ts";
import { chronicle } from "../packages/chronicle/plugin.ts";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const session = str({ min: 1, max: 100 });
const manage = ["status", "grant", "defaults", "inherit", "rescan", "forget", "sync"];
/** 已发布的 Archive 第 2、3 版和 Browse 第 1 版契约。 */
const ArchiveV2 = chronicle.thing("archive", {
	version: 2,
	seed: { name: "Chronicle", input: {} },
	methods: {
		search: method(Query, Results),
		read: method(Around, Results),
		status: method(obj({}), Overview),
		grant: method(Grant, Overview),
		defaults: method(Defaults, Overview),
		inherit: method(obj({ session }), Overview),
		rescan: method(obj({}), Overview),
		forget: method(obj({ session }), Overview),
		sync: method(obj({}), Overview),
	},
	ticks: {
		query: { label: messages.message("search"), gives: ["search", "read"], atLeast: viewer },
		manage: { label: messages.message("manage"), for: "people", gives: manage, atLeast: admin },
	},
});
const ArchiveV3 = ArchiveV2.evolve((e) =>
	e
		.addMethod("retention", obj({}), RetentionSettings)
		.addMethod("setRetention", RetentionSettings, RetentionSettings)
		.addMethod("locate", obj({ session }), obj({ state: oneOf("active", "archived", "other", "missing", "unknown") }))
		.changeTick("manage", { gives: [...manage, "retention", "setRetention", "locate"] }),
);
const BrowseV1 = chronicle.thing("browse", {
	version: 1,
	seed: { name: "编年史", input: {} },
	methods: {
		sessions: method(SessionsQuery, SessionsPage),
		messages: method(MessagesQuery, MessagesPage),
		keep: method(CurateTarget, CurateResult),
		remove: method(CurateTarget, CurateResult),
	},
	ticks: {
		view: { label: browseMessages.message("view"), for: "people", gives: ["sessions", "messages"], atLeast: admin },
		curate: { label: browseMessages.message("curate"), for: "people", gives: ["keep", "remove"], atLeast: admin },
	},
});

async function call(node, kind, tick, name, args = {}, by) {
	const { server } = node;
	const { pi } = await thingsStore(server.host, ctx);
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: kind.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const client = await server.client(by ?? (await owner(server, ctx)), ctx);
	try {
		return await client.root(async (root) => {
			const api = withTicks(await root.get(kind.contract, { workspace: pi, thing }), tick);
			assert.ok(api, `缺少权限 ${tick}`);
			return api[name](args, root);
		}, ctx);
	} finally {
		await client.close(ctx);
	}
}

test("代理按原有检索授权读取路径，浏览接口只向所有者开放，旧契约继续可用", async (t) => {
	const { a, b } = await two(t, "chronicle", Archive);
	const chat = await sessionWorker(a, ["第一次回答", "第二次回答"]);
	await chat.ask("虚构港口的第一个问题");
	await call(a, ArchiveV2, "manage", "grant", { session: chat.session, archive: "all", read: false });
	await chat.ask("虚构港口的第二个问题");
	const all = { device: "desk", session: chat.session, direction: "older" };
	const { messages: said } = await eventually(
		() => call(a, BrowseV1, "view", "messages", all),
		(page) => page.messages.length === 4,
	);
	const sync = async (node) => {
		await node.call("manage", "sync");
		await eventually(
			() => node.call("manage", "status"),
			(state) => state.status === "ready" && state.pending === 0,
		);
	};
	await sync(a);
	await sync(b);

	// 另一台设备按来信中的位置读取，只到截止编号。
	const point = { device: "desk", session: chat.session, conversation: said[1].conversation, entry: said[1].entry };
	const page = await call(b, Archive, "query", "path", point);
	assert.deepEqual(
		page.messages.map(({ text }) => text),
		["虚构港口的第一个问题", "第一次回答"],
	);
	assert.equal(page.complete, true);
	await assert.rejects(() => call(b, Archive, "query", "path", { ...point, limit: 31 }));
	await assert.rejects(() => call(b, Archive, "query", "path", { ...point, entry: 0 }));

	const harness = await b.harness();
	const lookup = async () => {
		const code = `return await tools.posvdm__chronicle__archive__path(${JSON.stringify(point)})`;
		harness.respond([reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), reply("结束")]);
		await harness.ask("读取交接前的讨论", ctx);
		return harness.results().at(-1);
	};
	assert.match((await lookup()).text, /没有检索档案|forbidden/);
	await b.call("manage", "grant", { session: harness.session, archive: "off", read: true });
	const found = await lookup();
	assert.equal(found.isError, false, found.text);
	assert.match(found.text, /第一次回答/);
	assert.doesNotMatch(found.text, /第二个问题/);

	// 第 3 版的持有者没有新方法，其余照常。
	assert.equal((await call(a, ArchiveV3, "manage", "retention")).days, 14);
	assert.equal((await call(a, ArchiveV3, "query", "search", { query: "虚构港口" })).messages.length, 2);

	const branch = { device: "desk", session: chat.session, conversation: point.conversation, direction: "older" };
	const read = await call(a, Browse, "view", "branch", branch);
	assert.deepEqual(read.messages, said);
	assert.equal(read.complete, true);
	assert.deepEqual(read.path, [{ conversation: point.conversation, through: Number.MAX_SAFE_INTEGER }]);
	assert.equal(read.retention.local, true);
	await assert.rejects(() => call(a, Browse, "view", "branch", { ...branch, direction: "around" }), /游标|invalid/);
	assert.deepEqual(await call(a, Browse, "view", "connections"), { links: [] });

	const { pi } = await thingsStore(a.server.host, ctx);
	const other = await person(a.server, { name: "OtherAdmin", in: [pi], role: "admin" }, ctx);
	const denied = /所有者|nothing given|forbidden|缺少权限/;
	for (const by of [other, { kind: "worker", session: chat.session }]) {
		await assert.rejects(() => call(a, Browse, "view", "branch", branch, by), denied);
		await assert.rejects(() => call(a, Browse, "view", "connections", {}, by), denied);
	}
	// 实例有其他成员后，代理不能再读取路径。
	await assert.rejects(() => call(a, Archive, "query", "path", point, { kind: "worker", session: chat.session }), denied);

	await a.call("manage", "forget", { session: chat.session });
	assert.deepEqual(await call(a, Archive, "query", "path", point), { messages: [], complete: false });
});
