import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { until, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner, person, TEST_MODEL_PROVIDER, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Browse } from "../packages/chronicle/page-kind.ts";
import { directory } from "../packages/core/config.ts";
import { configureHub } from "../packages/core/hub.ts";
import { registerDevice, startHomes } from "../services/homes/server.mjs";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

const pluginPath = resolve(process.env.HOMES_PACKED_DIR ?? "dist", "chronicle");

async function browseThing(server) {
	const workspace = (await thingsStore(server.host, ctx)).pi;
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: Browse.name })).thing, (id) => id !== "", root),
		ctx,
	);
	return { workspace, thing };
}

async function callBrowse(server, by, method, args = {}) {
	const { workspace, thing } = await browseThing(server);
	const client = await server.client(by, ctx);
	return client.root(async (root) => {
		const held = await root.get(Browse.contract, { workspace, thing });
		const api = withTicks(held, "view");
		assert.ok(api, "缺少 view 权限");
		return api[method](args, root);
	}, ctx);
}

test("未初始化时所有者收到 ready: false，非所有者与代理一律被拒绝而非返回未就绪", async (t) => {
	const server = await testServer(
		{ plugins: [pluginPath, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30000 },
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		assert.deepEqual(server.errors, []);
	});

	const me = await owner(server, ctx);
	const { workspace, thing } = await browseThing(server);

	// 确认内置种子名称为“编年史”。
	const store = await thingsStore(server.host, ctx);
	const place = await store.placeOf(thing, ctx);
	assert.equal(place?.name, "编年史");

	// 实例所有者收到 ready: false。
	assert.deepEqual(await callBrowse(server, me, "sessions", {}), {
		ready: false,
		devices: [],
		sessions: [],
		more: false,
	});
	assert.deepEqual(
		await callBrowse(server, me, "messages", {
			device: "desk",
			session: "abcdef00-1234-7777-8888-000000000001",
			direction: "older",
		}),
		{
			ready: false,
			messages: [],
			hasBefore: false,
			hasAfter: false,
		},
	);
	await assert.rejects(
		() =>
			callBrowse(server, me, "messages", {
				device: "desk",
				session: "abcdef00-1234-7777-8888-000000000001",
				direction: "around",
			}),
		/游标|invalid/,
	);

	// 非所有者普通成员（viewer）既拿不到 view 权限，也被 things 层拒绝。
	const viewer = await person(server, { name: "Viewer", in: [workspace], role: "viewer" }, ctx);
	const viewerClient = await server.client(viewer, ctx);
	await assert.rejects(
		() => viewerClient.root(async (root) => root.get(Browse.contract, { workspace, thing }), ctx),
		/nothing given|forbidden/,
	);

	// 非所有者管理员即使在工作区是 admin，服务端仍按所有者校验拒绝，不返回 ready: false。
	const otherAdmin = await person(server, { name: "OtherAdmin", in: [workspace], role: "admin" }, ctx);
	await assert.rejects(() => callBrowse(server, otherAdmin, "sessions", {}), /所有者|forbidden/);
	await assert.rejects(
		() =>
			callBrowse(server, otherAdmin, "messages", {
				device: "desk",
				session: "abcdef00-1234-7777-8888-000000000001",
				direction: "older",
			}),
		/所有者|forbidden/,
	);
});

