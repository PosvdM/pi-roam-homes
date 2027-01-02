// 校验真实 Inbox 第 4 版契约、第 2、3 版兼容、Schema 边界、worker 工具暴露与仅所有者权限门禁。
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { admin, BACKGROUND_CONTEXT as ctx, method, obj, until, viewer, withTicks } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { owner, person, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-roam/v1/worker";
import { Decision, Inbox, Letter, Link, List, Mail, messages, Overview, Route, Send } from "../packages/courier/contract.ts";
import { courier } from "../packages/courier/plugin.ts";
import {
	Followup,
	PeerPolicy,
	Spawn,
	StopTask,
	TaskAccess,
	TaskList,
	TaskView,
	TaskViews,
} from "../packages/courier/task-schema.ts";
import {
	MOCK_LIVE_COURIER_SERVER,
	mockEdgeCourierServer,
	mockFreshCourierServer,
	mockHomesCourierServer,
} from "./settings-page-fixtures.mjs";

const InboxV2 = courier.thing("inbox", {
	version: 2,
	seed: { name: "Courier", input: {} },
	methods: {
		list: method(List, Mail),
		send: method(Send, Letter),
		respond: method(Decision, Letter),
		status: method(obj({}), Overview),
		sync: method(obj({}), Overview),
		route: method(Route, Overview),
		link: method(Link, Overview),
	},
	ticks: {
		use: { label: messages.message("use"), atLeast: viewer, gives: ["list", "send", "respond"] },
		manage: { label: messages.message("manage"), for: "people", atLeast: admin, gives: ["status", "sync", "route", "link"] },
	},
});

const InboxV3 = InboxV2.evolve((e) =>
	e
		.addMethod("spawn", Spawn, TaskView)
		.addMethod("followup", Followup, TaskView)
		.addMethod("stop", StopTask, TaskView)
		.addMethod("tasks", TaskList, TaskViews)
		.addMethod("taskAccess", obj({}), TaskAccess)
		.addMethod("taskPolicy", PeerPolicy, TaskAccess)
		.changeTick("use", { gives: ["list", "send", "respond", "spawn", "followup", "stop", "tasks"] })
		.changeTick("manage", { gives: ["status", "sync", "route", "link", "taskAccess", "taskPolicy"] }),
);

let root;

before(async () => {
	root = await mkdtemp(join(tmpdir(), "cove-task-contract-"));
});

after(async () => {
	if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function startMock(t, name, serverSource, extraPlugins = []) {
	const dir = join(root, name);
	await mkdir(dir, { recursive: true });
	await cp(resolve(import.meta.dirname, "../dist/courier"), dir, { recursive: true });
	await writeFile(join(dir, "server.ts"), serverSource);
	const server = await testServer(
		{ plugins: [dir, ...extraPlugins], leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30_000 },
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		assert.deepEqual(server.errors, []);
	});
	const { pi } = await thingsStore(server.host, ctx);
	const thing = await server.host.root(
		async (host) => until((await host.get(OneThing, { kind: Inbox.name })).thing, (id) => id !== "", host),
		ctx,
	);
	const ownerClient = await server.client(await owner(server, ctx), ctx);
	t.after(() => ownerClient.close(ctx));
	const call = (tick, fn, args = {}, client = ownerClient, kind = Inbox, workspace = pi) =>
		client.root(async (host) => {
			const held = await host.get(kind.contract, { workspace, thing });
			const api = withTicks(held, tick);
			assert.ok(api, `缺少权限 ${tick}`);
			return api[fn](args, host);
		}, ctx);
	return { dir, server, pi, thing, ownerClient, call };
}

test("Inbox 第 4 版契约兼容第 2、3 版持有者，校验参数边界且 worker 不暴露管理方法", async (t) => {
	const freshMode = join(root, "v-fresh-mode.json");
	const edgeMode = join(root, "v-edge-mode.txt");
	await writeFile(freshMode, "fresh");
	await writeFile(edgeMode, "fixed");

	const variants = [
		["homes", mockHomesCourierServer(join(root, "trace-homes.jsonl")), "desk-main"],
		["fresh", mockFreshCourierServer(join(root, "trace-fresh.jsonl"), freshMode), "fresh-main"],
		["edge", mockEdgeCourierServer(edgeMode), "edge-main"],
		["live", MOCK_LIVE_COURIER_SERVER, "desk-main"],
	];

	for (const [name, source, device] of variants) {
		const env = await startMock(t, `v-${name}`, source, name === "fresh" ? [TEST_MODEL_PROVIDER] : []);
		// 第 2 版持有者仍可读取状态和旧信列表。
		assert.equal((await env.call("manage", "status", {}, env.ownerClient, InboxV2)).device, device);
		assert.ok(Array.isArray((await env.call("use", "list", {}, env.ownerClient, InboxV2)).letters));
		// 第 3 版持有者仍可读取任务和权限。
		assert.equal((await env.call("manage", "taskAccess", {}, env.ownerClient, InboxV3)).supported, true);
		assert.deepEqual(await env.call("use", "tasks", {}, env.ownerClient, InboxV3), { tasks: [] });
		assert.equal((await env.call("manage", "handoffAccess", {})).supported, true);
		const access = await env.call("manage", "taskAccess", {});
		assert.equal(access.supported, true);
		assert.deepEqual(await env.call("use", "tasks", {}), { tasks: [] });

		if (name === "fresh") {
			// 契约 Schema 层拒绝超长字段（不依赖服务端实现）。
			await assert.rejects(
				env.call("use", "spawn", { key: "k", to: "laptop-peer", title: "超长", text: "字".repeat(24_001) }),
				(err) => err?.code === "invalid",
			);
			await assert.rejects(
				env.call("manage", "taskPolicy", { peer: "laptop-peer", send: true, receive: false, revision: "r".repeat(257) }),
				(err) => err?.code === "invalid",
			);
			// 真实 worker.ts 仅向主会话暴露 use 工具，不暴露设备授权的读写接口。
			const harness = await testHarness(env.server, { plugins: [env.dir] }, ctx);
			t.after(() => harness.close(ctx));
			// 命名空间内容较长时 api 只列工具名。保留目录用来检查管理权限，按全名逐个查询签名。
			const methods = ["list", "send", "respond", "spawn", "followup", "stop", "tasks", "handoff", "handoff_status"];
			const code = `
				const namespace = "posvdm__courier__inbox";
				text(await api(namespace));
				for (const method of ${JSON.stringify(methods)}) {
					const name = namespace + "__" + method;
					text((await api(name)).split("\\n").filter(line => line.includes(name + "(")).join("\\n"));
				}
			`;
			harness.respond([reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), reply("结束")]);
			assert.equal((await harness.ask("检查工具列表", ctx)).status, "done");
			const exposed = harness.results().at(-1).text;
			for (const fn of methods) {
				assert.match(exposed, new RegExp(`posvdm__courier__inbox__${fn}\\(`));
			}
			assert.doesNotMatch(exposed, /(?:task|handoff)_?(?:access|policy)/i);
		}
	}
});

test("权限边界：任务和自动交接授权仅限真人所有者，非所有者管理员与会话代理均被拒绝", async (t) => {
	const modeFile = join(root, "auth-mode.json");
	await writeFile(modeFile, "fresh");
	const env = await startMock(t, "auth-courier", mockFreshCourierServer(join(root, "trace-auth.jsonl"), modeFile), [
		TEST_MODEL_PROVIDER,
	]);

	// 单人实例下会话代理在自身会话工作区持有 use 权限，但拿不到 manage 权限。
	const harness = await testHarness(env.server, { plugins: [env.dir] }, ctx);
	t.after(() => harness.close(ctx));
	const agentClient = await env.server.client({ kind: "worker", session: harness.session }, ctx);
	t.after(() => agentClient.close(ctx));
	await agentClient.root(async (host) => {
		const held = await host.get(Inbox.contract, { workspace: harness.session, thing: env.thing });
		assert.equal(withTicks(held, "manage"), undefined, "会话代理不应获得 manage 权限");
		assert.deepEqual(await withTicks(held, "use").tasks({}, host), { tasks: [] });
	}, ctx);

	// 非所有者真人即使有根工作区 admin 角色，也被 policy.ts 的 gate 拒绝。
	const otherAdmin = await person(env.server, { name: "协作成员", in: [env.pi], role: "admin" }, ctx);
	const otherClient = await env.server.client(otherAdmin, ctx);
	t.after(() => otherClient.close(ctx));
	for (const [tick, fn, args] of [
		["manage", "handoffAccess", {}],
		["manage", "handoffPolicy", { peer: "laptop-peer", send: true, receive: false, revision: "" }],
		["manage", "taskAccess", {}],
		["manage", "taskPolicy", { peer: "laptop-peer", send: true, receive: false, revision: "" }],
		["manage", "status", {}],
		["manage", "route", { topics: true, session: "", notify: true }],
		["use", "tasks", {}],
	]) {
		await assert.rejects(env.call(tick, fn, args, otherClient), /所有者|forbidden/i, `非所有者不应调用 ${fn}`);
	}

	// 多人实例下会话代理也失去 use 访问权，所有者本人仍可访问。
	await assert.rejects(env.call("use", "tasks", {}, agentClient, Inbox, harness.session), /所有者|单人|forbidden/i);
	await assert.rejects(env.call("use", "list", {}, agentClient, Inbox, harness.session), /所有者|单人|forbidden/i);
	assert.equal((await env.call("manage", "taskAccess", {})).supported, true);
});
