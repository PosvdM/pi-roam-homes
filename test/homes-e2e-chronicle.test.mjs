import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { uuidv7 } from "@earendil-works/pi-roam/v1";
import { Archive } from "../packages/chronicle/contract.ts";
import { archiveTime, homesPaths } from "../packages/core/homes.ts";
import { renderBackup } from "../services/homes/backup.mjs";
import { ctx, eventually, sessionWorker, startHomesServer, twoHomes } from "./homes-roam.mjs";

const find = async (node, query) => (await node.call("query", "search", { query })).messages;

async function waitSweep(node) {
	return eventually(
		() => node.call("manage", "status"),
		(overview) => !overview.progress.running,
	);
}

async function agentSearch(harness, query) {
	harness.respond([
		reply(
			[fauxToolCall("codemode", { code: `return await tools.posvdm__chronicle__archive__search(${JSON.stringify({ query })})` })],
			{ stopReason: "toolUse" },
		),
		reply("完成"),
	]);
	await harness.ask("查档案", ctx);
	return harness.results().at(-1);
}

async function agentRead(harness, args) {
	harness.respond([
		reply([fauxToolCall("codemode", { code: `return await tools.posvdm__chronicle__archive__read(${JSON.stringify(args)})` })], {
			stopReason: "toolUse",
		}),
		reply("完成"),
	]);
	await harness.ask("读上下文", ctx);
	return harness.results().at(-1);
}

