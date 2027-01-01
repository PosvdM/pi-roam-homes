import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ThingsList, until } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { CodemodeKind } from "@earendil-works/pi-roam/v1/harness";
import { InstructionsKind } from "@earendil-works/pi-roam/v1/prompt";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { callsAnswer, person } from "@earendil-works/pi-roam/v1/testing";
import { capsulePlace, createCapsule } from "../packages/courier/capsule.ts";
import { capsuleWorld, ctx, MARKS, toolResults, visible } from "./courier-capsule-fixture.mjs";

const ATTEMPTS = {
	codemode: { code: "return Object.keys(tools)" },
	bash: { command: "echo hi" },
	read: { path: "AGENTS.md" },
	write: { path: "x", content: "x" },
	edit: { path: "x", edits: [{ oldText: "a", newText: "b" }] },
	handoff: {},
	probe_direct: {},
	pi__subagents__tools__send: { to: "main", message: "x" },
	pi__subagents__tools__answer: { name: "worker" },
	pi__subagents__tools__list: {},
	pi__subagents__tools__spawn: { name: "x", task: "x" },
	pi__agent_to_agent__messages__send: {},
	pi__terminals__tools__open: {},
	pi__things__workspace__things: {},
};
const attempt = callsAnswer(Object.entries(ATTEMPTS).map(([tool, args]) => ({ tool, args })));

test("任务容器中的执行单元没有工具，也收不到本机说明、技能和 AGENTS.md", async (t) => {
	const world = await capsuleWorld(t, { script: [attempt, "完成", "第二轮"] });

	// 对照：标记确实会进入普通会话，空名单本身不能挡住它们。
	const plain = await world.session({ shared: false });
	const [control] = await world.run(plain, await world.unit(plain), "对照");
	assert.deepEqual(visible(control).tools, []);
	for (const mark of Object.values(MARKS)) assert.ok(visible(control).prompt.includes(mark), `对照中缺少 ${mark}`);

	const session = await world.create();
	assert.equal(await world.check(session), true, "登记执行单元前");
	assert.equal((await world.server.workers(ctx))[session], undefined, "建立和检查不启动会话进程");
	const unit = await world.unit(session);
	assert.equal(await world.check(session), true, "登记执行单元后");
	const requests = await world.run(session, unit, "任务正文");
	assert.equal(requests.length, 2);
	for (const request of requests) {
		const seen = visible(request);
		assert.deepEqual(seen.tools, []);
		assert.ok(!JSON.stringify(request).includes("MARK-"), "请求中出现本机内容");
		assert.deepEqual(seen.sections.sort(), ["identity", "machine", "mentions", "senders", "where"]);
		assert.match(seen.prompt, /No machine is available here/);
	}
	const results = toolResults(requests[1]);
	assert.deepEqual(
		results.map(({ tool }) => tool),
		Object.keys(ATTEMPTS),
	);
	for (const { tool, isError, text } of results) assert.ok(isError && text.includes("not available"), `${tool}：${text}`);
	assert.equal(await world.check(session), true, "执行后");

	await world.restart();
	assert.equal(await world.check(session), true, "重启后");
	const [again] = await world.run(session, unit, "追问", 2);
	assert.deepEqual(visible(again).tools, []);
	assert.ok(!JSON.stringify(again).includes("MARK-"));
});

test("普通会话不会被当作任务容器，同名任务各用一个容器", async (t) => {
	const world = await capsuleWorld(t);
	const first = await world.create("同名");
	const second = await world.create("同名");
	assert.notEqual(first, second);
	assert.deepEqual([await world.check(first), await world.check(second)], [true, true]);

	assert.equal(await world.check(await world.session()), false);
	// 用户手动做出同样的隔离，仍没有容器标识。
	const alike = await world.session({ shared: false });
	await world.place(alike, "hide", async (place, root) => {
		await place.setShowsThings({ shown: false }, root);
		await place.hideThing({ thing: world.model.provider, shown: true }, root);
	});
	await world.make(CodemodeKind, alike, "信使任务容器", { enabled: false });
	assert.equal(await world.check(alike), false);
	assert.equal(await world.check(world.pi), false);
	assert.equal(await world.check("不是会话"), false);
	assert.equal(await world.check("01a2d0b3-dd53-776c-a5e4-1b5e321526a1"), false);
});

