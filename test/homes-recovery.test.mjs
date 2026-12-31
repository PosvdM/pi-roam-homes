import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, revokeDevice, startHomes } from "../services/homes/server.mjs";

const ANCHOR_HEX = /^[0-9a-f]{32}$/;
const sessionId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function pageSubmission(session, entry, text, key = `p-${session.slice(-4)}-${entry}`) {
	return {
		key,
		data: {
			kind: "page",
			session,
			conversation: "root",
			messages: [{ entry, at: 1_700_000_000_000 + entry * 1000, role: "user", text }],
		},
	};
}

function forgetSubmission(session, key = `forget-${session}`) {
	return {
		key,
		data: { kind: "forget", session },
	};
}

function mailSubmission(to, key, text) {
	return {
		key,
		data: {
			kind: "help",
			at: 1_700_000_000_000,
			to,
			text,
		},
	};
}

function wrongAnchor(anchor) {
	const first = anchor.startsWith("0") ? "1" : "0";
	return `${first}${"0".repeat(31)}`;
}

function snapshotServerDb(srvDir, backupPath) {
	const db = new DatabaseSync(join(srvDir, "homes-server.sqlite"));
	try {
		db.exec(`VACUUM INTO '${backupPath.replaceAll("\\", "/").replaceAll("'", "''")}'`);
	} finally {
		db.close();
	}
}

function restoreServerDb(srvDir, backupPath) {
	for (const suffix of ["", "-wal", "-shm"]) {
		rmSync(join(srvDir, `homes-server.sqlite${suffix}`), { force: true });
	}
	copyFileSync(backupPath, join(srvDir, "homes-server.sqlite"));
}

function assertNoSecrets(text, secrets) {
	for (const secret of secrets) {
		assert.equal(text.includes(secret), false, "错误提示或日志不应包含设备令牌");
	}
}

