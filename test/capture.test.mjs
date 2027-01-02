// 采集端的单元测试：真实的 Durable（内存存储）和 Chord 连接，服务端、会话设置和工作进程运行时为替身。
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	contribute,
	createHost,
	defineFacet,
	deny,
	memoryLinkPair,
	Server,
	Session,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { createModels, createRegistry, Harness, MemoryStorage, WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { capture } from "../packages/chronicle/capture.ts";
import { Feed } from "../packages/chronicle/feed.ts";

const LIMIT = 256 * 1024;
const OWNERLESS = { ownership: { kind: "ownerless" } };
const PERSON = { kind: "person", person: "p1", name: "小明" };
const session = ids.session("river");
const principalKey = (principal) => JSON.stringify(principal);

/** 等到 `probe` 返回真值；用例的时限是唯一的超时。 */
async function eventually(probe) {
	for (;;) {
		const value = await probe();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** 留出时间让多余的调用出现。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

/** 服务端替身：按契约保存游标，拒绝起点不符的批次。 */
class Archive {
	enabled = true;
	cursors = new Map();
	batches = [];
	cursorCalls = [];
	running = 0;
	mostRunning = 0;
	/** 在保存前后调用，用于阻塞或失败。 */
	before = async () => {};
	after = async () => {};

	cursor({ conversation }) {
		this.cursorCalls.push(conversation);
		return this.enabled ? (this.cursors.get(conversation) ?? 0) : null;
	}

	async append(batch) {
		this.running += 1;
		this.mostRunning = Math.max(this.mostRunning, this.running);
		try {
			await this.before(batch);
			if (!this.enabled || batch.after !== (this.cursors.get(batch.conversation) ?? 0)) return null;
			this.batches.push(batch);
			this.cursors.set(batch.conversation, batch.through);
			await this.after(batch);
			return batch.through;
		} finally {
			this.running -= 1;
		}
	}

	messages(conversation) {
		return this.batches.flatMap((batch) =>
			conversation === undefined || batch.conversation === conversationKey(conversation) ? batch.messages : [],
		);
	}

	texts(conversation) {
		return this.messages(conversation).map(({ text }) => text);
	}
}

let archive;
let server;
let durable;
let root;
let workers;
let errors;

beforeEach(async () => {
	archive = new Archive();
	workers = [];
	errors = [];
	server = createHost({ address: Server(), principal: { kind: "server" }, principalKey, onError: (error) => errors.push(error) });
	await server.load(
		[
			{
				name: "test.server",
				facet: defineFacet((host) => {
					host.serve(Feed, () => ({ cursor: async (args) => archive.cursor(args), append: (batch) => archive.append(batch) }), {
						admit: (_params, principal) =>
							constant(principal.kind === "worker" ? allow({ session: principal.session }) : deny("worker only")),
					});
				}),
			},
		],
		context,
	);
	durable = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
	root = (await durable.root(context)).id;
});

afterEach(async () => {
	for (const worker of workers) await worker.close();
	await server.close(context);
	await durable.close(context);
	assert.deepEqual(errors, []);
});

/** 启动一个加载了采集端的工作进程主机。 */
async function startWorker({ main = root, harness = durable, connected = true } = {}) {
	const settingsOf = (id) => ({
		known: true,
		ended: false,
		main: conversationKey(id),
		model: null,
		location: null,
		conversations: new Map(),
	});
	let link;
	let closed;
	let publish;
	const host = createHost({
		address: Session({ session }),
		principal: { kind: "worker", session },
		principalKey,
		onError: (error) => errors.push(error),
	});
	const worker = {
		busy: undefined,
		connect() {
			const [up, down] = memoryLinkPair();
			link = up;
			host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
			server.accept(down, { principal: { kind: "worker", session }, trusted: true }, context);
		},
		disconnect: () => link.close(),
		setMain: (id) => publish(settingsOf(id)),
		end: () => publish({ ...settingsOf(main), ended: true }),
		close: () => {
			closed ??= host.close(context);
			return closed;
		},
	};
	if (connected) worker.connect();
	const first = (table) => table[0]?.value;
	const report = await host.load(
		[
			{
				name: "test.worker",
				facet: defineFacet((facet, self) => {
					facet.serve(WorkerRuntime, { compose: () => ({ host, session }) });
					facet.serve(WorkerBusy, { compose: (table) => table.reduce((sum, { value }) => sum + value, 0) });
					facet.serve(SessionHarness, { compose: first });
					facet.serve(SessionSettings, { compose: first });
					self.contribute(SessionHarness, { durable: harness, closing: false });
				}),
			},
			{
				name: "test.settings",
				facet: defineFacet((facet) => {
					contribute(facet, "test.settings", (self) => {
						const settings = self.writable(settingsOf(main));
						self.contribute(SessionSettings, settings);
						publish = (value) => settings.set(value);
					});
				}),
			},
			{ name: "posvdm.chronicle", facet: defineFacet((facet) => capture(facet)) },
		],
		context,
	);
	assert.deepEqual(report.failed, []);
	worker.busy = await host.registry(WorkerBusy, context);
	workers.push(worker);
	return worker;
}

const user = (content) => [{ role: "user", content, timestamp: 1000 }];
/** `author` 的输入条目，与会话写入的格式一致。 */
const input = (text, { author = PERSON, expansions = [], drawn, chat } = {}) => {
	const { content, entry } = inputDraft(author, text, expansions, drawn, chat);
	return { ...entry, model: user(content) };
};
const text = (value, phase) => ({
	type: "text",
	text: value,
	...(phase === undefined ? {} : { textSignature: JSON.stringify({ v: 1, id: "m1", phase }) }),
});
const TOOL_CALL = { type: "toolCall", id: "c1", name: "read", arguments: {} };
const answer = (content, stopReason = "stop") => ({
	kind: "pi.assistant",
	model: [
		{
			role: "assistant",
			content: typeof content === "string" ? [text(content)] : content,
			api: "test",
			provider: "test",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: 2000,
		},
	],
});
const toolResult = (value = "工具结果") => ({
	kind: "pi.tool-result",
	model: [{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [text(value)], isError: false, timestamp: 1 }],
	data: { diagnostics: [] },
});

/** 在一次提交中写入 `drafts`，返回条目编号。 */
const append = (conversation, ...drafts) =>
	durable.commit(async (tx) => {
		const written = [];
		for (const draft of drafts) written.push((await tx.appendEntry(conversation, draft)).id);
		return written;
	}, context);
const fork = (parent, at) => durable.commit(async (tx) => (await tx.forkConversation(parent, at, OWNERLESS)).id, context);
const reached = (conversation, entry) => eventually(() => archive.cursors.get(conversationKey(conversation)) === entry);

describe("采集范围", () => {
	it("只采集人类输入的文字和助手的最终回答", async () => {
		const mention = {
			mention: { type: "file", subject: null, label: "a.txt", at: 0, end: 6, outcome: "expanded" },
			content: [{ type: "text", text: "附件内容" }],
		};
		const entries = await append(
			root,
			input("你好"),
			input("@a.txt 看看", { expansions: [mention], chat: { text: "<chat>群聊</chat>", messages: 1 } }),
			input("<sender>人类自己写的</sender>"),
			input("其他会话", { author: { kind: "agent", session, name: "A" } }),
			input("子代理报告", { author: { kind: "subagent", conversation: "9", name: "S", outcome: "answered" } }),
			input("会话内代理", { author: { kind: "conversation", conversation: "9", name: "S" } }),
			input("插件消息", { author: { kind: "plugin", plugin: "acme.hook", name: "H" } }),
			input("组件发送", { drawn: { kind: "acme.widget.send", data: {} } }),
			input("   "),
			{ kind: "pi.user", model: user("钩子续写") },
			{ kind: "pi.compaction", model: user("压缩摘要"), data: { reason: "manual" } },
			{ kind: "pi.reset", model: user("交接内容") },
			{ kind: "pi.sessions.chat", data: { said: "群聊" } },
			answer([text("我先看看"), TOOL_CALL], "toolUse"),
			toolResult(),
			answer("中断的回答", "aborted"),
			answer("出错的回答", "error"),
			answer("截断的回答", "length"),
			answer([{ type: "thinking", thinking: "思考" }]),
			answer([
				{ type: "thinking", thinking: "思考" },
				text("过程说明", "commentary"),
				text("最终回答", "final_answer"),
				text("第二段"),
			]),
		);
		await startWorker();
		await reached(root, entries.at(-1));
		assert.deepEqual(archive.messages(root), [
			{ entry: entries[0], role: "user", author: PERSON.person, at: 1000, text: "你好" },
			{ entry: entries[1], role: "user", author: PERSON.person, at: 1000, text: "@a.txt 看看" },
			{ entry: entries[2], role: "user", author: PERSON.person, at: 1000, text: "<sender>人类自己写的</sender>" },
			{ entry: entries.at(-1), role: "assistant", at: 2000, text: "最终回答\n\n第二段" },
		]);
	});

	it("不采集子代理对话和非当前主对话", async () => {
		await append(root, input("主对话"));
		const other = await durable.createConversation(OWNERLESS, context);
		await append(other.id, input("其他对话"));
		await startWorker();
		await eventually(() => archive.texts().length === 1);
		const calls = archive.cursorCalls.length;
		await append(other.id, input("其他对话的新消息"));
		await settle();
		assert.equal(archive.cursorCalls.length, calls);
		assert.deepEqual(archive.texts(), ["主对话"]);
	});

	it("主对话有 owner 时不采集", async () => {
		const [entry] = await append(root, input("子代理对话"));
		let conversations = 0;
		const owned = watched(durable, {
			commit: async (change, ctx) => {
				const value = await durable.commit(change, ctx);
				conversations += 1;
				return value?.id === root ? { ...value, owner: { conversationId: 99, taskId: 1 } } : value;
			},
		});
		await startWorker({ harness: owned });
		await eventually(() => conversations > 0);
		await settle();
		assert.ok(entry > 0);
		assert.deepEqual(archive.cursorCalls, []);
	});
});

/** `harness` 的代理，`replaced` 中的方法替换原方法。 */
function watched(harness, replaced) {
	return new Proxy(harness, {
		get(target, key) {
			if (Object.hasOwn(replaced, key)) return replaced[key];
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("补录和续读", () => {
	it("分页补录历史，重启后从游标继续，每条只上报一次", async () => {
		const history = Array.from({ length: 150 }, (_, index) => `历史 ${index}`);
		const last = (await append(root, ...history.map((value) => input(value)))).at(-1);
		const first = await startWorker();
		await reached(root, last);
		await first.close();
		const [offline] = await append(root, input("停机期间"));
		await startWorker();
		await reached(root, offline);
		assert.deepEqual(archive.texts(root), [...history, "停机期间"]);
		assert.ok(archive.batches.length >= 3);
		assert.ok(archive.batches.every(({ messages }) => messages.length <= 64));
		assert.equal(archive.mostRunning, 1);
	});

	it("新提交触发采集；工具结果不触发，随下一条消息越过", async () => {
		await append(root, input("开始"));
		await startWorker();
		await eventually(() => archive.texts().length === 1);
		await settle();
		const calls = archive.cursorCalls.length;
		await append(root, answer([TOOL_CALL], "toolUse"), toolResult());
		await settle();
		assert.equal(archive.cursorCalls.length, calls);
		const [done] = await append(root, answer("完成"));
		await reached(root, done);
		assert.deepEqual(archive.texts(), ["开始", "完成"]);
	});

	it("游标为 null 时不读取历史，开启后由下一次提交补录", async () => {
		archive.enabled = false;
		await append(root, input("开启前"));
		let reads = 0;
		await startWorker({
			harness: watched(durable, {
				conversation: (...args) => {
					reads += 1;
					return durable.conversation(...args);
				},
			}),
		});
		await eventually(() => archive.cursorCalls.length > 0);
		await append(root, input("仍未开启"));
		await settle();
		assert.equal(reads, 0);
		archive.enabled = true;
		const [entry] = await append(root, input("开启后"));
		await reached(root, entry);
		assert.deepEqual(archive.texts(), ["开启前", "仍未开启", "开启后"]);
	});

	it("补录途中关闭采集后停止读取", async () => {
		await append(root, ...Array.from({ length: 100 }, (_, index) => input(`${index}`)));
		archive.after = async () => {
			archive.enabled = false;
		};
		await startWorker();
		// 第二页被拒绝后，退避重试取到 null 并停止。
		await eventually(() => archive.cursorCalls.length === 2);
		await settle();
		assert.equal(archive.batches.length, 1);
	});
});

describe("分支", () => {
	it("继承的消息归属原对话，只补录到分支点", async () => {
		const [, at] = await append(root, input("共同 1"), answer("共同 2"));
		await append(root, input("放弃的分支"));
		const middle = await fork(root, at);
		const [middleAt] = await append(middle, input("中间"));
		await append(middle, input("中间之后"));
		const branch = await fork(middle, middleAt);
		const [last] = await append(branch, input("当前"));
		await startWorker({ main: branch });
		await reached(branch, last);
		await reached(root, at);
		assert.deepEqual(archive.texts(root), ["共同 1", "共同 2"]);
		assert.deepEqual(archive.texts(middle), ["中间"]);
		assert.deepEqual(archive.texts(branch), ["当前"]);
		// 每个对话的批次都带自己的分叉点，根对话没有。
		const parents = new Map(archive.batches.map(({ conversation, parent }) => [conversation, parent]));
		assert.deepEqual(parents.get(conversationKey(branch)), { conversation: conversationKey(middle), entry: middleAt });
		assert.deepEqual(parents.get(conversationKey(middle)), { conversation: conversationKey(root), entry: at });
		assert.equal(parents.get(conversationKey(root)), undefined);
	});

	it("主对话切换时中断旧扫描并采集新主对话", async () => {
		const [at] = await append(root, input("起点"));
		const branch = await fork(root, at);
		const [last] = await append(branch, input("分支消息"));
		await append(root, ...Array.from({ length: 100 }, (_, index) => input(`旧 ${index}`)));
		const blocked = Promise.withResolvers();
		const released = Promise.withResolvers();
		archive.before = async (batch) => {
			if (batch.conversation !== conversationKey(root)) return;
			blocked.resolve();
			await released.promise;
		};
		const worker = await startWorker();
		await blocked.promise;
		worker.setMain(branch);
		await reached(branch, last);
		released.resolve();
		await settle();
		assert.deepEqual(archive.texts(branch), ["分支消息"]);
		assert.ok(archive.batches.filter(({ conversation }) => conversation === conversationKey(root)).length <= 1);
		const [next] = await append(branch, input("后续"));
		await reached(branch, next);
		await append(root, input("旧主对话的新消息"));
		await settle();
		assert.ok(!archive.texts().includes("旧主对话的新消息"));
	});
});

describe("批次大小", () => {
	it("超长或超出批次上限的消息整条跳过，其余批次不超过 256 KiB", async () => {
		const longest = "a".repeat(131_072);
		const wide = "汉".repeat(40_000);
		const entries = await append(
			root,
			input("a".repeat(131_073)),
			input(longest),
			// 长度合格，但 UTF-8 编码为 384 KiB。
			input("汉".repeat(131_072)),
			// JSON 转义后超过上限。
			input("\u0001".repeat(60_000)),
			input(wide),
			input(wide),
			input(wide),
			input("结尾"),
			input("b".repeat(131_073)),
		);
		await startWorker();
		await reached(root, entries.at(-1));
		assert.deepEqual(
			archive.messages().map(({ entry }) => entry),
			[entries[1], entries[4], entries[5], entries[6], entries[7]],
		);
		assert.equal(archive.texts()[0], longest);
		assert.ok(archive.batches.every((batch) => Buffer.byteLength(JSON.stringify(batch)) <= LIMIT));
	});
});

describe("背压、断线和生命周期", () => {
	it("上报未确认时不发送下一批，期间计为忙", async () => {
		const released = Promise.withResolvers();
		const blocked = Promise.withResolvers();
		archive.before = async () => {
			blocked.resolve();
			await released.promise;
		};
		await append(root, ...Array.from({ length: 100 }, (_, index) => input(`${index}`)));
		const worker = await startWorker();
		await blocked.promise;
		const [last] = await append(root, input("阻塞期间"));
		await settle();
		assert.equal(archive.running, 1);
		assert.equal(archive.batches.length, 0);
		assert.equal(worker.busy.value, 1);
		released.resolve();
		await reached(root, last);
		await eventually(() => worker.busy.value === 0);
		assert.equal(archive.mostRunning, 1);
		assert.equal(archive.texts().length, 101);
	});

	it("服务端未连接时等待，连接后补录", async () => {
		const [entry] = await append(root, input("离线"));
		const worker = await startWorker({ connected: false });
		await settle();
		assert.equal(worker.busy.value, 0);
		worker.connect();
		await reached(root, entry);
		assert.deepEqual(archive.texts(), ["离线"]);
	});

	it("已保存但确认丢失的批次在重连后不重复", async () => {
		const [entry] = await append(root, input("一"));
		const saved = Promise.withResolvers();
		const released = Promise.withResolvers();
		archive.after = async () => {
			saved.resolve();
			await released.promise;
		};
		const worker = await startWorker();
		await saved.promise;
		worker.disconnect();
		await eventually(() => worker.busy.value === 0);
		const [offline] = await append(root, input("二"));
		archive.after = async () => {};
		released.resolve();
		worker.connect();
		await reached(root, offline);
		assert.ok(entry < offline);
		assert.deepEqual(archive.texts(), ["一", "二"]);
	});

	it("游标冲突和服务端错误在退避后重试，日志不含消息内容", async (t) => {
		const logged = t.mock.method(console, "error", () => {});
		const [entry] = await append(root, input("机密内容"));
		let calls = 0;
		archive.before = async () => {
			calls += 1;
			if (calls === 1) throw new Error("失败：机密内容");
			// 另一上报方在本批到达前推进了游标。
			if (calls === 2) archive.cursors.set(conversationKey(root), entry);
		};
		await startWorker();
		await eventually(() => calls === 2);
		archive.before = async () => {};
		const [next] = await append(root, input("之后"));
		await reached(root, next);
		assert.deepEqual(archive.texts(), ["之后"]);
		const lines = logged.mock.calls
			.map(({ arguments: args }) => args.map(String).join(" "))
			.filter((line) => line.includes("chronicle"));
		assert.equal(lines.length, 1);
		assert.ok(!lines[0].includes("机密内容"));
	});

	it("会话结束后停止采集", async () => {
		await append(root, input("结束前"));
		const worker = await startWorker();
		await eventually(() => archive.texts().length === 1);
		worker.end();
		await append(root, input("结束后"));
		await settle();
		assert.deepEqual(archive.texts(), ["结束前"]);
	});

	it("工作进程关闭时取消上报并停止观察提交", async () => {
		const blocked = Promise.withResolvers();
		const released = Promise.withResolvers();
		archive.before = async () => {
			blocked.resolve();
			await released.promise;
		};
		let attached = 0;
		const harness = watched(durable, {
			observeCommits: (observer) => {
				const observation = durable.observeCommits(observer);
				attached += 1;
				let detached = false;
				return {
					detach: () => {
						if (!detached) attached -= 1;
						detached = true;
						observation.detach();
					},
				};
			},
		});
		await append(root, input("未确认"));
		const worker = await startWorker({ harness });
		await blocked.promise;
		assert.equal(attached, 1);
		await worker.close();
		assert.equal(attached, 0);
		assert.deepEqual(archive.batches, []);
		released.resolve();
	});
});
