// 任务容器的测试环境：真实服务端、真实会话进程和全部内置插件，模型按脚本回答并记录实际收到的请求。
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until, uuidv7, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl, SessionDefaultsKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, TEST_MODEL_PROVIDER, testModelProvider, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { checkCapsule, createCapsule } from "../packages/courier/capsule.ts";
import { Probe } from "./fixtures/capsule-probe/contract.ts";
import { ctx, eventually } from "./roam.mjs";

export { ctx, eventually };
export const PROBE = resolve("test/fixtures/capsule-probe");
/** 写入根工作区和本机文件的标记。出现在模型请求中即表示本机内容泄露。 */
export const MARKS = { instructions: "MARK-INSTRUCTIONS", skill: "MARK-SKILL", agents: "MARK-AGENTS" };

/** 复制官方测试模型，并让它把每个请求追加到文件。官方实现变化导致替换失败时直接报错。 */
async function recordingProvider(dir, file) {
	const to = join(dir, "provider");
	await cp(TEST_MODEL_PROVIDER, to, { recursive: true });
	const path = join(to, "worker.ts");
	let source = await readFile(path, "utf8");
	const edit = (from, next) => {
		assert.equal(source.split(from).length, 2, `测试模型的源码已变化：${from}`);
		source = source.replace(from, () => next);
	};
	edit("import { defineFacet,", 'import { appendFileSync } from "node:fs";\nimport { defineFacet,');
	edit(
		"streamSimple: (model, context, options) => {",
		`streamSimple: (model, context, options) => {\n\t\t\tappendFileSync(${JSON.stringify(file)}, JSON.stringify(context.messages) + "\\n");`,
	);
	await writeFile(path, source);
	return to;
}

/** 重放一次请求的系统消息，得到模型当时可见的工具和提示词。 */
export function visible(messages) {
	const tools = new Set();
	const sections = new Map();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
		for (const { name } of message.toolsAdded ?? []) tools.add(name);
		for (const [key, text] of Object.entries(message.sections ?? {})) {
			if (text === null) sections.delete(key);
			else sections.set(key, text);
		}
	}
	return { tools: [...tools].sort(), sections: [...sections.keys()], prompt: [...sections.values()].join("\n") };
}

/** 一次请求中的工具结果。 */
export const toolResults = (messages) =>
	messages
		.filter(({ role }) => role === "toolResult")
		.map(({ toolName, isError, content }) => ({ tool: toolName, isError, text: content.map(({ text }) => text ?? "").join("") }));

/**
 * 启动隔离实例。`plugins` 可加入其他待测插件的目录，`script` 是模型的回答脚本，`defaults: false` 表示不设默认模型。
 */
export async function capsuleWorld(t, { plugins = [], script = ["完成"], defaults = true } = {}) {
	const dir = await mkdtemp(join(tmpdir(), "capsule-"));
	const log = join(dir, "requests.jsonl");
	await writeFile(log, "");
	let server = await testServer(
		{
			plugins: [PROBE, ...plugins],
			shipped: [await recordingProvider(dir, log)],
			leaveOut: process.platform === "win32" ? ["ssh"] : [],
			idleMs: 30000,
		},
		ctx,
	);
	t.after(async () => {
		await server.close(ctx);
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		assert.deepEqual(server.errors, []);
	});
	const person = await owner(server, ctx);
	const by = { kind: "person", person: person.person };
	const { pi } = await thingsStore(server.host, ctx);
	const provider = await testModelProvider(server, { workspace: pi, by: person, script }, ctx);
	const model = { provider, model: ids.model("faux-1"), thinking: "off" };
	const world = {
		pi,
		by,
		model,
		get server() {
			return server;
		},
		root: (run) => server.host.root(run, ctx),
		store: () => thingsStore(server.host, ctx),
		create: (title = "检查构建") => world.root((root) => createCapsule(root, title)),
		check: (session) => world.root((root) => checkCapsule(root, session)),
		/** 以服务端身份持有工作区的某项权限。 */
		place: (workspace, tick, run) =>
			world.root(async (root) => run(withTicks(await root.get(Workspace, { workspace }), tick), root)),
		/** 以所有者身份操作某个对象。 */
		async thing(Kind, workspace, thing, tick, run) {
			const client = await server.client(person, ctx);
			return client.root(async (root) => run(withTicks(await root.get(Kind.contract, { workspace, thing }), tick), root), ctx);
		},
		make: (Kind, workspace, name, input) =>
			world.root(async (root) => (await makeThing(await root.get(Things, {}), Kind, { workspace, name, input, by }, root)).thing),
		session: (input = {}, workspace = pi) =>
			world.root(
				async (root) =>
					(
						await makeWorkspace(
							await root.get(Things, {}),
							SessionWorkspace,
							{ workspace, name: "普通会话", input: { model, ...input }, by },
							root,
						)
					).workspace,
			),
		async living(workspace, Kind) {
			return (await (await world.store()).placesIn(workspace, ctx)).find(({ kind }) => kind === Kind.name)?.thing;
		},
		/** 根工作区下未归档的会话数。 */
		sessions: () =>
			world.root(async (root) => {
				const { children } = await root.get(Workspace, { workspace: pi });
				return (await until(children, () => true, root)).rows.filter(({ kind }) => kind === SessionWorkspace.name).length;
			}),
		/** 登记执行单元，返回对话编号。 */
		unit: (session, name = "worker", tools = []) =>
			world.root(async (root) => (await root.get(Probe, { session })).addAgent({ name, tools }, root)),
		setTools: (session, conversation, tools) =>
			world.root(async (root) => (await root.get(Probe, { session })).setTools({ conversation, tools }, root)),
		/** 以插件身份向指定对话发送输入，等待第 `count` 个最终回答，返回这段时间内的请求。 */
		async run(session, conversation, text, count = 1) {
			const before = (await world.requests()).length;
			await world.root(async (root) =>
				(await root.get(SessionControl, { session })).send(
					{ conversation, text, author: { kind: "plugin", plugin: "acme.capsule-probe", name: "测试" }, requestId: uuidv7() },
					root,
				),
			);
			await eventually(
				() =>
					world.root(async (root) => (await root.get(SessionControl, { session })).answer({ conversation, entries: 100 }, root)),
				({ state, answers }) => state === "idle" && answers.length >= count,
			);
			return (await world.requests()).slice(before);
		},
		requests: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map(JSON.parse),
		async restart() {
			server = await server.restart(ctx);
		},
		async setDefault(next) {
			const thing = await eventually(() => world.living(pi, SessionDefaultsKind));
			await world.thing(SessionDefaultsKind, pi, thing, "edit", (held, root) => held.setFields({ model: next }, root));
		},
		async setModel(session, conversation, next) {
			const thing = await world.living(session, AgentKind);
			await world.thing(AgentKind, session, thing, "configure", (held, root) =>
				held.setModel({ ...(conversation ? { conversation } : {}), model: next }, root),
			);
		},
	};
	await world.make(InstructionsKind, pi, "全局说明", { text: MARKS.instructions });
	const skill = join(server.home, ".agents", "skills", "marker");
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), `---\nname: marker\ndescription: ${MARKS.skill}\n---\n正文`);
	// 新会话的临时目录在实例主目录下，上级目录的 AGENTS.md 会进入普通会话的提示词。
	await writeFile(join(server.home, "AGENTS.md"), MARKS.agents);
	if (defaults) await world.setDefault(model);
	return world;
}