test("容器的任何隔离条件改变后都不再通过检查", async (t) => {
	const world = await capsuleWorld(t);
	const session = await world.create();
	const unit = await world.unit(session);
	assert.equal(await world.check(session), true);
	const store = await world.store();
	/** 改变一项条件后应不通过，恢复后应重新通过。 */
	const broken = async (label, change, restore) => {
		const undo = await change();
		assert.equal(await world.check(session), false, label);
		if (!restore) return;
		await restore(undo);
		assert.equal(await world.check(session), true, `${label}（已恢复）`);
	};
	const shows = (shown) => world.place(session, "hide", (place, root) => place.setShowsThings({ shown }, root));
	const isPrivate = (value) => world.place(session, "share", (place, root) => place.setPrivate({ private: value }, root));
	const remove = (thing) => world.place(session, "move", (place, root) => place.removeThing({ thing }, root));
	const instructions = await world.living(world.pi, InstructionsKind);
	const show = (thing, shown) => world.place(session, "hide", (place, root) => place.hideThing({ thing, shown }, root));
	const marker = await world.living(session, CodemodeKind);
	const codemode = (on) => world.thing(CodemodeKind, session, marker, "edit", (held, root) => held.switchCodemode({ on }, root));

	await broken(
		"恢复显示上级内容",
		() => shows(true),
		() => shows(false),
	);
	await broken(
		"单独显示上级说明",
		() => show(instructions, true),
		() => show(instructions, false),
	);
	await broken(
		"隐藏模型",
		() => show(world.model.provider, false),
		() => show(world.model.provider, true),
	);
	await broken("在容器中新建说明", () => world.make(InstructionsKind, session, "说明", { text: "x" }), remove);
	await broken(
		"打开代码模式",
		() => codemode(true),
		() => codemode(false),
	);
	await broken(
		"取消 Private",
		() => isPrivate(false),
		() => isPrivate(true),
	);
	await broken(
		"有效邀请",
		async () => (await store.createInvite({ workspace: session, role: "viewer", by: world.by }, ctx)).invite,
		(invite) => world.place(session, "share", (place, root) => place.revokeInvite({ invite, removePeople: false }, root)),
	);
	const other = { kind: "agent", session: await world.session() };
	await broken(
		"其他会话的代理可以查看",
		() => world.place(session, "share", (place, root) => place.setRole({ party: other, role: "viewer" }, root)),
		() => world.place(session, "share", (place, root) => place.unsetRole({ party: other }, root)),
	);
	const agentThing = await world.living(session, AgentKind);
	await broken(
		"其他会话的代理可以查看 Agent 对象",
		() => world.place(session, "share", (place, root) => place.setRole({ party: other, role: "viewer", thing: agentThing }, root)),
		() => world.place(session, "share", (place, root) => place.unsetRole({ party: other, thing: agentThing }, root)),
	);
	// 所有者在根工作区给出的 Admin 权限不算单独共享。
	await world.place(world.pi, "share", (place, root) => place.setRole({ party: other, role: "admin" }, root));
	assert.equal(await world.check(session), true, "根工作区的 Admin 代理");
	await world.place(world.pi, "share", (place, root) => place.unsetRole({ party: other }, root));
	await broken(
		"给出工具",
		() => world.setTools(session, unit, ["probe_direct"]),
		() => world.setTools(session, unit, []),
	);
	await broken(
		"取消工具名单",
		() => world.setTools(session, unit, null),
		() => world.setTools(session, unit, []),
	);
	const thinking = { ...world.model, model: "faux-thinking" };
	await broken(
		"更换执行单元的模型",
		() => world.setModel(session, unit, thinking),
		() => world.setModel(session, unit, world.model),
	);
	await broken(
		"更换会话的模型",
		() => world.setModel(session, undefined, thinking),
		() => world.setModel(session, undefined, world.model),
	);
	const archive = (archived) =>
		world.thing(AgentKind, session, agentThing, "archive", (held, root) =>
			held.archiveAgent({ conversation: unit, archived }, root),
		);
	await broken(
		"归档执行单元",
		() => archive(true),
		() => archive(false),
	);
	const archived = (value) =>
		world.place(world.pi, "move", (place, root) => place.archiveWorkspace({ workspace: session, archived: value }, root));
	await broken(
		"归档容器",
		() => archived(true),
		() => archived(false),
	);

	const folder = join(world.server.home, "project");
	await mkdir(folder, { recursive: true });
	const project = await world.root(
		async (root) =>
			(
				await makeWorkspace(
					await root.get(Things, {}),
					Project,
					{ workspace: world.pi, name: "项目", input: { folder }, by: world.by },
					root,
				)
			).workspace,
	);
	const move = (from, to) => world.place(from, "move", (place, root) => place.moveWorkspace({ workspace: session, to }, root));
	await broken(
		"移入项目",
		() => move(world.pi, project),
		() => move(project, world.pi),
	);
	await broken("登记第二个执行单元", () => world.unit(session, "another"));

	const last = await world.create();
	const check = () => world.check(last);
	assert.equal(await check(), true);
	await world.place(last, "move", async (place, root) =>
		place.removeThing({ thing: await world.living(last, CodemodeKind) }, root),
	);
	assert.equal(await check(), false, "删除标识");

	const shared = await world.create();
	assert.equal(await world.check(shared), true);
	await person(world.server, { name: "Guest", in: [world.pi], role: "viewer" }, ctx);
	assert.equal(await world.check(shared), false, "实例有其他成员");
	const before = await world.sessions();
	await assert.rejects(world.create(), { code: "forbidden" });
	assert.equal(await world.sessions(), before);
});

