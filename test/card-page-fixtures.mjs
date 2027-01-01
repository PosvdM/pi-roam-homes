import { cp, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Inbox } from "../packages/courier/contract.ts";

export const mail = { kind: "mail", id: "demo/letter-1" };
export const task = { kind: "task", id: "demo/task-1" };
export const original = `派发原文\n<img src="x" onerror="window.courierInjected = true">\n[链接](javascript:void(0))\n${"a".repeat(3500)}正文末尾`;
export const reminder = "模型专用的查信提醒";

// 同一次运行覆盖直接、嵌套和无引用三种调用。可关联的工具只返回编号，卡片正文只能来自 Cards.get。
const worker = `
import { agentTool, defineFacet, obj, str } from "@earendil-works/pi-roam/v1";
import { answered, defineTool, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { cardSubject } from "./cards-contract.ts";
import { Inbox } from "./contract.ts";

export default defineFacet((_host, self) => {
	thingHarness(self, Inbox, () => ({
		description: "测试信箱",
		tools: [
			defineTool({
				name: agentTool(Inbox.name, "spawn"), direct: true, scope: "main",
				description: "派发任务", parameters: obj({}), structuredOutputSchema: obj({ id: str() }),
				execute: async () => ({ ...answered({ id: ${JSON.stringify(task.id)} }), details: ${JSON.stringify(task)} }),
			}),
			defineTool({
				name: agentTool(Inbox.name, "send"), scope: "main",
				description: "寄信", parameters: obj({}), structuredOutputSchema: obj({ id: str() }), subject: cardSubject,
				execute: async () => ({ ...answered({ id: ${JSON.stringify(mail.id)} }), details: ${JSON.stringify(mail)} }),
			}),
			defineTool({
				name: agentTool(Inbox.name, "respond"), scope: "main",
				description: "没有卡片引用的旧版回信", parameters: obj({ id: str(), text: str() }),
				structuredOutputSchema: obj({ id: str(), text: str() }),
				execute: async ({ id }) => answered({ id, text: "旧工具输出" }),
			}),
		],
	}));
});`;

function server(file) {
	const tasks = Inbox.contract.version === 3;
	return `
import { readFile } from "node:fs/promises";
import { allow, constant, defineFacet, deny } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Cards, type CardView, type TaskView } from "./cards-contract.ts";
import { Inbox, type Letter } from "./contract.ts";

const at = 1734000000000;
const from = "demo", to = "remote";
const unused = async () => { throw new Error("不应调用该方法"); };
// 模拟信箱的即时响应刻意区别于 Cards 的最新记录，以便发现卡片误用了调用参数或输出。
const letter = async (): Promise<Letter> => ({ id: ${JSON.stringify(mail.id)}, from, to, at, kind: "help", state: "sent", steps: [], text: "工具返回的旧信" });
const dispatched = async (): Promise<TaskView> => ({ id: ${JSON.stringify(task.id)}, from, to, title: "初始任务", state: "queued", events: [] });
export default defineFacet((host) => {
	thingServer(host, Inbox, {
		${tasks ? "accepts: { 2: {} }," : ""}
		implement: () => ({
			list: unused, send: letter, respond: letter, status: unused, sync: unused, route: unused, link: unused,
			${tasks ? "spawn: dispatched, followup: dispatched, stop: dispatched, tasks: unused, taskAccess: unused, taskPolicy: unused," : ""}
		}),
	});
	host.serve(Cards, ({ session }, principal) => ({
		get: async ({ kind, id }): Promise<CardView | null> => {
			const state = JSON.parse(await readFile(${JSON.stringify(file)}, "utf8"));
			if (principal.kind !== "person" || principal.person !== state.owner || session !== state.session || !state.allowed) return null;
			if (kind === "mail" && id === ${JSON.stringify(mail.id)}) return { kind, letter: {
				id, from, to, at, kind: "help", state: "replied", text: "求助原文",
				steps: [{ from: to, at: at+1, action: "reply", text: "对端回信" }],
			} };
			if (kind !== "task" || id !== ${JSON.stringify(task.id)}) return null;
			return { kind, task: {
				id, from, to, title: "演示任务", state: state.finished ? "result" : "running",
				events: [
					{ id: "a", from, at, kind: "dispatch", text: ${JSON.stringify(original)} },
					{ id: "b", from: to, at: at+1, kind: "question", text: "对端问题" },
					{ id: "c", from, at: at+2, kind: "followup", text: "补充说明" },
					...(state.finished ? [{ id: "d", from: to, at: at+3, kind: "result" as const, text: "对端结果" }] : []),
				],
			} };
		},
	}), { admit: (_, principal) => constant(principal.kind === "person" ? allow({}) : deny("仅限测试用户")) });
});`;
}

/** 只替换副本中的服务端。直接调用和无引用调用需要额外的测试工具，其他用例使用构建产物的原始工具。 */
export async function fixture(t, { testTools = false } = {}) {
	const root = await mkdtemp(join(tmpdir(), "courier-cards-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const plugin = join(root, "courier");
	const file = join(root, "state.json");
	await cp(resolve(import.meta.dirname, "../dist/courier"), plugin, { recursive: true });
	if (testTools) await writeFile(join(plugin, "worker.ts"), worker);
	await writeFile(join(plugin, "server.ts"), server(file));
	return {
		plugin,
		async update(state) {
			// 轮询可能和测试写入同时发生，不让查询读到半份 JSON。
			await writeFile(`${file}.new`, JSON.stringify(state));
			await rename(`${file}.new`, file);
		},
	};
}
