import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionDefaultsKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testHarness,
	testModelProvider,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { directory } from "../packages/core/config.ts";
import { configureHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";
import { ctx, sessionWorker } from "./roam.mjs";

export { ctx, sessionWorker };

// 跳过与插件端到端流程无关的内置插件，缩短隔离测试实例冷启动时间。
export const LEAVE_OUT = [
	"agent-to-agent",
	"backup",
	"canvas",
	"debug",
	"docs",
	"html-widgets",
	"markdown-documents",
	"mcp",
	"model-tools",
	"onboarding",
	"ports",
	"public-address",
	"radius",
	"ssh",
	"subagents",
	"terminals",
	"vcs",
];

/** 在限定时间内轮询状态直到满足条件。 */
export async function eventually(read, done = (value) => !!value, timeoutMs = 25000) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (true) {
		last = await read();
		if (done(last)) return last;
		if (Date.now() >= deadline) break;
		await wait(50);
	}
	assert.fail(`等待状态变化超时（最后值：${JSON.stringify(last)}）`);
}

/** 启动独立临时目录中的 Homes 服务，支持在原端口重启并复用 SQLite 数据。 */
export async function startHomesServer(t, { manageCleanup = true, retention = false } = {}) {
	const root = await mkdtemp(join(tmpdir(), "homes-e2e-"));
	const dir = join(root, "server");
	await mkdir(dir, { recursive: true });
	let server;
	try {
		if (retention) {
			// 先创建空的 v2 库，关闭所有连接后再离线切换。
			const initial = await startHomes({ dir, port: 0 });
			await initial.close();
			const { activateRetention } = await import("../services/homes/activate.mjs");
			activateRetention({ dir, empty: true });
		}
		server = await startHomes({ dir, port: 0 });
	} catch (error) {
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
		throw error;
	}
	const port = Number(new URL(server.url).port);
	const baseUrl = server.url;
	const handle = {
		root,
		dir,
		port,
		get url() {
			return server?.url ?? baseUrl;
		},
		register(device) {
			return registerDevice(dir, device);
		},
		revoke(device) {
			return revokeDevice(dir, device);
		},
		snapshot() {
			return readSnapshot(dir);
		},
		async stop() {
			if (!server) return;
			const closing = server;
			server = undefined;
			await closing.close();
		},
		async restart() {
			await handle.stop();
			server = await startHomes({ dir, port });
			return server;
		},
		async cleanup() {
			await handle.stop();
			await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		},
	};
	if (manageCleanup) t.after(() => handle.cleanup());
	return handle;
}

/** 启动连接同一 Homes 服务的两台隔离 Pi 测试实例，加载正式构建产物且不写入旧模式配置。 */
export async function twoHomes(
	t,
	service,
	kind,
	{
		pluginPath = resolve(process.env.HOMES_PACKED_DIR ?? "dist", service),
		devices = ["desk", "laptop"],
		leaveOut = LEAVE_OUT,
		hubUrl,
		retention = false,
	} = {},
) {
	const homes = await startHomesServer(t, { manageCleanup: false, retention });
	const tokens = Object.fromEntries(devices.map((device) => [device, homes.register(device)]));
	const instances = [];
	t.after(async () => {
		try {
			await Promise.all(instances.map((item) => item.stop()));
		} finally {
			await homes.cleanup();
		}
	});
	const plugins = [pluginPath];
	async function boot(device) {
		let server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER], leaveOut, idleMs: 30000 }, ctx);
		const dir = directory(service, server.dataDir, server.home);
		const url = hubUrl ? await hubUrl(device, homes) : homes.url;
		configureHub(dir, { url, device, token: tokens[device] });
		const harnesses = [];
		let stopped = false;
		let hostClient;
		let thing;
		let workspace;
		const item = {
			device,
			dir,
			get server() {
				return server;
			},
			async restart() {
				for (const h of harnesses.splice(0)) {
					await h.close(ctx);
					assert.deepEqual(h.errors, []);
				}
				assert.deepEqual(server.errors, []);
				server = await server.restart(ctx);
				workspace = (await thingsStore(server.host, ctx)).pi;
				thing = await server.host.root(
					async (root) => until((await root.get(OneThing, { kind: kind.name })).thing, (id) => id !== "", root),
					ctx,
				);
				hostClient = await server.client(await owner(server, ctx), ctx);
			},
			async harness() {
				const h = await testHarness(server, { plugins }, ctx);
				harnesses.push(h);
				return h;
			},
			call(tick, method, args = {}, client = hostClient) {
				return client.root(async (root) => {
					const held = await root.get(kind.contract, { workspace, thing });
					const api = withTicks(held, tick);
					assert.ok(api, `缺少权限 ${tick}`);
					return api[method](args, root);
				}, ctx);
			},
			async stop() {
				if (stopped) return;
				stopped = true;
				for (const h of harnesses.splice(0)) {
					await h.close(ctx);
					assert.deepEqual(h.errors, []);
				}
				await server.close(ctx);
				assert.deepEqual(server.errors, []);
			},
		};
		instances.push(item);
		return item;
	}
	const [a, b] = await Promise.all(devices.map((device) => boot(device)));
	await Promise.all([a.restart(), b.restart()]);
	await eventually(
		async () => ({ a: await a.call("manage", "status"), b: await b.call("manage", "status") }),
		({ a: sa, b: sb }) =>
			sa.transport === "homes" &&
			sb.transport === "homes" &&
			sa.status === "ready" &&
			sb.status === "ready" &&
			Array.isArray(sa.devices) &&
			Array.isArray(sb.devices) &&
			sa.devices.some((item) => item.device === b.device) &&
			sb.devices.some((item) => item.device === a.device),
	);
	return { a, b, homes, tokens };
}