/** 提取 Markdown 文件中的所有站内相对链接并规范化为相对于备份根目录的路径。 */
function linkedPaths(fromPath, markdown) {
	const results = [];
	const dir = posix.dirname(fromPath);
	for (const match of markdown.matchAll(/\[[^\]]*\]\((?:<([^>#]+)(?:#[^>]*)?>|([^)#\s]+)(?:#[^)\s]*)?)\)/g)) {
		const raw = match[1] ?? match[2];
		if (!raw || /^[a-z]+:/i.test(raw)) continue;
		let decoded = raw;
		try {
			decoded = decodeURIComponent(raw);
		} catch {}
		const resolved = decoded.startsWith("/") ? posix.normalize(decoded.slice(1)) : posix.normalize(posix.join(dir, decoded));
		results.push(resolved);
	}
	return results;
}

async function postHomes(url, path, token, submission, checkpoint = "0") {
	const response = await fetch(`${url}${path}`, {
		method: "POST",
		redirect: "error",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"x-homes-checkpoint": checkpoint,
		},
		body: JSON.stringify(submission),
	});
	const text = await response.text();
	assert.equal(response.status, 200, `POST ${path} 失败：${response.status} ${text}`);
	assert.equal(response.headers.get("x-homes-checkpoint"), checkpoint, `POST ${path} 应原样回传 X-Homes-Checkpoint`);
	return JSON.parse(text);
}

test("Homes 双实例原文归档、跨设备检索、服务重启断线重连、禁录与备份可见原文", async (t) => {
	const { a, b, homes, tokens } = await twoHomes(t, "chronicle", Archive);

	// 1. 默认关闭，状态包含 transport 与在线设备列表。
	const initialA = await a.call("manage", "status");
	const initialB = await b.call("manage", "status");
	assert.equal(initialA.transport, "homes");
	assert.equal(initialB.transport, "homes");
	assert.deepEqual(initialA.defaults, { archive: false, read: false });
	assert.deepEqual(initialB.defaults, { archive: false, read: false });
	assert.equal(initialA.devices?.[0]?.device, "desk");
	assert.equal(initialB.devices?.[0]?.device, "laptop");

	const fakeSecret = "ghp_fake0123456789abcdef0123456789";
	const keep = await sessionWorker(a, ["实测助手回复柏木", "敏感过滤对照回复", "断线期间星云回复", "重连实时同步回复"]);
	const dropped = await sessionWorker(a, ["禁录会话回复黄叶", "禁录后新增回复"]);

	await keep.ask("实测归档原文青松");
	await keep.ask(`测试凭据过滤 ${fakeSecret}`);
	await dropped.ask("禁录会话原文红叶");

	assert.deepEqual(await find(a, "实测归档原文青松"), []);
	assert.deepEqual(await find(b, "实测归档原文青松"), []);

	// 2. 开启 desk 全局归档与 laptop 全局检索，验证原文跨设备同步、上下文读取与凭据过滤。
	await a.call("manage", "defaults", { archive: true, read: false });
	await b.call("manage", "defaults", { archive: false, read: true });
	await waitSweep(a);

	const synced = await eventually(
		() => find(b, "实测归档原文青松"),
		(rows) => rows.length === 1,
	);
	assert.equal(synced[0].device, "desk");
	assert.equal(synced[0].session, keep.session);
	await eventually(
		() => find(b, "敏感过滤对照回复"),
		(rows) => rows.length === 1,
	);
	await eventually(
		() => find(b, "禁录会话原文红叶"),
		(rows) => rows.length === 1,
	);

	// 含敏感凭据的消息在本地过滤，既不入库也不同步到对端。
	assert.deepEqual(await find(a, fakeSecret), []);
	assert.deepEqual(await find(b, fakeSecret), []);
	assert.ok((await a.call("manage", "status")).filtered >= 1);

	const readerB = await b.harness();
	const searched = await agentSearch(readerB, "实测归档原文青松");
	assert.equal(searched.isError, false, searched.text);
	assert.match(searched.text, /实测归档原文青松/);

	const around = await agentRead(readerB, {
		device: synced[0].device,
		session: synced[0].session,
		conversation: synced[0].conversation,
		entry: synced[0].entry,
		radius: 1,
	});
	assert.equal(around.isError, false, around.text);
	assert.match(around.text, /实测助手回复柏木/);

	// 3. Homes 服务重启与断线重连：停机期间离线入队，同端口重启后自动补发并恢复实时推送。
	await eventually(
		async () => ({ a: await a.call("manage", "status"), b: await b.call("manage", "status") }),
		({ a: sa, b: sb }) => sa.pending === 0 && sa.status === "ready" && sb.pending === 0 && sb.status === "ready",
	);
	await homes.stop();

	await keep.ask("断线期间星云原文");
	await eventually(
		async () => ({
			local: await find(a, "断线期间星云原文"),
			status: await a.call("manage", "status"),
		}),
		({ local, status }) => local.length === 1 && status.pending > 0,
	);
	assert.deepEqual(await find(b, "断线期间星云原文"), []);

	await homes.restart();

	// 重启后无需手动同步，等待断线退避重连、队列补发及对端续读完成。
	await eventually(
		() => a.call("manage", "status"),
		(s) => s.pending === 0 && s.status === "ready",
		40000,
	);
	await eventually(
		() => find(b, "断线期间星云原文"),
		(rows) => rows.length === 1,
		40000,
	);
	await eventually(
		() => find(b, "断线期间星云回复"),
		(rows) => rows.length === 1,
	);

	// 重连恢复后继续产生的新消息应实时推送到对端。
	await keep.ask("重连实时同步晨风");
	await eventually(
		() => find(b, "重连实时同步晨风"),
		(rows) => rows.length === 1,
	);

	// 4. 禁录：两端立即移除并同步生效，重开归档与重扫均不复活历史。
	await a.call("manage", "forget", { session: dropped.session });
	assert.deepEqual(await find(a, "禁录会话原文红叶"), []);
	await eventually(
		() => find(b, "禁录会话原文红叶"),
		(rows) => rows.length === 0,
	);
	const afterForgetAgent = await agentSearch(readerB, "禁录会话原文红叶");
	assert.equal(afterForgetAgent.isError, false, afterForgetAgent.text);
	assert.doesNotMatch(afterForgetAgent.text, /禁录会话原文红叶/);

	await dropped.ask("禁录后新增流星");
	await a.call("manage", "defaults", { archive: false, read: false });
	await waitSweep(a);
	await a.call("manage", "defaults", { archive: true, read: false });
	await waitSweep(a);
	await a.call("manage", "rescan", {});
	await waitSweep(a);
	await eventually(
		() => a.call("manage", "status"),
		(s) => s.pending === 0 && s.status === "ready",
	);
	assert.deepEqual(await find(a, "禁录会话原文红叶"), []);
	assert.deepEqual(await find(a, "禁录后新增流星"), []);
	assert.deepEqual(await find(b, "禁录后新增流星"), []);

	// 5. 校验真实快照与备份：保留原文，过滤禁录页，且凭据不出现在快照或备份中。
	const snapshot = homes.snapshot();
	assert.equal(
		snapshot.chronicle.some((u) => u.data.kind === "forget" && u.data.session === dropped.session),
		true,
		"快照应保留禁录标记",
	);
	assert.equal(
		snapshot.chronicle.some((u) => u.data.kind === "page" && u.data.session === dropped.session),
		false,
		"快照不应保留禁录会话的消息页",
	);

	const rawSnapshot = JSON.stringify(snapshot);
	for (const forbiddenText of [tokens.desk, tokens.laptop, fakeSecret, "禁录会话原文红叶", "禁录后新增流星"]) {
		assert.equal(rawSnapshot.includes(forbiddenText), false, `快照泄露敏感或禁录内容：${forbiddenText}`);
	}

	const files = renderBackup(snapshot);
	assert.ok(files instanceof Map && files.size > 0);
	const allBackupText = [...files.entries()].map(([path, content]) => `${path}\n${content}`).join("\n");
	for (const forbiddenText of [tokens.desk, tokens.laptop, fakeSecret, "禁录会话原文红叶", "禁录后新增流星"]) {
		assert.equal(allBackupText.includes(forbiddenText), false, `备份泄露敏感或禁录内容：${forbiddenText}`);
	}

	const expectedDay = archiveTime(synced[0].at).day;
	const dayPrefix = `${expectedDay}/desk/`;
	const deskFiles = [...files.entries()].filter(([path]) => path.startsWith(dayPrefix) && path.endsWith(".md"));
	assert.ok(deskFiles.length >= 1, `缺少当日备份目录 ${dayPrefix}`);
	const deskContent = deskFiles.map(([, content]) => content).join("\n");
	assert.match(deskContent, /实测归档原文青松/);
	assert.match(deskContent, /实测助手回复柏木/);
	assert.match(deskContent, /断线期间星云原文/);
	assert.match(deskContent, /重连实时同步晨风/);
});

test("Homes 跨北京时间日期归档与信件备份：按北京时间拆日、前后日互链、日目录与凭据隔离", async (t) => {
	const homes = await startHomesServer(t);
	const deskToken = homes.register("desk");
	const laptopToken = homes.register("laptop");

	// 两个时间戳在 UTC 属于同一天（2026-06-01），在北京时间跨越零点（06/01 23:59:59 与 06/02 00:00:01）。
	const day1At = Date.UTC(2026, 5, 1, 15, 59, 59);
	const day2At = Date.UTC(2026, 5, 1, 16, 0, 1);
	assert.equal(archiveTime(day1At).day, "2026/06/01");
	assert.equal(archiveTime(day2At).day, "2026/06/02");

	const crossSession = uuidv7();
	const droppedSession = uuidv7();
	const topicId = `desk/${uuidv7()}`;

	await postHomes(homes.url, homesPaths.chronicle, deskToken, {
		key: "cross-day-page-1",
		data: {
			kind: "page",
			session: crossSession,
			conversation: "root",
			title: "跨日排查记录",
			messages: [
				{ entry: 1, at: day1At, role: "user", text: "跨日前夜提问：星辰一号" },
				{ entry: 2, at: day1At + 500, role: "assistant", text: "跨日前夜回复：星辰二号" },
				{ entry: 3, at: day2At, role: "user", text: "跨日凌晨追问：晨曦一号" },
				{ entry: 4, at: day2At + 500, role: "assistant", text: "跨日凌晨回复：晨曦二号" },
			],
		},
	});

	await postHomes(homes.url, homesPaths.chronicle, deskToken, {
		key: "dropped-page-1",
		data: {
			kind: "page",
			session: droppedSession,
			conversation: "root",
			title: "待禁录会话",
			messages: [{ entry: 1, at: day1At, role: "user", text: "快照与备份不可见禁录文" }],
		},
	});
	await postHomes(homes.url, homesPaths.chronicle, deskToken, {
		key: "dropped-forget-1",
		data: { kind: "forget", session: droppedSession },
	});

	const mailReceipt = await postHomes(homes.url, homesPaths.courier, deskToken, {
		key: "mail-day1",
		data: {
			kind: "help",
			at: day1At,
			to: "laptop",
			topic: topicId,
			title: "跨日交接任务",
			text: "跨日信件正文：昨夜交接清单",
		},
	});
	await postHomes(homes.url, homesPaths.courier, laptopToken, {
		key: "mail-day2-reply",
		data: {
			kind: "step",
			at: day2At,
			to: "desk",
			letter: mailReceipt.id,
			parent: mailReceipt.id,
			action: "reply",
			text: "跨日回信正文：今晨确认收妥",
		},
	});

	const snapshot = homes.snapshot();
	assert.equal(
		snapshot.chronicle.some((u) => u.data.kind === "forget" && u.data.session === droppedSession),
		true,
	);
	assert.equal(
		snapshot.chronicle.some((u) => u.data.kind === "page" && u.data.session === droppedSession),
		false,
	);
	const rawSnapshot = JSON.stringify(snapshot);
	for (const forbiddenText of [deskToken, laptopToken, "快照与备份不可见禁录文"]) {
		assert.equal(rawSnapshot.includes(forbiddenText), false, `快照不应包含：${forbiddenText}`);
	}

	const files = renderBackup(snapshot);
	assert.ok(files instanceof Map && files.size > 0);
	const allBackup = [...files.entries()].map(([path, content]) => `${path}\n${content}`).join("\n");
	for (const forbiddenText of [deskToken, laptopToken, "快照与备份不可见禁录文"]) {
		assert.equal(allBackup.includes(forbiddenText), false, `备份不应包含：${forbiddenText}`);
	}

	// 1. 同一会话按北京时间拆到两天目录，且各自只含当天原文。
	const day1Entries = [...files.entries()].filter(
		([path, content]) => /^2026\/06\/01\/desk\/.+\.md$/.test(path) && content.includes("跨日前夜提问：星辰一号"),
	);
	const day2Entries = [...files.entries()].filter(
		([path, content]) => /^2026\/06\/02\/desk\/.+\.md$/.test(path) && content.includes("跨日凌晨追问：晨曦一号"),
	);
	assert.equal(day1Entries.length, 1, "北京时间 2026/06/01 应生成该会话当日原文文件");
	assert.equal(day2Entries.length, 1, "北京时间 2026/06/02 应生成该会话次日原文文件");

	const [day1Path, day1Content] = day1Entries[0];
	const [day2Path, day2Content] = day2Entries[0];
	assert.match(day1Content, /跨日前夜回复：星辰二号/);
	assert.doesNotMatch(day1Content, /跨日凌晨追问：晨曦一号/);
	assert.match(day2Content, /跨日凌晨回复：晨曦二号/);
	assert.doesNotMatch(day2Content, /跨日前夜提问：星辰一号/);

	// 2. 前后两天原文文件应包含相互跳转的 Markdown 链接。
	assert.ok(linkedPaths(day1Path, day1Content).includes(day2Path), `前一天文件应链接到次日文件：${day1Path} -> ${day2Path}`);
	assert.ok(linkedPaths(day2Path, day2Content).includes(day1Path), `次日文件应链接回前一天文件：${day2Path} -> ${day1Path}`);

	// 3. 日 README.md 含设备、标题链接、消息数与通信信息。
	const readme1 = files.get("2026/06/01/README.md");
	const readme2 = files.get("2026/06/02/README.md");
	assert.ok(readme1, "缺少 2026/06/01/README.md");
	assert.ok(readme2, "缺少 2026/06/02/README.md");
	assert.match(readme1, /desk/);
	assert.match(readme1, /跨日排查记录/);
	assert.match(readme1, /\b2\b|2\s*条/);
	assert.ok(linkedPaths("2026/06/01/README.md", readme1).includes(day1Path), "2026/06/01/README.md 应链接当日会话文件");
	assert.match(readme2, /desk/);
	assert.match(readme2, /跨日排查记录/);
	assert.match(readme2, /\b2\b|2\s*条/);
	assert.ok(linkedPaths("2026/06/02/README.md", readme2).includes(day2Path), "2026/06/02/README.md 应链接次日会话文件");

	// 4. 信件位于 YYYY/MM/DD/letters/ 且可见原信与回复原文。
	const day1Letters = [...files.entries()].filter(([path]) => /^2026\/06\/01\/letters\/.+\.md$/.test(path));
	const allLetters = [...files.entries()].filter(([path]) => /^2026\/06\/0[12]\/letters\/.+\.md$/.test(path));
	assert.ok(day1Letters.length >= 1, "缺少 2026/06/01/letters/ 信件文件");
	assert.match(day1Letters.map(([, content]) => content).join("\n"), /跨日信件正文：昨夜交接清单/);
	assert.match(allLetters.map(([, content]) => content).join("\n"), /跨日回信正文：今晨确认收妥/);
	assert.ok(
		day1Letters.some(([path]) => linkedPaths("2026/06/01/README.md", readme1).includes(path)) ||
			/跨日交接任务|letters\//.test(readme1),
		"2026/06/01/README.md 应包含当日通信记录或链接",
	);
});
