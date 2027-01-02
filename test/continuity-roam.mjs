import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until, uuidv7, withTicks } from "@earendil-works/pi-roam/v1";
import { drawnInput, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, owner, ROOT_CONVERSATION, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { directory } from "../packages/core/config.ts";
import { configureHub } from "../packages/core/hub.ts";
import { Delivery } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { Branches } from "./fixtures/branch-probe/contract.ts";
import { ctx, entriesOf, eventually, makeProject, twoHomes, workspaceSession } from "./homes-roam.mjs";
import { findToolCardRefs, runCourierTool } from "./task-roam.mjs";

const inbox = "posvdm__courier__inbox__";
const courier = "posvdm.courier";
export const checklist = {
	authorization: "所有者已预先授权接续讨论",
	progress: "方案已定",
	revision: "无代码版本",
	changes: "无未提交改动",
	files: "不需要文件",
};

const QUESTION = "离线缓存怎么做？请先比较两种做法";
const DECISION = "结论是分段缓存，代号青松七号";
export const LETTER = "请接着讨论缓存淘汰策略，代号赤霞三号";
export const RESUMED = "已接续讨论，代号沧海九号";
/** 放在脚本末尾。多余的唤醒会得到这句回答，并使回答次数不符。 */
export const STALE = "不应再被唤醒";

/** 调用一台实例上任一种对象的方法。双插件实例的 node.call 只对应信使。 */
export async function callOn(node, kind, tick, method, args = {}) {
	const { server } = node;
	const workspace = (await thingsStore(server.host, ctx)).pi;
	// 只有服务端能按类型查找对象。
	const thing = await server.host.root(
		async (root) => until((await root.get(OneThing, { kind: kind.name })).thing, (id) => id !== "", root),
		ctx,
	);
	const client = await server.client(await owner(server, ctx), ctx);
	return client.root(async (root) => {
		const api = withTicks(await root.get(kind.contract, { workspace, thing }), tick);
		assert.equal(typeof api?.[method], "function", `${kind.name} 缺少 ${method} 方法`);
		return api[method](args, root);
	}, ctx);
}

export const findArchived = async (node, query) => (await callOn(node, Archive, "query", "search", { query })).messages;

/**
 * 转发一台设备与 Homes 的全部流量。block 拦下匹配的提交，lose 则在服务端收到提交后丢弃响应，两者都向设备返回 503。
 * cut 断开所有连接，open 恢复连接并解除 block 和 lose。
 */
async function startGate(t, target) {
	const sockets = new Set();
	const track = (socket) => {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => sockets.delete(socket));
		return socket;
	};
	let blocks = () => false;
	let loses = () => false;
	let down = false;
	const gate = {
		refused: 0,
		block(predicate) {
			gate.refused = 0;
			blocks = predicate;
		},
		lose(predicate) {
			gate.refused = 0;
			loses = predicate;
		},
		cut() {
			down = true;
			for (const socket of sockets) socket.destroy();
		},
		open() {
			down = false;
			blocks = loses = () => false;
		},
	};
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = Buffer.concat(chunks);
		const data = request.method === "POST" ? JSON.parse(body.toString("utf8")).data : undefined;
		if (data && blocks(data)) {
			gate.refused++;
			response.writeHead(503).end();
			return;
		}
		const { hostname, port, host } = new URL(target());
		const headers = { ...request.headers, host };
		const upstream = httpRequest({ hostname, port, method: request.method, path: request.url, headers }, (reply) => {
			if (data && loses(data)) {
				reply.resume();
				reply.on("end", () => {
					gate.refused++;
					response.writeHead(503).end();
				});
				return;
			}
			response.writeHead(reply.statusCode, reply.headers);
			reply.pipe(response);
		});
		upstream.on("error", () => response.destroy());
		upstream.end(body);
	});
	server.on("connection", (socket) => {
		track(socket);
		if (down) socket.destroy();
	});
	server.on("upgrade", (request, socket, head) => {
		const { hostname, port, host } = new URL(target());
		const upstream = track(connect(Number(port), hostname));
		const lines = Object.entries({ ...request.headers, host }).map(([name, value]) => `${name}: ${value}\r\n`);
		upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${lines.join("")}\r\n`);
		upstream.write(head);
		socket.pipe(upstream).pipe(socket);
		socket.on("close", () => upstream.destroy());
		upstream.on("close", () => socket.destroy());
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise((done) => server.close(done));
	});
	gate.url = `http://127.0.0.1:${server.address().port}`;
	return gate;
}

/**
 * 启动两台同时装有编年史和信使的实例，开启按任务分信、提醒、归档和检索，不设置自动交接授权。
 * gated 为真时，信使经由各自的转发入口连接 Homes，编年史始终直连。
 */
export async function twoContinuity(t, { gated = false, leaveOut } = {}) {
	const bundle = await mkdtemp(join(tmpdir(), "h40-e2e-"));
	const gates = {};
	let pair;
	try {
		const built = resolve(process.env.HOMES_PACKED_DIR ?? "dist");
		for (const name of ["chronicle", "courier"]) await cp(join(built, name), join(bundle, name), { recursive: true });
		await cp(join(import.meta.dirname, "fixtures", "branch-probe"), join(bundle, "branch-probe"), { recursive: true });
		const plugins = ["./chronicle", "./courier", "./branch-probe"];
		await writeFile(join(bundle, "package.json"), JSON.stringify({ chord: { plugins } }));
		pair = await twoHomes(t, "courier", Inbox, {
			pluginPath: bundle,
			...(leaveOut ? { leaveOut } : {}),
			...(gated
				? {
						hubUrl: async (device, homes) => {
							gates[device] = await startGate(t, () => homes.url);
							return gates[device].url;
						},
					}
				: {}),
		});
	} finally {
		// 在 twoHomes 登记的清理之后执行，此时实例已关闭。
		t.after(() => rm(bundle, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
	}
	const { a, b, homes, tokens } = pair;
	await Promise.all(
		[a, b].map(async (node) => {
			const { dataDir, home } = node.server;
			configureHub(directory("chronicle", dataDir, home), { url: homes.url, device: node.device, token: tokens[node.device] });
			await node.restart();
			await eventually(
				() => callOn(node, Archive, "manage", "status"),
				({ status }) => status === "ready",
			);
			await callOn(node, Archive, "manage", "defaults", { archive: true, read: true });
			await node.call("manage", "route", { topics: true, session: "", notify: true });
		}),
	);
	await Promise.all([a, b].map(supported));
	return { ...pair, gates };
}

const supported = (node) =>
	eventually(
		() => callOn(node, Inbox, "manage", "handoffAccess"),
		(access) => access.supported && access.enabled,
	);

const peerOf = (access, peer) => access.peers.find((row) => row.peer === peer);

/** 由所有者设置本机对另一台设备的自动交接授权。revision 只能取自刚读到的设置。 */
export async function setHandoff(node, peer, { send = false, receive = false }) {
	const { revision } = await eventually(async () => peerOf(await callOn(node, Inbox, "manage", "handoffAccess"), peer.device));
	return callOn(node, Inbox, "manage", "handoffPolicy", { peer: peer.device, send, receive, revision });
}

/** 等待本机看到双方授权的匹配结果。 */
export const waitHandoff = (node, peer, { canSend = false, canReceive = false }) =>
	eventually(
		async () => peerOf(await callOn(node, Inbox, "manage", "handoffAccess"), peer.device),
		(row) => row?.canSend === canSend && row.canReceive === canReceive,
	);

/** 只授权 from 向 to 自动交接，等双方都确认。 */
export async function allowHandoff(from, to) {
	await setHandoff(from, to, { send: true });
	await setHandoff(to, from, { receive: true });
	await waitHandoff(from, to, { canSend: true });
	await waitHandoff(to, from, { canReceive: true });
}

/** 脚本代理发起自动交接的一次工具调用。 */
export const handoffCall = (request) =>
	callAnswer("codemode", { code: `return (await tools.${inbox}handoff(${JSON.stringify({ checklist, ...request })})).id;` });

/** 设备重新登记后换用新令牌，并重新打开实例。 */
export async function replaceToken(node, homes, token) {
	const { dataDir, home } = node.server;
	for (const service of ["chronicle", "courier"])
		configureHub(directory(service, dataDir, home), { url: homes.url, device: node.device, token });
	await node.restart();
}

/** 以所有者身份在会话中发言，不更换脚本模型。 */
export async function say(node, session, text, conversation = ROOT_CONVERSATION) {
	const client = await node.server.client(await owner(node.server, ctx), ctx);
	await client.root(async (root) => {
		const held = await root.get(AgentConversation, { session, conversation });
		await withTicks(held, "send").submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, root);
	}, ctx);
}

/** 从 entry 处分叉，并由所有者设为会话的主对话。返回新对话的编号。 */
export async function branchAt(node, session, entry) {
	const { server } = node;
	const conversation = await server.host.root(
		async (root) => (await root.get(Branches, { session })).fork({ conversation: ROOT_CONVERSATION, entry }, root),
		ctx,
	);
	const places = await (await thingsStore(server.host, ctx)).placesIn(session, ctx);
	const { thing } = places.find(({ kind }) => kind === AgentKind.name);
	const client = await server.client(await owner(server, ctx), ctx);
	await client.root(async (root) => {
		const agent = await root.get(AgentKind.contract, { workspace: session, thing });
		await withTicks(agent, "configure").setMain({ conversation }, root);
		await until(agent.main, (main) => main === conversation, root);
	}, ctx);
	return conversation;
}

/** 供脚本使用：已接手且本对话未接续过时，按来源读取原文并记下。 */
const resume = `const resume = async (id, status) => {
	if (status.next !== "continue" || (await load(id))) return;
	const { device, session, conversation, entry } = status.source;
	const path = await tools.posvdm__chronicle__archive__path({ device, session, conversation, entry });
	await store(id, true);
	return { id, source: status.source, text: JSON.stringify(path) };
};
const status = (id) => tools.${inbox}handoff_status({ id });
const respond = (id, action) => tools.${inbox}respond({ id, action, text: "已核对", checklist: ${JSON.stringify(checklist)} });`;

/** 无人值守的脚本代理：核对本主题每一封交接，仅在 automatic 为真时推进一步，接手确认后读取来源。 */
export const advance = callAnswer("codemode", {
	code: `${resume}
const done = [];
const { letters } = await tools.${inbox}list({});
for (const { id, kind } of letters) {
	if (kind !== "handoff") continue;
	let now = await status(id);
	if (!now.automatic) continue;
	if (["ready", "release", "take"].includes(now.next)) {
		const { next } = now;
		await respond(id, next);
		done.push({ id, step: next });
		if (next === "take") now = await status(id);
	}
	const read = await resume(id, now);
	if (read) done.push(read);
}
return { done };`,
});

/** 在同一轮运行中提交 ready，等对方放行，再等档案中出现 signal，然后接手并接续。 */
export const advanceInOneRun = (signal) =>
	callAnswer("codemode", {
		code: `// @options: {"timeout_ms": 90000}
${resume}
const { letters } = await tools.${inbox}list({});
const { id } = letters.find(({ kind }) => kind === "handoff");
await respond(id, "ready");
while ((await status(id)).next !== "take");
while (!(await tools.posvdm__chronicle__archive__search({ query: ${JSON.stringify(signal)} })).messages.length);
await respond(id, "take");
return { done: [await resume(id, await status(id))] };`,
	});

const findHandoff = `const { letters } = await tools.${inbox}list({});
const { id } = letters.find(({ kind }) => kind === "handoff");`;

/** 在同一轮运行中反复核对，直到断线后得不到下一步，然后结束。模拟被唤醒后、核对前断线。 */
export const checkUntilCut = callAnswer("codemode", {
	code: `// @options: {"timeout_ms": 90000}
${resume}
${findHandoff}
let next;
do ({ next } = await status(id));
while (next === "take");
return { blocked: next };`,
});

/** 只核对，不推进。 */
export const checkOnly = callAnswer("codemode", {
	code: `${resume}
${findHandoff}
return { checked: (await status(id)).next };`,
});

/** 等档案中出现 signal 后直接提交接手，不再核对。被拒绝时结束。 */
export const takeAfter = (signal) =>
	callAnswer("codemode", {
		code: `// @options: {"timeout_ms": 90000}
${resume}
${findHandoff}
while (!(await tools.posvdm__chronicle__archive__search({ query: ${JSON.stringify(signal)} })).messages.length);
try {
	await respond(id, "take");
	return { accepted: true };
} catch (error) {
	return { refused: String(error?.message ?? error) };
}`,
	});

/** 会话中与信使有关的全部记录。wakes 只含触发模型运行的插件输入。 */
export async function record(node, session, conversation = ROOT_CONVERSATION) {
	const entries = await entriesOf(node, session, conversation, 100);
	assert.ok(entries.length < 100, "会话记录超过一页，次数统计不完整");
	const text = (entry) => JSON.stringify((entry.model ?? []).map(({ content }) => content));
	const refs = entries
		.filter(({ kind }) => kind === Delivery.kind)
		.map((entry) => drawnInput(entry)?.data ?? entry.data)
		.filter(({ kind }) => kind === "mail");
	return {
		entries,
		answers: entries.filter(({ kind }) => kind === "pi.assistant").length,
		wakes: entries.filter((entry) => inputAuthor(entry)?.plugin === courier).map(text),
		/** 一封信的主卡片：首次投递，或由发信工具显示。 */
		cards: [
			...refs.filter(({ update }) => !update).map(({ id }) => id),
			...["handoff", "send"].flatMap((name) => findToolCardRefs(entries, inbox + name).map(({ ref }) => ref.id)),
		],
		updates: refs.filter(({ update }) => update).map(({ id }) => id),
		/** 各工具的成功调用次数。 */
		calls: (name) =>
			entries
				.flatMap((entry) => entry.model?.[0]?.details?.calls ?? [])
				.filter((call) => call.name.replaceAll("-", "_").endsWith(`__${name}`) && call.status === "ok").length,
		results: entries.filter(({ kind }) => kind === "pi.tool-result").map(text),
	};
}

/** 等待会话结束运行，且已有 answers 条模型回答。 */
export async function waitIdle(node, session, answers = 0, conversation = ROOT_CONVERSATION) {
	const state = () =>
		node.server.host.root(
			async (root) => (await root.get(SessionControl, { session })).answer({ conversation, entries: 1 }, root),
			ctx,
		);
	await eventually(
		async () => {
			const before = await record(node, session, conversation);
			return { answers: before.answers, state: (await state()).state };
		},
		(now) => now.answers >= answers && now.state === "idle",
		60_000,
	);
	return record(node, session, conversation);
}

export const waitLetter = (node, id, state, timeoutMs = 60_000) =>
	eventually(
		async () => (await node.call("use", "list", { id })).letters[0],
		(letter) => letter?.state === state,
		timeoutMs,
	);

/** 主题在一台设备上绑定的会话。 */
export async function sessionOf(node, topic) {
	const { topics } = await eventually(
		() => node.call("manage", "status"),
		(status) => status.topics.some(({ id, session }) => id === topic && session),
	);
	return topics.find(({ id }) => id === topic).session;
}

/**
 * 在发起端完成一段讨论，由真人要求交接，返回信件和两端会话。
 * branch 在讨论归档后执行，可切换主对话并返回其编号，talk 是其间的回答。
 */
export async function begin({ a, b, homes }, { script = [advance, "已放行", STALE], name = "缓存方案", talk = [], branch } = {}) {
	const request = handoffCall({ key: "one", to: "laptop", title: name, text: LETTER });
	const project = await makeProject(a, name);
	const from = await workspaceSession(a, project, [DECISION, ...talk, request, "已发起交接", ...script], { name });
	await from.ask(QUESTION);
	await waitIdle(a, from.session, 1);
	// 先等讨论归档到对端，接手时不依赖两个通道的先后。
	await eventually(
		() => findArchived(b, "青松七号"),
		(found) => found.some(({ session }) => session === from.session),
	);
	const conversation = (await branch?.(from.session)) ?? ROOT_CONVERSATION;
	await say(a, from.session, "把这段讨论交给 laptop 继续", conversation);
	const { results } = await eventually(
		() => record(a, from.session, conversation),
		(now) => now.results.length > 0,
	);
	const id = /desk\/[\w-]{1,64}/.exec(results[0])?.[0];
	assert.ok(id, `发起交接失败：${results[0]}`);
	const { data } = await eventually(() => homes.snapshot().courier.find((item) => item.id === id));
	return { id, data, from, project, source: from.session, target: await sessionOf(b, data.topic) };
}

/** 该信在服务端确认的步骤，按顺序排列，不含收件回执。 */
export const stepsOf = (homes, id) =>
	homes
		.snapshot()
		.courier.map(({ data }) => data)
		.filter(({ kind, letter, action }) => kind === "step" && letter === id && action !== "received")
		.map(({ action }) => action);

/**
 * 用另一主题的普通信件确认两端各完成一轮投递。探针信在被测状态稳定后才发出，它触发提醒时，
 * 同一轮投递也已处理被测会话，因此之后的记录可以用来断言没有多余的唤醒，不必等待固定时长。
 */
export async function startProbe({ a, b }) {
	const probe = await workspaceSession(a, await makeProject(a, "探针"), ["就绪"], { name: "探针" });
	let round = 0;
	const send = async (from, session, to) => {
		const sent = await runCourierTool(from, session, "send", {
			key: `probe-${round}`,
			to: to.device,
			kind: "message",
			title: "探针",
			text: `探针 ${round}`,
		});
		assert.equal(sent.ok, true, sent.error);
		const target = await sessionOf(to, sent.value.topic);
		await eventually(
			async () => (await record(to, target)).entries,
			(entries) => {
				const card = entries.find((entry) => (drawnInput(entry)?.data ?? entry.data)?.id === sent.value.id);
				return card && entries.some(({ kind, id }) => kind === "pi.assistant" && id > card.id);
			},
		);
		await waitIdle(to, target);
		return target;
	};
	return {
		session: probe.session,
		/** 确认 b 完成一轮投递，返回 b 的探针会话。 */
		reach: () => {
			round++;
			return send(a, probe.session, b);
		},
		/** 确认两端各完成一轮投递。 */
		async settle() {
			const other = await this.reach();
			await send(b, other, a);
			return other;
		},
	};
}