test("就绪后所有者可独立于代理检索权限只读浏览，代理和非所有者始终被拒，不反查未归档会话", async (t) => {
	const { a } = await two(t, "chronicle", Archive);
	const me = await owner(a.server, ctx);

	// 准备两个会话：一个手动归档但关闭代理 read 权限；另一个保持未归档。
	const archived = await sessionWorker(a, ["已归档的回复内容"]);
	const unarchived = await sessionWorker(a, ["未归档的私密回复"]);
	await archived.ask("星辰港湾的归档记录");
	await unarchived.ask("绝对不能反查的未归档内容");

	await a.call("manage", "grant", { session: archived.session, archive: "all", read: false });
	await eventually(
		async () => (await callBrowse(a.server, me, "sessions", {})).sessions,
		(list) => list.some((s) => s.session === archived.session && s.count >= 2),
	);

	// 默认代理检索关闭时，所有者依然可通过 Browse 浏览会话与消息。
	const list = await callBrowse(a.server, me, "sessions", {});
	assert.equal(list.ready, true);
	assert.deepEqual(list.devices, ["desk"]);
	assert.deepEqual(
		list.sessions.map((s) => s.session),
		[archived.session],
	);
	// 旧版文件夹模式不上传标题，Browse 不得反查 Roam 的会话名称。
	assert.equal(list.sessions[0].title, undefined);

	const msgs = await callBrowse(a.server, me, "messages", {
		device: "desk",
		session: archived.session,
		direction: "older",
	});
	assert.equal(msgs.ready, true);
	assert.equal(msgs.title, undefined);
	assert.deepEqual(
		msgs.messages.map((m) => m.text),
		["星辰港湾的归档记录", "已归档的回复内容"],
	);

	// 未归档会话查不到消息也不暴露标题。
	const missing = await callBrowse(a.server, me, "messages", {
		device: "desk",
		session: unarchived.session,
		direction: "older",
	});
	assert.deepEqual(missing, { ready: true, messages: [], hasBefore: false, hasAfter: false });

	// 即使为代理会话开启了全局检索和单独 read 授权，代理既看不到 Browse 工具，也拿不到 view 权限。
	await a.call("manage", "defaults", { archive: false, read: true });
	const harness = await a.harness();
	await a.call("manage", "grant", { session: harness.session, archive: "off", read: true });

	harness.respond([
		reply(
			[
				fauxToolCall("codemode", {
					code: "const keys = Object.keys(tools).filter((k) => k.includes('chronicle')); return { keys };",
				}),
			],
			{ stopReason: "toolUse" },
		),
		reply("完成"),
	]);
	await harness.ask("检查可用工具", ctx);
	const toolResult = harness.results().at(-1);
	assert.equal(toolResult.isError, false);
	assert.match(toolResult.text, /posvdm__chronicle__archive__search/);
	assert.doesNotMatch(toolResult.text, /browse/);

	// 代理主体直接请求 Browse 契约会被拒绝，拿不到 view 权限。
	const { workspace, thing } = await browseThing(a.server);
	const agentClient = await a.server.client({ kind: "worker", session: harness.session }, ctx);
	await assert.rejects(
		() => agentClient.root(async (root) => root.get(Browse.contract, { workspace, thing }), ctx),
		/nothing given|forbidden/,
	);

	// 加入非所有者管理员：仍被服务端拒绝，且所有者本人仍可继续只读浏览。
	const otherAdmin = await person(a.server, { name: "SecondAdmin", in: [workspace], role: "admin" }, ctx);
	await assert.rejects(() => callBrowse(a.server, otherAdmin, "sessions", {}), /所有者|forbidden/);
	await assert.rejects(
		() =>
			callBrowse(a.server, otherAdmin, "messages", {
				device: "desk",
				session: archived.session,
				direction: "older",
			}),
		/所有者|forbidden/,
	);
	assert.equal((await callBrowse(a.server, me, "sessions", {})).sessions.length, 1);

	// 永久禁录后 Browse 立刻不可见。
	await a.call("manage", "forget", { session: archived.session });
	assert.deepEqual(await callBrowse(a.server, me, "sessions", {}), {
		ready: true,
		devices: [],
		sessions: [],
		more: false,
	});
});

test("Homes 模式下服务端 Browse 返回已过滤的安全标题", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "browse-homes-roam-"));
	const data = join(root, "homes");
	await mkdir(data);
	const homes = await startHomes({ dir: data, port: 0 });
	let server = await testServer(
		{ plugins: [pluginPath, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30000 },
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		assert.deepEqual(server.errors, []);
		await homes.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});

	const dir = directory("chronicle", server.dataDir, server.home);
	configureHub(dir, { url: homes.url, device: "desk", token: registerDevice(data, "desk") });
	server = await server.restart(ctx);

	const me = await owner(server, ctx);
	const h = await sessionWorker({ server }, ["收到Homes归档"]);
	await h.ask("海湾灯塔巡检记录");

	// 通过 Archive 手动开启全部历史归档（关闭代理 read 权限）。
	const workspace = (await thingsStore(server.host, ctx)).pi;
	const archiveThing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: Archive.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const ownerClient = await server.client(me, ctx);
	await ownerClient.root(async (root) => {
		const held = await root.get(Archive.contract, { workspace, thing: archiveThing });
		await withTicks(held, "manage").grant({ session: h.session, archive: "all", read: false }, root);
	}, ctx);

	// 等待会话归档完成，验证 Browse 返回“演示”标题且可检索标题。
	const page = await eventually(
		() => callBrowse(server, me, "sessions", { query: "演示" }),
		(res) => res.ready && res.sessions.some((s) => s.session === h.session),
	);
	assert.equal(page.sessions[0].title, "演示");
	const detail = await callBrowse(server, me, "messages", {
		device: "desk",
		session: h.session,
		direction: "older",
	});
	assert.equal(detail.ready, true);
	assert.equal(detail.title, "演示");
	assert.deepEqual(
		detail.messages.map((m) => m.text),
		["海湾灯塔巡检记录", "收到Homes归档"],
	);
});