async function createHomesFixture(t) {
	const root = await mkdtemp(join(tmpdir(), "homes-recovery-"));
	const srvDir = join(root, "server");
	const backupPath = join(root, "backup.sqlite");
	mkdirSync(srvDir, { recursive: true });
	const tokens = {
		desk: registerDevice(srvDir, "desk"),
		laptop: registerDevice(srvDir, "laptop"),
	};
	let server = await startHomes({ dir: srvDir, port: 0 });
	const port = Number(new URL(server.url).port);
	const baseUrl = server.url;
	const opened = new Set();

	const fixture = {
		root,
		srvDir,
		backupPath,
		tokens,
		get url() {
			return server?.url ?? baseUrl;
		},
		deviceDir(device) {
			const dir = join(root, device);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		async openClient(device, channel = "chronicle", { url = fixture.url, token = tokens[device], configure = true } = {}) {
			const dir = fixture.deviceDir(device);
			if (configure) configureHub(dir, { url, device, token });
			const hub = openHub(channel, dir);
			assert.ok(hub, `未能打开 ${device} 的 Hub`);
			opened.add(hub);
			const replayed = [];
			const live = [];
			const seen = new Map();
			let replaying = true;
			await hub.start((update) => {
				seen.set(update.id, update);
				if (replaying) replayed.push(update);
				else live.push(update);
			});
			replaying = false;
			return {
				hub,
				dir,
				replayed,
				live,
				seen,
				async close() {
					opened.delete(hub);
					await hub.close();
				},
			};
		},
		backup() {
			snapshotServerDb(srvDir, backupPath);
		},
		async restoreAndRestart() {
			if (server) {
				const closing = server;
				server = undefined;
				await closing.close();
				// 等待旧连接池收到关闭通知，避免同端口重启后首个请求复用到失效的 keep-alive 套接字。
				await wait(100);
			}
			restoreServerDb(srvDir, backupPath);
			server = await startHomes({ dir: srvDir, port });
		},
	};

	t.after(async () => {
		for (const hub of [...opened]) {
			await hub.close().catch(() => {});
		}
		opened.clear();
		if (server) {
			const closing = server;
			server = undefined;
			await closing.close().catch(() => {});
		}
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	return fixture;
}

/** 创建仅转发 HTTP 请求的回环代理（默认两向透传授权与水位头），可按需注入非协议响应或抹除/篡改水位头。 */
async function createHttpProxy(t, targetUrl) {
	let fault;
	let rewrite;
	const seenRequests = [];
	const proxy = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = Buffer.concat(chunks);
		seenRequests.push({
			method: req.method,
			url: req.url,
			checkpoint: req.headers["x-homes-checkpoint"],
		});
		const injected = fault?.(req, body);
		if (injected) {
			res.writeHead(injected.status, injected.headers ?? { "content-type": "text/html; charset=utf-8" });
			res.end(injected.body ?? "");
			return;
		}
		const headers = {};
		for (const name of ["authorization", "content-type", "x-homes-checkpoint"]) {
			if (req.headers[name] !== undefined) headers[name] = req.headers[name];
		}
		if (body.length > 0) headers["content-length"] = String(body.length);
		rewrite?.onRequest?.(req, headers);
		const upstream = httpRequest(`${targetUrl}${req.url}`, { method: req.method, headers }, (upRes) => {
			const resHeaders = { ...upRes.headers };
			rewrite?.onResponse?.(req, upRes, resHeaders);
			res.writeHead(upRes.statusCode ?? 502, resHeaders);
			upRes.pipe(res);
		});
		upstream.on("error", () => {
			if (!res.headersSent) res.writeHead(502);
			res.end();
		});
		upstream.end(body);
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const { port } = proxy.address();
	t.after(
		() =>
			new Promise((resolve) => {
				proxy.closeAllConnections();
				proxy.close(() => resolve());
			}),
	);
	return {
		url: `http://127.0.0.1:${port}`,
		seenRequests,
		setFault(fn) {
			fault = fn;
		},
		setRewrite(hooks) {
			rewrite = hooks;
		},
	};
}

async function rawRequest(url, path, { method = "GET", token, checkpoint, body } = {}) {
	const headers = {};
	if (token) headers.authorization = `Bearer ${token}`;
	if (checkpoint) headers["x-homes-checkpoint"] = checkpoint;
	if (body !== undefined) headers["content-type"] = "application/json";
	const response = await fetch(`${url}${path}`, {
		method,
		redirect: "manual",
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: response.status, headers: response.headers, text, json };
}

test("Homes 旧库恢复（离线对端补发超过旧 seq）：检出分叉、保留队列、跨重启与换令牌不解封且不复活禁录", async (t) => {
	const fx = await createHomesFixture(t);
	const secrets = [fx.tokens.desk, fx.tokens.laptop];
	const s1 = sessionId(1);
	const s2 = sessionId(2);
	const s3 = sessionId(3);
	const s4 = sessionId(4);

	// 1. 备份前：desk 发布敏感会话 s1 并同步，laptop 拉取后关闭。
	let desk = await fx.openClient("desk", "chronicle");
	let laptop = await fx.openClient("laptop", "chronicle");
	desk.hub.publish(pageSubmission(s1, 1, "私密会话原文-松林"));
	await desk.hub.sync();
	await laptop.hub.sync();
	assert.equal(laptop.seen.has(`desk/p-0001-1`), true);
	await laptop.close();

	// 制作一致性旧库快照（此时服务端仍含 s1 页，且 seq 为 1）。
	fx.backup();

	// 2. 备份后：desk 继续发布 s2 多页并永久禁录 s1，完成后关闭 desk。
	for (let i = 1; i <= 3; i++) {
		desk.hub.publish(pageSubmission(s2, i, `备份后新页-${i}`));
	}
	desk.hub.publish(forgetSubmission(s1));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready");
	assert.equal(desk.hub.status().pending, 0);
	const preRestoreSnap = readSnapshot(fx.srvDir).chronicle;
	assert.equal(
		preRestoreSnap.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
		"禁录后服务端快照不应包含 s1 消息页",
	);
	assert.equal(
		preRestoreSnap.some((u) => u.data.kind === "forget" && u.data.session === s1),
		true,
	);
	const deskOldMaxSeq = Math.max(...preRestoreSnap.map((u) => u.seq));
	assert.ok(deskOldMaxSeq >= 5);
	await desk.close();

	// 3. 服务端停机恢复旧库并同端口重启；laptop 在旧库上补发 6 页，使新 seq 严格大于 desk 的旧 seq。
	await fx.restoreAndRestart();
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.data.kind === "page" && u.data.session === s1),
		true,
		"旧库恢复后服务端快照重新出现 s1 页",
	);

	laptop = await fx.openClient("laptop", "chronicle", { configure: false });
	for (let i = 1; i <= 6; i++) {
		laptop.hub.publish(pageSubmission(s3, i, `对端旧库补发-${i}`));
	}
	await laptop.hub.sync();
	assert.equal(laptop.hub.status().status, "ready");
	assert.equal(laptop.hub.status().pending, 0);
	const restoredMaxSeq = Math.max(...readSnapshot(fx.srvDir).chronicle.map((u) => u.seq));
	assert.ok(restoredMaxSeq > deskOldMaxSeq, `补发后服务端 seq (${restoredMaxSeq}) 应大于 desk 旧 seq (${deskOldMaxSeq})`);

	// 4. desk 重新打开并入队新消息 s4；即使服务端 seq 已大于旧 seq，仍必须检出分叉、保留队列、持久暂停且不导入 s1/s3。
	desk = await fx.openClient("desk", "chronicle", { configure: false });
	assert.equal(
		desk.replayed.some((u) => u.data.kind === "forget" && u.data.session === s1),
		true,
	);
	assert.equal(
		desk.replayed.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
		"本地缓存重放不应复活已禁录的 s1 页",
	);

	desk.hub.publish(pageSubmission(s4, 1, "恢复后待发消息-冷杉"));
	await desk.hub.sync();
	let status = desk.hub.status();
	assert.equal(status.status, "error", "分叉后不得静默显示 ready");
	assert.ok(status.problem.length > 0, "分叉后应给出人工核对提示");
	assertNoSecrets(status.problem, secrets);
	assert.ok(status.pending >= 1, "history_changed 不得当作永久拒信清空发件队列");
	assert.equal(
		desk.live.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
		"不得把旧库中的 s1 页重新导入已禁录的 desk",
	);
	assert.equal(
		desk.live.some((u) => u.device === "laptop" && u.data.session === s3),
		false,
		"分叉后不得静默同步对端补发页并漏掉中间事件",
	);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.data.session === s4),
		false,
		"暂停状态下队列中的 s4 不得提交到分叉服务端",
	);

	// 5. 对端继续推送触发自动同步，再手动 sync()，均不得自动解封或丢队列。
	laptop.hub.publish(pageSubmission(s3, 7, "对端旧库补发-7"));
	await laptop.hub.sync();
	await wait(1200);
	await desk.hub.sync();
	status = desk.hub.status();
	assert.equal(status.status, "error");
	assert.ok(status.problem.length > 0);
	assertNoSecrets(status.problem, secrets);
	assert.ok(status.pending >= 1);
	assert.equal(
		desk.live.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
	);
	assert.equal(
		desk.live.some((u) => u.device === "laptop" && u.data.session === s3),
		false,
	);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.data.session === s4),
		false,
	);

	// 6. 跨重启且更换同一设备令牌后，仍保持持久暂停、队列保留且不复活禁录页。
	await desk.close();
	revokeDevice(fx.srvDir, "desk");
	const rotatedToken = registerDevice(fx.srvDir, "desk");
	secrets.push(rotatedToken);
	desk = await fx.openClient("desk", "chronicle", { token: rotatedToken, configure: true });
	assert.equal(
		desk.replayed.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
		"重启重放不应包含已禁录的 s1 页",
	);
	assert.equal(
		desk.replayed.some((u) => u.data.kind === "page" && u.data.session === s4 && u.seq === 0),
		true,
		"重启后待发队列中的 s4 应保留",
	);
	await wait(1000);
	await desk.hub.sync();
	status = desk.hub.status();
	assert.equal(status.status, "error", "换令牌、重启与手动同步均不得自动解除分叉暂停");
	assert.ok(status.problem.length > 0);
	assertNoSecrets(status.problem, secrets);
	assert.ok(status.pending >= 1);
	assert.equal(
		desk.live.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
	);
	assert.equal(
		desk.live.some((u) => u.device === "laptop" && u.data.session === s3),
		false,
	);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.data.session === s4),
		false,
	);
});

