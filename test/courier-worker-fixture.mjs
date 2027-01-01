// 任务执行的测试环境：真实服务端、真实会话进程和脚本模型。服务端的任务记录由 fixtures/courier-worker 代替。
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NO_KIND, ThingsList, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionDefaultsKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, TEST_MODEL_PROVIDER, testModelProvider, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { createCapsule } from "../packages/courier/capsule.ts";
import { ctx, eventually } from "./roam.mjs";

export { ctx, eventually };
/** 写入根工作区和本机文件的标记。出现在模型请求中即表示本机内容进入了任务。 */
const MARK = "LOCAL-MARK";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
// 测试进程直接导入组成的插件，须放在仓库内才能找到依赖。系统临时目录通常在仓库之外。
const TEMP = join(ROOT, ".tmp");

/** 用构建结果或解压的安装包中的正式执行代码，和测试用的服务端、会话入口组成插件。textMax 缩小字数上限，因为测试模型的脚本每条最多 10000 字。 */
async function assemble(dir, textMax) {
	const built = resolve(process.env.HOMES_PACKED_DIR ?? join(ROOT, "dist"), "courier");
	await mkdir(dir);
	for (const file of await readdir(built))
		if (/^(?:work-.*\.ts|plugin\.ts|plugin\.json)$/.test(file)) await cp(join(built, file), join(dir, file));
	if (textMax) {
		const path = join(dir, "work-contract.ts");
		const source = await readFile(path, "utf8");
		assert.ok(source.includes("WORK_TEXT_MAX = 24_000;"));
		await writeFile(path, source.replace("WORK_TEXT_MAX = 24_000;", `WORK_TEXT_MAX = ${textMax};`));
	}
	await cp(join(built, "core"), join(dir, "core"), { recursive: true });
	await cp(join(ROOT, "test", "fixtures", "courier-worker"), dir, { recursive: true });
	return dir;
}

