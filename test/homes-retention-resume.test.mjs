import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { directory } from "../packages/core/config.ts";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { permanentKey } from "../packages/core/retention-wire.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const token = randomBytes(32).toString("base64url");
const anchor = randomBytes(16).toString("hex");

function run(service, home, args) {
	return new Promise((done) => {
		execFile(
			process.execPath,
			[resolve(root, "dist", service, "setup.mjs"), ...args],
			{ env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 15_000 },
			(error, stdout, stderr) => {
				assert.ok(!(stdout + stderr).includes(token), "输出不得包含令牌");
				done({ status: error ? error.code : 0, stdout, stderr });
			},
		);
	});
}
const states = (dir) =>
	["homes.sqlite", "retention.sqlite"].map((name) => {
		const db = new DatabaseSync(join(dir, name), { readOnly: true });
		try {
			return [
				{ ...db.prepare("SELECT through,mark,anchor,paused FROM hub_state").get() },
				db.prepare("SELECT count(*) AS total FROM hub_updates WHERE seq=0").get().total,
			];
		} finally {
			db.close();
		}
	});

async function setup(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const base = mkdtempSync(join(root, ".tmp", "homes-retention-resume-"));
	const [home, data] = ["home", "data"].map((name) => join(base, name));
	for (const dir of [home, data]) mkdirSync(dir);
	const state = { requests: [], retention: "1", known: anchor };
	const server = createServer((request, response) => {
		const path = request.url.split("?")[0];
		state.requests.push(`${request.method} ${path}`);
		const checkpoint = request.headers["x-homes-checkpoint"];
		const headers = { "x-homes-protocol": "1", ...(checkpoint ? { "x-homes-checkpoint": checkpoint } : {}) };
		const reply = (status, value, more = {}) => {
			response.writeHead(status, { ...headers, ...more });
			response.end(JSON.stringify(value));
		};
		if (path === homesPaths.devices)
			return reply(
				200,
				[{ device: "desk", online: true, lastSeen: 1 }],
				state.retention ? { "x-homes-retention": state.retention } : {},
			);
		if (checkpoint !== `3:${state.known}`) return reply(409, { error: "history_changed" });
		reply(200, { items: [], through: 3, anchor: state.known, more: false });
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const configure = (service) => {
		const dir = directory(service, data, home);
		configureHub(dir, { url: `http://127.0.0.1:${server.address().port}`, device: "desk", token });
		return dir;
	};
	return { home, data, state, configure };
}

test("resume retention 仅限编年史，未配置或没有 retention.sqlite 时拒绝且不新建文件", async (t) => {
	const { home, data, state, configure } = await setup(t);
	const unconfigured = await run("chronicle", home, ["resume", data, "retention"]);
	assert.equal(unconfigured.status, 1);
	assert.match(unconfigured.stderr, /请先配置 Homes/);

	const courier = configure("courier");
	const wrong = await run("courier", home, ["resume", data, "retention"]);
	assert.equal(wrong.status, 1);
	assert.match(wrong.stderr, /用法：.*resume <数据目录> \[tasks\]/);
	assert.ok(!wrong.stderr.includes("retention"));
	assert.equal(existsSync(join(courier, "retention.sqlite")), false);

	const dir = configure("chronicle");
	for (const args of [["other"], ["tasks"], ["retention", "extra"]]) {
		const { status, stderr } = await run("chronicle", home, ["resume", data, ...args]);
		assert.equal(status, 1);
		assert.match(stderr, /用法：.*resume <数据目录> \[retention\]/);
	}
	const missing = await run("chronicle", home, ["resume", data, "retention"]);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /retention\.sqlite/);
	assert.equal(existsSync(join(dir, "retention.sqlite")), false);
	assert.deepEqual(state.requests, []);
});

test("resume 与 resume retention 各自核对并只解除对应通道，不提交待发内容", async (t) => {
	const { home, data, state, configure } = await setup(t);
	const dir = configure("chronicle");
	for (const channel of ["chronicle", "retention"]) {
		const hub = openHub(channel, dir);
		hub.db.prepare("UPDATE hub_state SET through=3,mark=3,anchor=?,paused=1").run(anchor);
		if (channel === "retention") {
			const session = randomUUID();
			const key = permanentKey(session);
			hub.db
				.prepare("INSERT INTO hub_updates VALUES(?,?,'desk',0,'permanent',?,?)")
				.run(`desk/${key}`, key, session, JSON.stringify({ kind: "permanent", session }));
		}
		await hub.close();
	}
	const paused = { through: 3, mark: 3, anchor, paused: 1 };
	const open = { ...paused, paused: 0 };

	// 服务未启用永久收录，或历史分叉时都不解除。
	state.retention = "";
	const unsupported = await run("chronicle", home, ["resume", data, "retention"]);
	assert.equal(unsupported.status, 1);
	assert.match(unsupported.stderr, /未启用永久收录/);
	assert.deepEqual(state.requests, ["GET /v1/devices"]);
	state.retention = "1";
	state.known = randomBytes(16).toString("hex");
	const forked = await run("chronicle", home, ["resume", data, "retention"]);
	assert.equal(forked.status, 1);
	assert.match(forked.stderr, /历史记录与本机不一致/);
	assert.deepEqual(states(dir), [
		[paused, 0],
		[paused, 1],
	]);

	state.known = anchor;
	const retention = await run("chronicle", home, ["resume", data, "retention"]);
	assert.equal(retention.status, 0, retention.stderr);
	assert.match(retention.stdout, /永久收录历史记录.*已解除永久收录通道暂停/);
	assert.deepEqual(states(dir), [
		[paused, 0],
		[open, 1],
	]);
	const ordinary = await run("chronicle", home, ["resume", data]);
	assert.equal(ordinary.status, 0, ordinary.stderr);
	assert.match(ordinary.stdout, /已核对 Homes 服务的历史记录/);
	assert.deepEqual(states(dir), [
		[open, 0],
		[open, 1],
	]);
	assert.ok(!state.requests.some((line) => line.startsWith("POST")));
});