test("Homes 旧库恢复（在线客户端先遇 after>last 后被对端追平 seq）：持久暂停不因追平而自动恢复", async (t) => {
	const fx = await createHomesFixture(t);
	const secrets = [fx.tokens.desk, fx.tokens.laptop];
	const s1 = sessionId(11);
	const s2 = sessionId(12);
	const s3 = sessionId(13);
	const s4 = sessionId(14);

	let desk = await fx.openClient("desk", "chronicle");
	let laptop = await fx.openClient("laptop", "chronicle");
	desk.hub.publish(pageSubmission(s1, 1, "在线恢复禁录原文-冷泉"));
	await desk.hub.sync();
	await laptop.hub.sync();
	await laptop.close();
	fx.backup();

	for (let i = 1; i <= 3; i++) {
		desk.hub.publish(pageSubmission(s2, i, `在线备份后-${i}`));
	}
	desk.hub.publish(forgetSubmission(s1));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready");

	// desk 保持运行，服务端恢复旧库并重启。
	await fx.restoreAndRestart();
	desk.live.length = 0;
	desk.hub.publish(pageSubmission(s4, 1, "在线暂停待发-霜叶"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.ok(desk.hub.status().pending >= 1);
	assertNoSecrets(desk.hub.status().problem, secrets);

	// 对端补发追平并超过旧 seq，再等待自动同步与连续手动 sync()，desk 不得自动恢复或漏信。
	laptop = await fx.openClient("laptop", "chronicle", { configure: false });
	for (let i = 1; i <= 6; i++) {
		laptop.hub.publish(pageSubmission(s3, i, `在线对端补发-${i}`));
	}
	await laptop.hub.sync();
	await wait(1200);
	await desk.hub.sync();
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.ok(desk.hub.status().pending >= 1);
	assert.equal(
		desk.live.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
	);
	assert.equal(
		desk.live.some((u) => u.device === "laptop" && u.data.session === s3),
		false,
	);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.data.session === s4),
		false,
	);

	// 重启后仍保持暂停与队列完整。
	await desk.close();
	desk = await fx.openClient("desk", "chronicle", { configure: false });
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.ok(desk.hub.status().pending >= 1);
	assert.equal(
		desk.replayed.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
	);
	assert.equal(
		desk.live.some((u) => u.data.kind === "page" && u.data.session === s1),
		false,
	);
});

