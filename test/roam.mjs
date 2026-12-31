import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testHarness,
	testModelProvider,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { directory, init, pair } from "../packages/core/config.ts";

export { ctx };
export async function eventually(read, done = (value) => !!value) {
	for (let i = 0; i < 420; i++) {
		const found = await read();
		if (done(found)) return found;
		await wait(50);
	}
	assert.fail("等待状态变化超时");
}
export async function two(t, service, kind, pluginPath = resolve(process.env.HOMES_PACKED_DIR ?? "dist", service)) {
	const root = await mkdtemp(join(tmpdir(), "homes-"));
	const folder = join(root, "transfer");
	await mkdir(folder);
	const instances = [];
	t.after(async () => {
		for (const item of instances) await item.stop();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const plugins = [pluginPath];
	async function start(device, secret) {
		let server = await testServer(
			{ plugins: [...plugins, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30000 },
			ctx,
		);
		const dir = directory(service, server.dataDir, server.home);
		const harnesses = [];
		let stopped = false;
		let hostClient, thing, workspace;
		const item = {
			dir,
			get server() {
				return server;
			},
			async restart() {
				for (const h of harnesses.splice(0)) await h.close(ctx);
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
		item.config = init(service, dir, device, { folder }, secret);
		return item;
	}
	const a = await start("desk");
	const b = await start("laptop", a.config.secret);
	pair(service, a.dir, "laptop", b.config.trusted.laptop);
	pair(service, b.dir, "desk", a.config.trusted.desk);
	await a.restart();
	await b.restart();
	return { a, b, folder };
}

/** 启动由服务端路由的真实工作进程，模型仅按脚本回答。 */
export async function sessionWorker(node, script, input = {}) {
	const { server } = node;
	const by = await owner(server, ctx);
	const { pi } = await thingsStore(server.host, ctx);
	const provider = await testModelProvider(server, { workspace: pi, by, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const { workspace: session } = await server.host.root(
		async (root) =>
			makeWorkspace(
				await root.get(Things, {}),
				SessionWorkspace,
				{ name: "演示", workspace: pi, input: { model, ...input }, by: { kind: "person", person: by.person } },
				root,
			),
		ctx,
	);
	const client = await server.client(by, ctx);
	const get = (root) => root.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
	const entries = () =>
		client.root(async (root) => (await withTicks(await get(root), "read").entries({ limit: 20 }, root)).items, ctx);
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