/** 在根工作区下创建真实项目工作区。 */
export async function makeProject(node, name) {
	const { server } = node;
	const by = await owner(server, ctx);
	const { pi } = await thingsStore(server.host, ctx);
	const folder = join(server.home, name);
	await mkdir(folder, { recursive: true });
	const { workspace } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				Project,
				{ name, workspace: pi, input: { folder }, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	return workspace;
}

/** 在指定工作区下创建由服务端路由的真实会话工作进程，使用脚本模型。 */
export async function workspaceSession(node, workspace, script, options = {}) {
	const { server } = node;
	const by = await owner(server, ctx);
	const provider = await testModelProvider(server, { workspace, by, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const input = options.shared === undefined ? { model } : { model, shared: options.shared };
	const { workspace: session } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				SessionWorkspace,
				{ name: options.name ?? "项目会话", workspace, input, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	const client = await server.client(by, ctx);
	const get = (root) => root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
	const entries = () =>
		client.root(async (root) => (await withTicks(await get(root), "read").entries({ limit: 50 }, root)).items, ctx);
	return {
		session,
		entries,
		ask: async (text) => {
			const answers = async () => (await entries()).filter((e) => e.kind === "pi.assistant").length;
			const before = await answers();
			await client.root(
				async (root) => withTicks(await get(root), "send").submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, root),
				ctx,
			);
			await eventually(answers, (n) => n > before);
		},
	};
}

/** 配置实例的默认会话脚本模型，供自动建出的会话继承。 */
export async function setDefaultModel(node, script) {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const provider = await testModelProvider(node.server, { workspace: store.pi, by, script }, ctx);
	const place = await eventually(async () =>
		(await store.placesIn(store.pi, ctx)).find((p) => p.kind === SessionDefaultsKind.name),
	);
	const client = await node.server.client(by, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	await client.root(
		async (root) =>
			withTicks(await root.get(SessionDefaultsKind.contract, { workspace: store.pi, thing: place.thing }), "edit").setFields(
				{ model },
				root,
			),
		ctx,
	);
	return model;
}

/** 读取指定会话对话的条目列表，默认读取根对话。 */
export async function entriesOf(node, session, conversation = ROOT_CONVERSATION, limit = 50) {
	const by = await owner(node.server, ctx);
	const client = await node.server.client(by, ctx);
	return client.root(async (root) => {
		const conv = await root.get(AgentConversation, { session, conversation });
		return (await withTicks(conv, "read").entries({ limit }, root)).items;
	}, ctx);
}

function toolResultText(entry) {
	const msg = entry?.model?.[0];
	const parts = Array.isArray(msg?.content) ? msg.content : [];
	return {
		isError: !!msg?.isError,
		text: parts
			.filter((part) => part?.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n"),
	};
}

/** 通过脚本模型在指定会话的真实工作进程中执行一次 codemode 调用。 */
export async function runCodeModeInSession(node, session, code, prompt = "执行工具调用") {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const agentPlace = (await store.placesIn(session, ctx)).find((p) => p.kind === AgentKind.name);
	assert.ok(agentPlace, `会话 ${session} 缺少 Agent 对象`);
	const beforeEntries = await entriesOf(node, session);
	const beforeAssistants = beforeEntries.filter((e) => e.kind === "pi.assistant").length;
	const beforeResults = beforeEntries.filter((e) => e.kind === "pi.tool-result").length;
	const script = [...Array(beforeAssistants).fill("继续"), callAnswer("codemode", { code }), "结束"];
	const provider = await testModelProvider(node.server, { workspace: store.pi, by, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const client = await node.server.client(by, ctx);
	await client.root(
		async (root) =>
			withTicks(await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing }), "configure").setModel(
				{ conversation: ROOT_CONVERSATION, model },
				root,
			),
		ctx,
	);
	await client.root(async (root) => {
		const agent = await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing });
		await until(
			agent.conversations,
			({ rows }) => rows.find((item) => item.conversation === ROOT_CONVERSATION)?.model?.provider === provider,
			root,
		);
	}, ctx);
	await client.root(async (root) => {
		const conv = await root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
		await withTicks(conv, "send").submit({ parts: [prompt], whenBusy: "steer", requestId: uuidv7() }, root);
	}, ctx);
	const afterEntries = await eventually(
		() => entriesOf(node, session),
		(items) =>
			items.filter((e) => e.kind === "pi.assistant").length >= beforeAssistants + 2 &&
			items.filter((e) => e.kind === "pi.tool-result").length > beforeResults,
	);
	const latest = afterEntries.filter((e) => e.kind === "pi.tool-result").at(-1);
	return toolResultText(latest);
}
