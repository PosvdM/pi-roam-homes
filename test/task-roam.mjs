import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { until, withTicks } from "@earendil-works/pi-roam/v1";
import { drawnInput, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { owner, ROOT_CONVERSATION, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { checkCapsule } from "../packages/courier/capsule.ts";
import { Cards, cardRef, Delivery } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { ctx, entriesOf, eventually, LEAVE_OUT, runCodeModeInSession, twoHomes } from "./homes-roam.mjs";

// 跨设备任务端到端测试需要原生子代理能力，仅保留 subagents，其余与测试无关的内置插件继续省略。
export const TASK_LEAVE_OUT = LEAVE_OUT.filter((name) => name !== "subagents");

/** 等待实例上的跨设备任务账本打开并完成首轮拉取，确认服务支持任务。 */
export function waitTaskReady(node, timeoutMs = 25000) {
	return eventually(
		() => node.call("manage", "taskAccess", {}),
		(value) => value.supported === true,
		timeoutMs,
	);
}

/** 启动启用了原生子代理的双机 Homes 隔离测试实例，并等待双端任务账本就绪。 */
export async function twoTaskHomes(t, options = {}) {
	const pair = await twoHomes(t, "courier", Inbox, { leaveOut: TASK_LEAVE_OUT, ...options });
	await Promise.all([waitTaskReady(pair.a), waitTaskReady(pair.b)]);
	return pair;
}

/** 在指定设备上开启按任务分信与新来信提醒，满足跨设备任务前置条件。 */
export function enableTaskRoute(node) {
	return node.call("manage", "route", { topics: true, session: "", notify: true });
}

/** 由所有者读取当前版本并更新对指定对端设备的任务权限预设。 */
export async function setPeerPolicy(node, peer, { send, receive }) {
	const access = await node.call("manage", "taskAccess", {});
	const current = access.peers.find((item) => item.peer === peer);
	const revision = current?.revision ?? "";
	return node.call("manage", "taskPolicy", { peer, send, receive, revision });
}

/** 等待本机观测到对指定对端的任务能力状态满足条件。 */
export async function waitTaskPeer(node, peer, check, timeoutMs = 25000) {
	const access = await eventually(
		() => node.call("manage", "taskAccess", {}),
		(value) => {
			const row = value.peers.find((item) => item.peer === peer);
			return row !== undefined && check(row, value);
		},
		timeoutMs,
	);
	return access.peers.find((item) => item.peer === peer);
}

/** 开启双端路由与指定方向的跨设备任务授权，并等待双端完成能力同步。 */
export async function enableTaskPair(a, b, { aToB = true, bToA = false } = {}) {
	await enableTaskRoute(a);
	await enableTaskRoute(b);
	await setPeerPolicy(a, b.device, { send: aToB, receive: bToA });
	await setPeerPolicy(b, a.device, { send: bToA, receive: aToB });
	await waitTaskPeer(
		a,
		b.device,
		(row, access) => access.supported && access.enabled && row.canSend === aToB && row.canReceive === bToA,
	);
	await waitTaskPeer(
		b,
		a.device,
		(row, access) => access.supported && access.enabled && row.canSend === bToA && row.canReceive === aToB,
	);
}

/** 切换实例根工作区中的原生子代理开关。 */
export async function setSubagentsEnabled(node, enabled) {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const place = await eventually(async () =>
		(await store.placesIn(store.pi, ctx)).find((item) => item.kind === SubagentToolsKind.name),
	);
	const client = await node.server.client(by, ctx);
	await client.root(async (root) => {
		const thing = await root.get(SubagentToolsKind.contract, { workspace: store.pi, thing: place.thing });
		await withTicks(thing, "edit").set({ enabled }, root);
	}, ctx);
}

function courierToolCode(method, args) {
	return `try { return { ok: true, value: await tools.posvdm__courier__inbox__${method}(${JSON.stringify(args)}) }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }`;
}

function parseJsonResult(result) {
	const text = result?.text ?? "";
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (result?.isError || start < 0 || end < start) return { ok: false, error: text };
	try {
		return JSON.parse(text.slice(start, end + 1));
	} catch {
		return { ok: false, error: text };
	}
}

/** 通过指定会话的真实工作进程与 Code Mode 调用信使工具。 */
export async function runCourierTool(node, session, method, args, prompt = "执行信使工具") {
	return parseJsonResult(await runCodeModeInSession(node, session, courierToolCode(method, args), prompt));
}

/** 以所有者或指定客户端身份调用服务端只读 Cards.get。 */
export async function readCard(node, session, ref, client) {
	const active = client ?? (await node.server.client(await owner(node.server, ctx), ctx));
	return active.root(async (root) => (await root.get(Cards, { session })).get(ref, root), ctx);
}

/** 被动等待指定会话可读到的任务卡片进入目标状态之一，不触发任何模型轮次。 */
export async function waitTaskState(node, session, id, states, timeoutMs = 25000) {
	const target = new Set(Array.isArray(states) ? states : [states]);
	const card = await eventually(
		() => readCard(node, session, { kind: "task", id }),
		(value) => value?.kind === "task" && target.has(value.task.state),
		timeoutMs,
	);
	return card.task;
}

/** 从条目列表中提取所有信使 Delivery 条目及其 CardRef 与来源作者。 */
export function findDeliveryEntries(entries, { kind, id } = {}) {
	const found = [];
	for (const entry of entries) {
		if (entry?.kind !== Delivery.kind) continue;
		const drawn = drawnInput(entry);
		const ref = cardRef(drawn?.data) ?? cardRef(entry.data);
		if (!ref) continue;
		if (kind !== undefined && ref.kind !== kind) continue;
		if (id !== undefined && ref.id !== id) continue;
		found.push({
			entry,
			ref,
			author: drawn?.author ?? inputAuthor(entry),
			drawn,
		});
	}
	return found;
}

/** 从会话条目中提取 Code Mode 嵌套调用里由 cardSubject 写入的 CardRef。 */
export function findToolCardRefs(entries, toolName) {
	const refs = [];
	for (const entry of entries) {
		if (entry?.kind !== "pi.tool-result") continue;
		const calls = entry.model?.[0]?.details?.calls;
		if (!Array.isArray(calls)) continue;
		for (const call of calls) {
			if (toolName !== undefined && call?.name !== toolName) continue;
			const ref = cardRef(call?.subject);
			if (ref) refs.push({ call, ref, entry });
		}
	}
	return refs;
}

/** 提取条目给模型看的纯文本内容，用于核对是否混入非预期正文。 */
export function entryModelText(entry) {
	const parts = [];
	for (const msg of entry?.model ?? []) {
		if (typeof msg?.content === "string") {
			parts.push(msg.content);
			continue;
		}
		if (!Array.isArray(msg?.content)) continue;
		for (const block of msg.content) {
			if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		}
	}
	return parts.join("\n");
}

/** 提取对话条目中的所有工具执行结果文本与错误标记。 */
export function toolResultsOf(entries) {
	return entries
		.filter((entry) => entry?.kind === "pi.tool-result")
		.map((entry) => {
			const msg = entry.model?.[0];
			const parts = Array.isArray(msg?.content) ? msg.content : [];
			return {
				toolName: msg?.toolName,
				isError: Boolean(msg?.isError),
				text: parts
					.filter((part) => part?.type === "text" && typeof part.text === "string")
					.map((part) => part.text)
					.join("\n"),
			};
		});
}

/** 读取指定会话的 AgentKind 状态，包括子代理列表和各对话工具白名单。 */
export async function inspectAgent(node, session) {
	const by = await owner(node.server, ctx);
	const store = await thingsStore(node.server.host, ctx);
	const agentPlace = (await store.placesIn(session, ctx)).find((item) => item.kind === AgentKind.name);
	assert.ok(agentPlace, `会话 ${session} 缺少 Agent 对象`);
	const client = await node.server.client(by, ctx);
	return client.root(async (root) => {
		const agent = await root.get(AgentKind.contract, { workspace: session, thing: agentPlace.thing });
		await Promise.all([until(agent.main, () => true, root), until(agent.model, () => true, root)]);
		const watched = await Promise.all([
			agent.conversations.watch(root),
			agent.subagents.watch(root),
			agent.archivedSubagents.watch(root),
			agent.settings.watch(root),
		]);
		try {
			return {
				main: agent.main.value,
				model: agent.model.value,
				conversations: watched[0].value.rows,
				subagents: watched[1].value.rows,
				archivedSubagents: watched[2].value.rows,
				settings: watched[3].value.rows,
			};
		} finally {
			await Promise.all(watched.map((each) => each.stop()));
		}
	}, ctx);
}

/** 在接收端按 Cards.get 精确定位与任务绑定的专用私人容器会话，并确认不存在多个绑定会话。 */
export async function findTaskCapsule(node, taskId, { exclude = new Set(), timeoutMs = 25000 } = {}) {
	return eventually(
		async () => {
			const store = await thingsStore(node.server.host, ctx);
			const children = await store.children(store.pi, ctx);
			const matches = [];
			for (const ws of children) {
				if (ws.kind !== SessionWorkspace.name || ws.archivedAt !== 0 || exclude.has(ws.workspace)) continue;
				const card = await readCard(node, ws.workspace, { kind: "task", id: taskId });
				if (card?.kind === "task" && card.task.id === taskId) matches.push({ workspace: ws, card });
			}
			assert.ok(matches.length <= 1, `任务 ${taskId} 绑定了多个接收容器：${matches.map((m) => m.workspace.workspace).join(", ")}`);
			return matches[0];
		},
		(found) => found !== undefined,
		timeoutMs,
	);
}

/** 列出节点上全部会话工作区（含已归档），用于核对未建立或遗留意外容器。 */
export async function listAllSessions(node) {
	const store = await thingsStore(node.server.host, ctx);
	const children = await store.children(store.pi, ctx);
	return children.filter((ws) => ws.kind === SessionWorkspace.name);
}

/** 列出节点上全部未归档的会话工作区，用于核对未建立意外容器。 */
export async function listLiveSessions(node) {
	return (await listAllSessions(node)).filter((ws) => ws.archivedAt === 0);
}

/**
 * 启动本地回环 HTTP/WS 中继，透明转发流量至目标 Homes 服务。
 * 可按需在 POST /v1/tasks 到达真实服务端前后挂载钩子，用于确定性构造在途撤销与确认后重启场景。
 */
export async function startTaskRelay(t, getTargetUrl, hooks = {}) {
	const sockets = new Set();
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", async () => {
			try {
				const raw = Buffer.concat(chunks);
				let parsed;
				if (req.method === "POST" && req.url === "/v1/tasks" && raw.length > 0) {
					try {
						parsed = JSON.parse(raw.toString("utf8"));
					} catch {
						parsed = undefined;
					}
				}
				if (parsed !== undefined && hooks.beforeTaskPost) {
					const intercept = await hooks.beforeTaskPost(parsed, req);
					if (intercept) {
						res.writeHead(intercept.status ?? 503, intercept.headers ?? { "content-type": "text/plain" });
						res.end(intercept.body ?? "relay blocked");
						return;
					}
				}
				const target = new URL(getTargetUrl());
				const upstream = httpRequest(
					{
						hostname: target.hostname,
						port: target.port,
						method: req.method,
						path: req.url,
						headers: { ...req.headers, host: target.host },
					},
					(upRes) => {
						const replyChunks = [];
						upRes.on("data", (chunk) => replyChunks.push(chunk));
						upRes.on("end", async () => {
							const reply = Buffer.concat(replyChunks);
							if (parsed !== undefined && hooks.afterTaskPost) {
								await hooks.afterTaskPost(parsed, { status: upRes.statusCode ?? 0, body: reply.toString("utf8") });
							}
							res.writeHead(upRes.statusCode ?? 502, upRes.headers);
							res.end(reply);
						});
					},
				);
				upstream.on("error", () => {
					if (!res.headersSent) res.writeHead(502);
					res.end();
				});
				upstream.end(raw);
			} catch {
				if (!res.headersSent) res.writeHead(500);
				res.end();
			}
		});
	});
	server.on("upgrade", (req, socket, head) => {
		const target = new URL(getTargetUrl());
		const upstream = netConnect(Number(target.port), target.hostname, () => {
			const headerLines = [];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				const name = req.rawHeaders[i];
				const value = name.toLowerCase() === "host" ? target.host : req.rawHeaders[i + 1];
				headerLines.push(`${name}: ${value}`);
			}
			upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headerLines.join("\r\n")}\r\n\r\n`);
			if (head.length > 0) upstream.write(head);
			socket.pipe(upstream);
			upstream.pipe(socket);
		});
		sockets.add(socket);
		sockets.add(upstream);
		const closeBoth = () => {
			sockets.delete(socket);
			sockets.delete(upstream);
			socket.destroy();
			upstream.destroy();
		};
		socket.on("error", closeBoth);
		upstream.on("error", closeBoth);
		socket.on("close", closeBoth);
		upstream.on("close", closeBoth);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const url = `http://127.0.0.1:${address.port}`;
	t.after(async () => {
		for (const s of sockets) s.destroy();
		await new Promise((resolve) => server.close(() => resolve()));
	});
	return { url };
}

/** 断言接收端专用容器满足隔离约束、主对话仅静默展示卡片且执行子代理工具集为空。 */
export async function assertCapsuleIsolated(node, capsuleSession, taskId) {
	const ok = await node.server.host.root((root) => checkCapsule(root, capsuleSession), ctx);
	assert.equal(ok, true, `接收容器 ${capsuleSession} 未通过 checkCapsule 隔离核验`);

	const store = await thingsStore(node.server.host, ctx);
	const ws = await store.workspace(capsuleSession, ctx);
	assert.ok(ws, `找不到接收容器工作区 ${capsuleSession}`);
	assert.equal(ws.private, true, "接收容器必须是私人会话");
	assert.equal(ws.showsThings, false, "接收容器必须关闭显示上级内容");
	assert.equal(ws.archivedAt, 0, "接收容器不应处于已归档状态");

	const rootEntries = await entriesOf(node, capsuleSession, ROOT_CONVERSATION, 100);
	const deliveries = findDeliveryEntries(rootEntries, { kind: "task", id: taskId });
	assert.ok(deliveries.length >= 1, "接收容器主对话必须展示带 CardRef 的任务卡片条目");
	assert.equal(
		rootEntries.some((entry) => entry.kind === "pi.assistant"),
		false,
		"接收容器主对话只能静默展示卡片，不得唤醒主代理",
	);

	const agent = await inspectAgent(node, capsuleSession);
	const units = agent.settings.filter((item) => item.conversation !== ROOT_CONVERSATION);
	assert.equal(units.length, 1, `接收容器应恰好包含 1 个执行子代理，实际为 ${units.length}`);
	const setting = units[0];
	assert.deepEqual(setting.tools, [], "接收容器子代理必须强制使用空工具白名单 []");
	const subagent = [...agent.subagents, ...agent.archivedSubagents].find((item) => item.conversation === setting.conversation);
	assert.ok(subagent, "接收容器执行子代理必须已登记在 AgentKind 中");

	const subEntries = await entriesOf(node, capsuleSession, subagent.conversation, 100);
	const inputAuthors = subEntries.map((entry) => inputAuthor(entry)).filter(Boolean);
	assert.ok(inputAuthors.length >= 1, "接收容器子代理必须收到真实输入条目");
	for (const author of inputAuthors) {
		assert.equal(author.kind, "plugin", `接收容器子代理输入作者必须是 plugin，实际为 ${JSON.stringify(author)}`);
		assert.notEqual(author.kind, "person", "接收容器子代理输入不得冒充真人");
	}

	return { ws, rootEntries, agent, subagent, subEntries };
}

/** 断言子代理记录中指定工具调用被运行时拦截，从未真正执行。 */
export function assertToolsUnavailable(subEntries, toolNames) {
	const results = toolResultsOf(subEntries);
	for (const name of toolNames) {
		const matched = results.find(
			(item) => item.toolName === name && item.isError && item.text.includes(name) && /not available/i.test(item.text),
		);
		assert.ok(matched, `预期工具 ${name} 被拒绝并返回不可用错误，实际结果：${JSON.stringify(results)}`);
	}
}
