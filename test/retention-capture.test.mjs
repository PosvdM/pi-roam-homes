// 采集端读取活动时间：真实的 Durable（内存存储）、Chord 连接和归档数据库。宿主的权限检查为替身。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	contribute,
	createHost,
	defineFacet,
	memoryLinkPair,
	Server,
	Session,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { createModels, createRegistry, Harness, MemoryStorage, WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { capture } from "../packages/chronicle/capture.ts";
import { ActivityFeed, Feed } from "../packages/chronicle/feed.ts";
import { Library } from "../packages/chronicle/library.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";

const DAY = 86_400_000;
const start = Date.UTC(2026, 0, 1);
const day = (n) => start + n * DAY;
const session = "abcdef00-1234-7777-8888-000000000001";
const address = ids.session("river");
const me = "p1";
const principalKey = (principal) => JSON.stringify(principal);
const OWNERLESS = { ownership: { kind: "ownerless" } };

async function eventually(probe) {
	for (;;) {
		const value = await probe();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

const input = (n, text = "虚构灯塔", author = { kind: "person", person: me, name: "小明" }) => {
	const { content, entry } = inputDraft(author, text, []);
	return { ...entry, model: [{ role: "user", content, timestamp: day(n) }] };
};
const answer = (n, stopReason = "stop", content = [{ type: "text", text: "虚构灯塔的回答" }]) => ({
	kind: "pi.assistant",
	model: [
		{
			role: "assistant",
			content,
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
			timestamp: day(n),
		},
	],
});

async function roam(t, { activity = true } = {}) {
	const root = await mkdtemp(join(tmpdir(), "retention-capture-"));
	// 端口 9 没有服务，归档只保存在本机。
	configureHub(root, { url: "http://127.0.0.1:9", device: "desk", token: Buffer.alloc(32, 1).toString("base64url") });
	const errors = [];
	const self = { now: day(0), reports: [], fail: false, main: undefined, subagent: undefined };
	self.library = new Library(openHub("chronicle", root), { now: () => self.now });
	await self.library.start();
	self.library.setDefaults({ archive: true, read: false });
	const admit = (_params, principal) => constant(allow({ session: principal.session }));
	const server = createHost({
		address: Server(),
		principal: { kind: "server" },
		principalKey,
		onError: (error) => errors.push(error),
	});
	const feed = defineFacet((host) => {
		host.serve(
			Feed,
			() => ({
				cursor: async ({ conversation }) => self.library.cursor(session, conversation, true),
				append: async (batch) => self.library.append(session, batch, me),
			}),
			{ admit },
		);
	});
	const surveys = defineFacet((host) => {
		host.serve(
			ActivityFeed,
			() => ({
				from: async () => {
					if (self.fail) throw new Error("读取失败");
					return self.library.surveyFrom(session, true);
				},
				report: async (survey) => {
					self.reports.push(survey);
					return self.library.surveyed(session, survey, true);
				},
			}),
			{ admit },
		);
	});
	const plugins = [{ name: "test.feed", facet: feed }];
	const upgraded = [...plugins, { name: "test.activity", facet: surveys }];
	await server.load(activity ? upgraded : plugins, context);
	/** 插件热更新后提供活动契约。 */
	self.upgrade = () => server.reload(upgraded, context);
	const durable = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
	// 把 `self.subagent` 标为子代理的对话。
	const harness = new Proxy(durable, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return (change, ctx) =>
				target.commit((tx) => {
					const scan = async (...args) => {
						const page = await tx.scanConversations(...args);
						const items = page.items.map((record) =>
							record.id === self.subagent ? { ...record, owner: { conversationId: self.root, taskId: 1 } } : record,
						);
						return { ...page, items };
					};
					return change(
						new Proxy(tx, {
							get(inner, name) {
								if (name === "scanConversations") return scan;
								const member = Reflect.get(inner, name, inner);
								return typeof member === "function" ? member.bind(inner) : member;
							},
						}),
					);
				}, ctx);
		},
	});
	self.root = (await durable.root(context)).id;
	self.main = self.root;
	self.append = (conversation, ...drafts) =>
		durable.commit(async (tx) => {
			const written = [];
			for (const draft of drafts) written.push((await tx.appendEntry(conversation, draft)).id);
			return written;
		}, context);
	self.fork = (at) => durable.commit(async (tx) => (await tx.forkConversation(self.root, at, OWNERLESS)).id, context);
	self.entry = () => self.library.retention.entries()[0];
	self.surveyed = (through) => eventually(() => self.reports.at(-1)?.through === through);
	self.archived = () => self.library.search({ query: "灯塔", limit: 30 }).messages.length;

	let host;
	const settingsOf = () => ({
		known: true,
		ended: false,
		main: conversationKey(self.main),
		model: null,
		location: null,
		conversations: new Map(),
	});
	self.stop = async () => {
		await host?.close(context);
		host = undefined;
	};
	self.start = async () => {
		host = createHost({
			address: Session({ session: address }),
			principal: { kind: "worker", session: address },
			principalKey,
			onError: (error) => errors.push(error),
		});
		const [up, down] = memoryLinkPair();
		host.connect(up, { principal: { kind: "server" }, trusted: true }, context);
		server.accept(down, { principal: { kind: "worker", session: address }, trusted: true }, context);
		const first = (table) => table[0]?.value;
		const worker = defineFacet((facet, own) => {
			facet.serve(WorkerRuntime, { compose: () => ({ host, session: address }) });
			facet.serve(WorkerBusy, { compose: (table) => table.reduce((sum, { value }) => sum + value, 0) });
			facet.serve(SessionHarness, { compose: first });
			facet.serve(SessionSettings, { compose: first });
			own.contribute(SessionHarness, { durable: harness, closing: false });
		});
		const settings = defineFacet((facet) => {
			contribute(facet, "test.settings", (own) => {
				const value = own.writable(settingsOf());
				own.contribute(SessionSettings, value);
				self.setMain = (id) => {
					self.main = id;
					value.set(settingsOf());
				};
			});
		});
		const report = await host.load(
			[
				{ name: "test.worker", facet: worker },
				{ name: "test.settings", facet: settings },
				{ name: "posvdm.chronicle", facet: defineFacet((facet) => capture(facet)) },
			],
			context,
		);
		assert.deepEqual(report.failed, []);
	};
	t.after(async () => {
		await self.stop();
		await server.close(context);
		await durable.close(context);
		await self.library.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
		assert.deepEqual(errors, []);
	});
	return self;
}

test("首次读取全部历史，之后只读新条目；不收录的消息也算活动，正文不上报", async (t) => {
	const r = await roam(t);
	r.now = day(40);
	const [, , last] = await r.append(r.root, input(0), answer(1), input(30, "password=Hunter2Hunter2 虚构灯塔"));
	await r.start();
	await r.surveyed(last);
	assert.equal(r.archived(), 2);
	assert.deepEqual(r.reports, [{ after: 0, since: 0, through: last, activity: { first: day(0), last: day(30), gap: 29 * DAY } }]);
	assert.equal(r.entry().last, day(30));
	assert.equal(r.entry().phase, "active");
	// 中间步骤和出错的回答不算活动，超长的最终回答算。
	const call = [{ type: "toolCall", id: "c1", name: "read", arguments: {} }];
	const [next] = (
		await r.append(
			r.root,
			answer(35, "toolUse", call),
			answer(36, "error"),
			answer(38, "stop", [{ type: "text", text: "长".repeat(131_073) }]),
			input(38.5),
		)
	).slice(-1);
	await r.surveyed(next);
	assert.deepEqual(r.reports.at(-1), {
		after: last,
		since: day(30),
		through: next,
		activity: { first: day(38), last: day(38.5), gap: DAY / 2 },
	});
	assert.doesNotMatch(JSON.stringify(r.reports), /灯塔|Hunter2/);
});

test("离线期间先满期再续聊时转为永久，重启后不再读取", async (t) => {
	const r = await roam(t);
	const [one] = await r.append(r.root, input(0));
	await r.start();
	await r.surveyed(one);
	await r.stop();
	await r.append(r.root, input(14), answer(15));
	r.now = day(16);
	await r.start();
	await eventually(() => r.entry().phase === "permanent");
	const count = r.reports.length;
	await r.stop();
	await r.append(r.root, input(17));
	await r.start();
	await eventually(() => r.archived() === 4);
	await settle();
	assert.equal(r.reports.length, count);
});

test("切换主对话期间的活动不会漏掉，因此不误判为到期", async (t) => {
	const r = await roam(t);
	const [one] = await r.append(r.root, input(0));
	await r.start();
	await r.surveyed(one);
	await r.stop();
	// 离线时在分支中继续，又切回原对话。采集只收录原对话，但分支中的活动时间同样有效。
	const branch = await r.fork(one);
	await r.append(branch, input(10), answer(11));
	const [back] = await r.append(r.root, input(20));
	r.now = day(20);
	await r.start();
	await r.surveyed(back);
	assert.equal(r.archived(), 2);
	assert.equal(r.entry().phase, "active");
	assert.equal(r.entry().last, day(20));
	r.setMain(branch);
	await eventually(() => r.archived() === 4);
});

test("插件、其他代理的输入和子代理的对话不算活动", async (t) => {
	const r = await roam(t);
	const [one] = await r.append(r.root, input(0));
	await r.start();
	await r.surveyed(one);
	await r.stop();
	r.subagent = await r.fork(one);
	await r.append(r.subagent, input(7), answer(8));
	const [last] = await r.append(
		r.root,
		input(5, "插件", { kind: "plugin", plugin: "acme.hook", name: "H" }),
		input(6, "代理", { kind: "agent", session: address, name: "A" }),
	);
	r.now = day(13);
	await r.start();
	await eventually(() => r.reports.length === 2);
	assert.ok(r.reports[1].through >= last);
	assert.equal(r.reports[1].activity, null);
	assert.equal(r.entry().due, day(14));
});

test("仅新消息模式不读取授权前的条目", async (t) => {
	const r = await roam(t);
	const [old] = await r.append(r.root, input(0), answer(1)).then((written) => written.slice(-1));
	r.library.grant({ session, archive: "new", read: false }, old);
	await r.start();
	await settle();
	assert.deepEqual(r.reports, []);
	const [fresh] = await r.append(r.root, input(20));
	r.now = day(20);
	await r.surveyed(fresh);
	assert.deepEqual(r.reports.at(-1), {
		after: old,
		since: 0,
		through: fresh,
		activity: { first: day(20), last: day(20), gap: 0 },
	});
});

test("排队的输入不改变已记录的最后活动，时间无效的输入按时间不明处理", async (t) => {
	const r = await roam(t);
	r.now = day(5);
	const [one] = await r.append(r.root, answer(5));
	await r.start();
	await r.surveyed(one);
	const [queued] = await r.append(r.root, input(4));
	await r.surveyed(queued);
	assert.equal(r.reports.at(-1).activity, null);
	assert.equal(r.entry().last, day(5));
	r.now = day(6);
	const broken = input(6);
	broken.model[0].timestamp = -1;
	const [last] = await r.append(r.root, broken);
	await r.surveyed(last);
	await eventually(() => r.entry().doubt);
	assert.deepEqual(r.reports.at(-1).activity, { first: 0, last: 0, gap: 0 });
	assert.equal(r.entry().last, day(6));
});

test("服务端没有活动契约时采集照常进行，提供后不重启工作进程即可补读", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const r = await roam(t, { activity: false });
	await r.append(r.root, input(0));
	await r.start();
	await eventually(() => r.archived() === 1);
	r.now = day(1);
	await r.append(r.root, answer(1));
	await eventually(() => r.archived() === 2);
	assert.deepEqual(r.library.retention.entries(), []);
	assert.equal(logged.mock.callCount(), 0);
	await r.upgrade();
	await eventually(() => r.entry()?.last === day(1));
});

test("读取活动时间失败不影响采集，恢复后从同一起点补读", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const r = await roam(t);
	r.fail = true;
	await r.append(r.root, input(0));
	await r.start();
	await eventually(() => r.archived() === 1);
	await settle();
	assert.deepEqual(r.library.retention.entries(), []);
	assert.ok(logged.mock.callCount() > 0);
	r.fail = false;
	r.now = day(1);
	const [last] = await r.append(r.root, input(1));
	await r.surveyed(last);
	assert.deepEqual(r.reports[0].activity, { first: day(0), last: day(1), gap: DAY });
});