export async function workWorld(t, { limit = 60_000, textMax, expectErrors = false } = {}) {
	await mkdir(TEMP, { recursive: true });
	const dir = await mkdtemp(join(TEMP, "courier-worker-"));
	let server;
	// 在启动服务端之前登记，启动失败时也会清理。
	t.after(async () => {
		try {
			await server?.close(ctx);
		} finally {
			await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		}
		if (!expectErrors) assert.deepEqual(server?.errors ?? [], []);
	});
	const log = join(dir, "requests.jsonl");
	await writeFile(log, "");
	delete globalThis.courierWorkTest;
	process.env.COURIER_WORK_TEST_DIR = dir;
	process.env.COURIER_WORK_TEST_LIMIT = String(limit);
	const plugin = await assemble(join(dir, "plugin"), textMax);
	server = await testServer(
		{ plugins: [plugin, TEST_MODEL_PROVIDER], leaveOut: process.platform === "win32" ? ["ssh"] : [], idleMs: 30000 },
		ctx,
	);
	const person = await owner(server, ctx);
	const by = { kind: "person", person: person.person };
	const { pi } = await thingsStore(server.host, ctx);
	const skill = join(server.home, ".agents", "skills", "local");
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), `---\nname: local\ndescription: ${MARK}\n---\n正文`);
	const load = (file) => import(pathToFileURL(join(plugin, file)).href);
	const { Sink } = await load("store.ts");
	const { Work } = await load("work-contract.ts");
	await makeIn(InstructionsKind, pi, "说明", { text: MARK });

	async function makeIn(Kind, workspace, name, input) {
		const made = await root(async (r) => makeThing(await r.get(Things, {}), Kind, { workspace, name, input, by }, r));
		return made.thing;
	}
	function root(run) {
		return server.host.root(run, ctx);
	}
	const sink = (method, args = {}) => root(async (r) => (await r.get(Sink, {}))[method](args, r));
	const place = (workspace, tick, run) => root(async (r) => run(withTicks(await r.get(Workspace, { workspace }), tick), r));
	/** 以所有者身份操作，与在页面上操作相同。 */
	const asOwner = async (run) => (await server.client(person, ctx)).root(run, ctx);
	const world = {
		pi,
		MARK,
		root,
		sink,
		place,
		asOwner,
		make: makeIn,
		get server() {
			return server;
		},
		async restart() {
			server = await server.restart(ctx);
		},
		/** 放行 [hold:name]。 */
		release: (name) => writeFile(join(dir, name), ""),
		requests: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map(JSON.parse),
		/** 用正式的容器代码建立会话，默认模型按 script 回答。 */
		async capsule(task, script) {
			const provider = await testModelProvider(server, { workspace: pi, by: person, script, name: `模型 ${task}` }, ctx);
			const model = { provider, model: ids.model("faux-1"), thinking: "off" };
			// 默认对象由服务端启动后建立，首次查询时可能还没有。
			const [{ thing }] = await eventually(
				() => world.things(pi, SessionDefaultsKind),
				(rows) => rows.length > 0,
			);
			await asOwner(async (r) =>
				withTicks(await r.get(SessionDefaultsKind.contract, { workspace: pi, thing }), "edit").setFields({ model }, r),
			);
			const session = await root((r) => createCapsule(r, task));
			await sink("bind", { task, session, allowed: true });
			return session;
		},
		/** 建立会话并登记为任务的容器。quiet 为 false 时是显示上级内容的普通会话，model 为 null 时不设模型。 */
		async container(task, script, { allowed = true, quiet = true, model: own } = {}) {
			const provider = await testModelProvider(server, { workspace: pi, by: person, script, name: `模型 ${task}` }, ctx);
			const model = own === undefined ? { provider, model: ids.model("faux-1"), thinking: "off" } : own;
			const { workspace: session } = await root(async (r) =>
				makeWorkspace(
					await r.get(Things, {}),
					SessionWorkspace,
					{ workspace: pi, name: `任务 ${task}`, input: { model, shared: false, location: null }, by },
					r,
				),
			);
			if (quiet)
				await place(session, "hide", async (here, r) => {
					await here.setShowsThings({ shown: false }, r);
					await here.hideThing({ thing: provider, shown: true }, r);
					const { list } = await r.get(ThingsList, { workspace: session, kind: NO_KIND, from: "above" });
					for (const { thing, hidden } of (await until(list, () => true, r)).rows)
						if (!hidden && thing !== provider) await here.hideThing({ thing, shown: false }, r);
				});
			await sink("bind", { task, session, allowed });
			return session;
		},
		work: (session, method, args) => root(async (r) => (await r.get(Work, { session }))[method](args, r)),
		submit: (session, task, round = "r1", text = "请给出结论") =>
			world.work(session, "submit", { task, round, title: "同名任务", text }),
		/** 等到第 count 个报告，按轮次返回。 */
		async results(task, count = 1) {
			const rows = await eventually(
				() => sink("results", { task }),
				(found) => found.length >= count,
			);
			return Object.fromEntries(rows.map(({ round, kind, text }) => [round, { kind, text }]));
		},
		inspect: async (session, task) => (await world.work(session, "inspect", { task })).state,
		/** 直接放在某个工作区中的某类对象。 */
		things: async (workspace, Kind) =>
			(await (await thingsStore(server.host, ctx)).placesIn(workspace, ctx)).filter(({ kind }) => kind === Kind.name),
		/** 以所有者身份持有会话的代理对象。 */
		async agent(session, run) {
			const [row] = await world.things(session, AgentKind);
			return asOwner(async (r) => run(await r.get(AgentKind.contract, { workspace: session, thing: row.thing }), r));
		},
		/** 执行单元的登记信息，没有时为 undefined。 */
		unit: (session) =>
			world.agent(session, async (agent, r) => (await until(agent.settings, () => true, r)).rows.find(({ name }) => name)),
		talk: (session, conversation, tick, run) =>
			asOwner(async (r) => run(withTicks(await r.get(AgentConversation, { session, conversation }), tick), r)),
		entries: (session, conversation) =>
			world.talk(
				session,
				conversation,
				"read",
				async (talk, r) => (await talk.entries({ limit: 50, order: "ascending" }, r)).items,
			),
	};
	return world;
}