test("Homes 协议水位锚点与 POST 回执水位持久化：anchor 格式、必传与回传 X-Homes-Checkpoint、先于幂等/禁录校验与水位高于已读游标", async (t) => {
	const fx = await createHomesFixture(t);
	const s1 = sessionId(21);

	// 0. 未授权请求不依赖水位头仍返回 401；已认证请求缺头返回 428 且不写入；错格式返回 400 且不写入。
	const unauth = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`);
	assert.equal(unauth.status, 401);
	assert.equal(unauth.headers.get("x-homes-protocol"), "1");
	assert.equal(unauth.json?.error, "unauthorized");

	const missingGet = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, { token: fx.tokens.desk });
	assert.equal(missingGet.status, 428);
	assert.equal(missingGet.headers.get("x-homes-protocol"), "1");
	assert.equal(missingGet.json?.error, "checkpoint_required");

	const missingPost = await rawRequest(fx.url, homesPaths.chronicle, {
		method: "POST",
		token: fx.tokens.desk,
		body: pageSubmission(s1, 1, "缺头不得写入", "no-cp-1"),
	});
	assert.equal(missingPost.status, 428);
	assert.equal(missingPost.headers.get("x-homes-protocol"), "1");
	assert.equal(missingPost.json?.error, "checkpoint_required");
	assert.equal(readSnapshot(fx.srvDir).chronicle.length, 0, "缺头 428 不得发生写入");

	for (const badHeader of ["bad", "0:abc", "1:nothex"]) {
		const badGet = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, {
			token: fx.tokens.desk,
			checkpoint: badHeader,
		});
		assert.equal(badGet.status, 400);
		assert.equal(badGet.headers.get("x-homes-protocol"), "1");
		assert.equal(badGet.json?.error, "invalid");

		const badPost = await rawRequest(fx.url, homesPaths.chronicle, {
			method: "POST",
			token: fx.tokens.desk,
			checkpoint: badHeader,
			body: pageSubmission(s1, 1, "错格式头不得写入", "bad-cp-1"),
		});
		assert.equal(badPost.status, 400);
		assert.equal(badPost.headers.get("x-homes-protocol"), "1");
		assert.equal(badPost.json?.error, "invalid");
	}
	assert.equal(readSnapshot(fx.srvDir).chronicle.length, 0, "错格式头 400 不得发生写入");

	// 无历史头 "0" 且 GET after>0 返回 400 invalid，并原样回传合法头 "0"。
	const zeroWithAfter = await rawRequest(fx.url, `${homesPaths.chronicle}?after=1`, {
		token: fx.tokens.desk,
		checkpoint: "0",
	});
	assert.equal(zeroWithAfter.status, 400);
	assert.equal(zeroWithAfter.headers.get("x-homes-protocol"), "1");
	assert.equal(zeroWithAfter.headers.get("x-homes-checkpoint"), "0");
	assert.equal(zeroWithAfter.json?.error, "invalid");

	// 1. 空库 GET 显式传 "0"：through=0、anchor=""，且 200 原样回传 X-Homes-Checkpoint: 0。
	const empty = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, { token: fx.tokens.desk, checkpoint: "0" });
	assert.equal(empty.status, 200);
	assert.equal(empty.headers.get("x-homes-checkpoint"), "0");
	assert.equal(empty.json.through, 0);
	assert.equal(empty.json.anchor, "");
	assert.deepEqual(empty.json.items, []);

	// 2. POST 回执与 GET Changes 返回 32 位小写 hex anchor 并原样回传水位头，禁录抹去正文后原位置水位仍有效。
	const pageSub = pageSubmission(s1, 1, "锚点校验原文-山岚", "anchor-page-1");
	const pagePost = await rawRequest(fx.url, homesPaths.chronicle, {
		method: "POST",
		token: fx.tokens.desk,
		checkpoint: "0",
		body: pageSub,
	});
	assert.equal(pagePost.status, 200);
	assert.equal(pagePost.headers.get("x-homes-checkpoint"), "0");
	assert.match(pagePost.json.anchor, ANCHOR_HEX);
	const pageCheckpoint = `${pagePost.json.seq}:${pagePost.json.anchor}`;

	const afterPage = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, {
		token: fx.tokens.desk,
		checkpoint: "0",
	});
	assert.equal(afterPage.status, 200);
	assert.equal(afterPage.headers.get("x-homes-checkpoint"), "0");
	assert.equal(afterPage.json.through, pagePost.json.seq);
	assert.equal(afterPage.json.anchor, pagePost.json.anchor);

	const forgetPost = await rawRequest(fx.url, homesPaths.chronicle, {
		method: "POST",
		token: fx.tokens.desk,
		checkpoint: pageCheckpoint,
		body: forgetSubmission(s1),
	});
	assert.equal(forgetPost.status, 200);
	assert.equal(forgetPost.headers.get("x-homes-checkpoint"), pageCheckpoint);
	assert.match(forgetPost.json.anchor, ANCHOR_HEX);
	assert.notEqual(forgetPost.json.anchor, pagePost.json.anchor);
	const forgetCheckpoint = `${forgetPost.json.seq}:${forgetPost.json.anchor}`;

	// 原页被禁录抹去正文后，仍保留持久位置标识，用旧页 seq:anchor 校验可通过并原样回传该头。
	const withWipedCheckpoint = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, {
		token: fx.tokens.desk,
		checkpoint: pageCheckpoint,
	});
	assert.equal(withWipedCheckpoint.status, 200);
	assert.equal(withWipedCheckpoint.headers.get("x-homes-checkpoint"), pageCheckpoint);
	assert.equal(withWipedCheckpoint.json.through, forgetPost.json.seq);
	assert.equal(withWipedCheckpoint.json.anchor, forgetPost.json.anchor);

	// 3. 另一频道提交推进全局 seq 后，本频道 GET 的 Changes.anchor 与 through 一致，且不泄露对端事件 ID 或明文。
	const mailSecretText = "另一频道私密信件正文-清泉";
	const mailPost = await rawRequest(fx.url, homesPaths.courier, {
		method: "POST",
		token: fx.tokens.laptop,
		checkpoint: "0",
		body: mailSubmission("desk", "cross-channel-mail", mailSecretText),
	});
	assert.equal(mailPost.status, 200);
	assert.equal(mailPost.headers.get("x-homes-checkpoint"), "0");
	assert.match(mailPost.json.anchor, ANCHOR_HEX);
	const mailCheckpoint = `${mailPost.json.seq}:${mailPost.json.anchor}`;

	const crossGet = await rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, {
		token: fx.tokens.desk,
		checkpoint: forgetCheckpoint,
	});
	assert.equal(crossGet.status, 200);
	assert.equal(crossGet.headers.get("x-homes-checkpoint"), forgetCheckpoint);
	assert.match(crossGet.json.anchor, ANCHOR_HEX);
	assert.equal(crossGet.text.includes(mailSecretText), false);
	assert.equal(crossGet.text.includes("cross-channel-mail"), false);
	if (crossGet.json.through === mailPost.json.seq) {
		assert.equal(crossGet.json.anchor, mailPost.json.anchor);
	} else {
		assert.equal(crossGet.json.through, forgetPost.json.seq);
		assert.equal(crossGet.json.anchor, forgetPost.json.anchor);
	}

	// 4. after>请求水位 seq 返回 400 invalid；水位不符或请求水位对应行不存在均返回 409 + X-Homes-Protocol: 1 + 原样回传水位头 + error:"history_changed"，
	// 且水位核对先于幂等与禁录判断。
	const afterAheadOfCheckpoint = await rawRequest(fx.url, `${homesPaths.chronicle}?after=${mailPost.json.seq + 5}`, {
		token: fx.tokens.desk,
		checkpoint: mailCheckpoint,
	});
	assert.equal(afterAheadOfCheckpoint.status, 400);
	assert.equal(afterAheadOfCheckpoint.headers.get("x-homes-protocol"), "1");
	assert.equal(afterAheadOfCheckpoint.headers.get("x-homes-checkpoint"), mailCheckpoint);
	assert.equal(afterAheadOfCheckpoint.json?.error, "invalid");

	const badCheckpoint = `${pagePost.json.seq}:${wrongAnchor(pagePost.json.anchor)}`;
	const futureCheckpoint = `${mailPost.json.seq + 5}:${pagePost.json.anchor}`;
	for (const { sentCheckpoint, req } of [
		{
			sentCheckpoint: badCheckpoint,
			req: rawRequest(fx.url, `${homesPaths.chronicle}?after=0`, {
				token: fx.tokens.desk,
				checkpoint: badCheckpoint,
			}),
		},
		{
			sentCheckpoint: futureCheckpoint,
			req: rawRequest(fx.url, `${homesPaths.chronicle}?after=${mailPost.json.seq + 5}`, {
				token: fx.tokens.desk,
				checkpoint: futureCheckpoint,
			}),
		},
		{
			sentCheckpoint: badCheckpoint,
			req: rawRequest(fx.url, homesPaths.chronicle, {
				method: "POST",
				token: fx.tokens.desk,
				checkpoint: badCheckpoint,
				body: pageSub,
			}),
		},
		{
			sentCheckpoint: badCheckpoint,
			req: rawRequest(fx.url, homesPaths.chronicle, {
				method: "POST",
				token: fx.tokens.desk,
				checkpoint: badCheckpoint,
				body: pageSubmission(s1, 2, "禁录会话在错误水位下的提交", "anchor-page-2"),
			}),
		},
	]) {
		const res = await req;
		assert.equal(res.status, 409);
		assert.equal(res.headers.get("x-homes-protocol"), "1");
		assert.equal(res.headers.get("x-homes-checkpoint"), sentCheckpoint);
		assert.equal(res.json?.error, "history_changed");
	}

	// 5. 客户端持久化 POST 回执水位（允许水位大于已读 after）：经无 WS 的纯 HTTP 代理确保 after 落后于 POST seq，
	// 恢复旧库并对端补发超过该 seq 后，客户端仍能检出分叉。
	const fx2 = await createHomesFixture(t);
	const proxy = await createHttpProxy(t, fx2.url);
	let desk = await fx2.openClient("desk", "courier", { url: proxy.url });
	let laptop = await fx2.openClient("laptop", "courier");
	desk.hub.publish(mailSubmission("laptop", "m-1", "备份前信件-1"));
	await desk.hub.sync();
	await laptop.hub.sync();
	await laptop.close();
	fx2.backup();

	// 本轮 sync 先拉取（after 停在 1）再 POST m-2（收到 seq=2 回执）；随后立刻关闭，确保已读游标小于水位 seq。
	desk.hub.publish(mailSubmission("laptop", "m-2", "备份后信件-2"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready");
	assert.equal(desk.hub.status().pending, 0);
	await desk.close();

	// 恢复旧库并由 laptop 补发 3 封信，使服务端 seq 超过 m-2 的 seq。
	await fx2.restoreAndRestart();
	laptop = await fx2.openClient("laptop", "courier", { configure: false });
	for (let i = 1; i <= 3; i++) {
		laptop.hub.publish(mailSubmission("desk", `lap-m-${i}`, `对端补发信-${i}`));
	}
	await laptop.hub.sync();
	assert.equal(laptop.hub.status().status, "ready");

	// desk 重新打开并入队 m-3，即使本地 after 仍对应旧库 seq=1，也必须凭 POST 回执水位检出分叉并保留队列。
	desk = await fx2.openClient("desk", "courier", { url: proxy.url, configure: false });
	desk.hub.publish(mailSubmission("laptop", "m-3", "恢复后待发信-3"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.ok(desk.hub.status().pending >= 1);
	assert.equal(
		readSnapshot(fx2.srvDir).courier.some((u) => u.key === "m-3"),
		false,
	);
});

test("Homes 反代非协议错误与 413 保护队列：无 X-Homes-Protocol 头不丢队列且不持久暂停", async (t) => {
	const fx = await createHomesFixture(t);
	const secrets = [fx.tokens.desk, fx.tokens.laptop];
	const proxy = await createHttpProxy(t, fx.url);
	const desk = await fx.openClient("desk", "chronicle", { url: proxy.url });
	const laptop = await fx.openClient("laptop", "chronicle");
	await desk.hub.sync();
	await laptop.hub.sync();

	const s1 = sessionId(31);
	desk.hub.publish(pageSubmission(s1, 1, "代理故障待发原文-白桦", "proxy-keep-1"));

	const faults = [
		{
			name: "代理 413 HTML",
			match: (req) => req.method === "POST",
			reply: { status: 413, headers: { "content-type": "text/html" }, body: "<html>413 Request Entity Too Large</html>" },
		},
		{
			name: "带协议头的 413 也保留队列",
			match: (req) => req.method === "POST",
			reply: {
				status: 413,
				headers: { "content-type": "application/json", "x-homes-protocol": "1" },
				body: JSON.stringify({ error: "invalid" }),
			},
		},
		{
			name: "无协议头 400 HTML",
			match: (req) => req.method === "POST",
			reply: { status: 400, headers: { "content-type": "text/html" }, body: "<html>400 Bad Request</html>" },
		},
		{
			name: "无协议头 403 HTML",
			match: (req) => req.method === "POST",
			reply: { status: 403, headers: { "content-type": "text/html" }, body: "<html>403 Forbidden</html>" },
		},
		{
			name: "无协议头 POST 409 history_changed",
			match: (req) => req.method === "POST",
			reply: {
				status: 409,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ error: "history_changed" }),
			},
		},
		{
			name: "无协议头 GET 409 HTML",
			match: (req) => req.method === "GET" && req.url?.startsWith(homesPaths.chronicle),
			reply: { status: 409, headers: { "content-type": "text/html" }, body: "<html>409 Conflict</html>" },
		},
		{
			name: "无协议头 GET 409 history_changed JSON",
			match: (req) => req.method === "GET" && req.url?.startsWith(homesPaths.chronicle),
			reply: {
				status: 409,
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ error: "history_changed" }),
			},
		},
		{
			name: "带协议头但漏回传水位头的 GET 409 history_changed",
			match: (req) => req.method === "GET" && req.url?.startsWith(homesPaths.chronicle),
			reply: {
				status: 409,
				headers: { "content-type": "application/json", "x-homes-protocol": "1" },
				body: JSON.stringify({ error: "history_changed" }),
			},
		},
		{
			name: "带协议头但错回传水位头的 POST 409 history_changed",
			match: (req) => req.method === "POST",
			reply: {
				status: 409,
				headers: {
					"content-type": "application/json",
					"x-homes-protocol": "1",
					"x-homes-checkpoint": "999999:00000000000000000000000000000000",
				},
				body: JSON.stringify({ error: "history_changed" }),
			},
		},
	];

	for (const item of faults) {
		proxy.setFault((req) => (item.match(req) ? item.reply : undefined));
		await desk.hub.sync();
		const status = desk.hub.status();
		assert.equal(status.status, "error", `${item.name} 应报告临时错误`);
		assert.equal(status.pending, 1, `${item.name} 不得丢弃待发队列`);
		assertNoSecrets(status.problem, secrets);
	}

	// 代理恢复正常后，未进入持久暂停，队列内容完整送达服务端与对端。
	proxy.setFault(undefined);
	await desk.hub.sync();
	const recovered = desk.hub.status();
	assert.equal(recovered.status, "ready", `代理恢复后应恢复正常，实际：${recovered.problem}`);
	assert.equal(recovered.pending, 0);
	assert.equal(recovered.problem, "");

	await laptop.hub.sync();
	assert.equal(laptop.seen.has("desk/proxy-keep-1"), true, "对端应收到代理故障期间保留的待发内容");
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "proxy-keep-1"),
		true,
	);

	// 已有水位后再次同步：/v1/devices 不附 X-Homes-Checkpoint，频道 GET 附合法 <seq>:<anchor>。
	proxy.seenRequests.length = 0;
	await desk.hub.sync();
	const deviceReqs = proxy.seenRequests.filter((r) => r.url === homesPaths.devices);
	const channelReqs = proxy.seenRequests.filter((r) => r.url?.startsWith(homesPaths.chronicle));
	assert.ok(deviceReqs.length >= 1);
	assert.ok(channelReqs.length >= 1);
	for (const r of deviceReqs) {
		assert.equal(r.checkpoint, undefined, "/v1/devices 不应附 X-Homes-Checkpoint");
	}
	for (const r of channelReqs) {
		assert.match(String(r.checkpoint ?? ""), /^[1-9]\d*:[0-9a-f]{32}$/, "频道请求应附 <seq>:<anchor> 水位头");
	}
});

test("Homes 真实反代去头与恢复两向透传：缺请求头 428 不发生写入、漏回传不推进游标与回执、暂停期间不解封", async (t) => {
	const fx = await createHomesFixture(t);
	const secrets = [fx.tokens.desk, fx.tokens.laptop];
	const proxy = await createHttpProxy(t, fx.url);
	const s1 = sessionId(41);
	const s2 = sessionId(42);
	const s3 = sessionId(43);

	// 1. 首次无历史阶段：反代剥离请求 X-Homes-Checkpoint，服务端返回 428 且不发生写入；恢复两向透传后写入成功。
	proxy.setRewrite({
		onRequest(_req, headers) {
			delete headers["x-homes-checkpoint"];
		},
	});
	let desk = await fx.openClient("desk", "chronicle", { url: proxy.url });
	let laptop = await fx.openClient("laptop", "chronicle");
	desk.hub.publish(pageSubmission(s1, 1, "首次请求去头保护-云杉", "strip-req-initial"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.equal(desk.hub.status().pending, 1, "428 缺头应视为临时代理错误并保留队列");
	assertNoSecrets(desk.hub.status().problem, secrets);
	assert.equal(readSnapshot(fx.srvDir).chronicle.length, 0, "反代剥离请求水位头时服务端不得发生任何写入");

	// 恢复两向透传：未被持久暂停，待发内容写入并同步到对端。
	proxy.setRewrite(undefined);
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready", `恢复两向透传后应恢复正常，实际：${desk.hub.status().problem}`);
	assert.equal(desk.hub.status().pending, 0);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "strip-req-initial"),
		true,
	);
	await laptop.hub.sync();
	assert.equal(laptop.seen.has("desk/strip-req-initial"), true);

	// 2. 已有历史水位后：分别测试反代剥离请求头、剥离响应回传头、篡改响应回传头，均不得写入新页也不得推进游标。
	laptop.hub.publish(pageSubmission(s2, 1, "对端消息-反代去头前", "lap-before-strip"));
	await laptop.hub.sync();
	desk.hub.publish(pageSubmission(s1, 2, "已有历史去头保护-云杉", "strip-after-history"));

	for (const scenario of [
		{
			name: "已有历史后剥离请求 X-Homes-Checkpoint",
			rewrite: {
				onRequest(_req, headers) {
					delete headers["x-homes-checkpoint"];
				},
			},
		},
		{
			name: "剥离响应 X-Homes-Checkpoint",
			rewrite: {
				onResponse(_req, _upRes, resHeaders) {
					delete resHeaders["x-homes-checkpoint"];
				},
			},
		},
		{
			name: "篡改响应 X-Homes-Checkpoint 为 0",
			rewrite: {
				onResponse(_req, _upRes, resHeaders) {
					resHeaders["x-homes-checkpoint"] = "0";
				},
			},
		},
	]) {
		proxy.setRewrite(scenario.rewrite);
		await desk.hub.sync();
		const status = desk.hub.status();
		assert.equal(status.status, "error", `${scenario.name} 应报告代理错误`);
		assert.equal(status.pending, 1, `${scenario.name} 应保留待发队列`);
		assertNoSecrets(status.problem, secrets);
		assert.equal(
			readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "strip-after-history"),
			false,
			`${scenario.name} 时服务端不得写入 strip-after-history`,
		);
	}

	// 恢复两向透传：此前未推进游标的对端消息与保留的待发页均正常完成同步。
	proxy.setRewrite(undefined);
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready", `恢复两向透传后应正常同步，实际：${desk.hub.status().problem}`);
	assert.equal(desk.hub.status().pending, 0);
	assert.equal(desk.seen.has("laptop/lap-before-strip"), true, "漏回传期间不得推进游标，恢复后应完整拉取对端消息");
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "strip-after-history"),
		true,
	);
	await laptop.hub.sync();
	assert.equal(laptop.seen.has("desk/strip-after-history"), true);

	// 3. 仅 POST 响应剥离 X-Homes-Checkpoint：客户端不得确认回执，恢复两向透传后幂等重试确认完成。
	desk.hub.publish(pageSubmission(s1, 3, "回执漏回传保护-云杉", "strip-res-post-only"));
	proxy.setRewrite({
		onResponse(req, _upRes, resHeaders) {
			if (req.method === "POST") delete resHeaders["x-homes-checkpoint"];
		},
	});
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.equal(desk.hub.status().pending, 1, "POST 响应缺少 X-Homes-Checkpoint 回传时不得确认回执");
	assertNoSecrets(desk.hub.status().problem, secrets);

	proxy.setRewrite(undefined);
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready");
	assert.equal(desk.hub.status().pending, 0);

	// 4. 持久暂停状态下，反代去头（428 或去响应头）与随后恢复两向透传均不得解除暂停，也不得发生写入。
	await laptop.close();
	fx.backup();
	desk.hub.publish(pageSubmission(s1, 4, "暂停前推进历史-云杉", "before-pause-4"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "ready");
	await desk.close();

	await fx.restoreAndRestart();
	laptop = await fx.openClient("laptop", "chronicle", { configure: false });
	for (let i = 1; i <= 3; i++) {
		laptop.hub.publish(pageSubmission(s3, i, `暂停对照补发-${i}`, `lap-pause-${i}`));
	}
	await laptop.hub.sync();

	desk = await fx.openClient("desk", "chronicle", { url: proxy.url, configure: false });
	desk.hub.publish(pageSubmission(s1, 5, "暂停期间去头待发-云杉", "strip-paused-5"));
	await desk.hub.sync();
	assert.equal(desk.hub.status().status, "error");
	assert.equal(desk.hub.status().pending, 1);
	assert.equal(
		readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "strip-paused-5"),
		false,
	);

	for (const rewrite of [
		{
			onRequest(_req, headers) {
				delete headers["x-homes-checkpoint"];
			},
		},
		{
			onResponse(_req, _upRes, resHeaders) {
				delete resHeaders["x-homes-checkpoint"];
			},
		},
		undefined,
	]) {
		proxy.setRewrite(rewrite);
		await desk.hub.sync();
		assert.equal(desk.hub.status().status, "error", "暂停状态下反代去头或恢复均不得解除暂停");
		assert.equal(desk.hub.status().pending, 1);
		assert.equal(
			readSnapshot(fx.srvDir).chronicle.some((u) => u.key === "strip-paused-5"),
			false,
			"暂停状态下不得写入 strip-paused-5",
		);
	}
});