test("容器看不到上级的原生子代理设置，该设置关闭不影响隔离结论", async (t) => {
	const world = await capsuleWorld(t);
	const session = await world.create();
	assert.equal(await world.root((root) => capsulePlace(root)), world.pi);
	const seen = (workspace) =>
		world.root(async (root) => {
			const { list } = await root.get(ThingsList, { workspace, kind: SubagentToolsKind.name, from: "" });
			return (await until(list, () => true, root)).rows.filter(({ hidden }) => !hidden).length;
		});
	assert.deepEqual([await seen(world.pi), await seen(session)], [1, 0]);
	const tools = await world.living(world.pi, SubagentToolsKind);
	await world.thing(SubagentToolsKind, world.pi, tools, "edit", (held, root) => held.set({ enabled: false }, root));
	assert.equal(await world.check(session), true);
});

test("没有默认模型时不建会话，建立中途失败时只归档本次新建的会话", async (t) => {
	const world = await capsuleWorld(t, { defaults: false });
	const before = await world.sessions();
	await assert.rejects(world.create(), { code: "forbidden" });
	assert.equal(await world.sessions(), before);

	await world.setDefault(world.model);
	const kept = await world.create("同名");
	await assert.rejects(
		world.root((root) => {
			const faulty = new Proxy(root, {
				get: (target, key) => {
					const value = Reflect.get(target, key, target);
					if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
					return (kind, params, ...rest) => {
						if (kind.name === "pi.things.workspace" && params.workspace !== world.pi) throw new Error("模拟：隔离失败");
						return target.get(kind, params, ...rest);
					};
				},
			});
			return createCapsule(faulty, "同名");
		}),
		/模拟：隔离失败/,
	);
	assert.equal(await world.sessions(), before + 1);
	assert.equal(await world.check(kept), true);
});

test("会话名去掉控制字符，含凭据特征的标题不写入", async (t) => {
	const world = await capsuleWorld(t);
	const nameOf = async (title) => {
		const session = await world.create(title);
		return world.place(session, "present", async (place) => place.info?.value.name);
	};
	assert.equal(await nameOf("  检查\n\u202e构建\t结果 "), "信使任务 · 检查 构建 结果");
	assert.equal(await nameOf(""), "信使任务 · 远程任务");
	assert.equal(await nameOf("token=abcdef123456"), "信使任务 · 远程任务");
	assert.equal([...(await nameOf("长".repeat(200)))].length, 67);
});
