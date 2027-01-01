import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { directory } from "../packages/core/config.ts";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { readSnapshot, registerDevice, startHomes } from "../services/homes/server.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const hourMs = 60 * 60 * 1000;

function sandbox(t) {
	mkdirSync(join(root, ".tmp"), { recursive: true });
	const dir = mkdtempSync(join(root, ".tmp", "homes-resume-"));
	const cleanups = [];
	t.after(async () => {
		for (const fn of cleanups.reverse()) await fn();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	return { dir, own: (fn) => cleanups.push(fn) };
}

async function until(check, message = "等待超时") {
	for (let i = 0; i < 600; i++) {
		if (await check()) return;
		await delay(10);
	}
	assert.fail(message);
}

function runSetup(service, home, args, secrets = []) {
	return new Promise((done) => {
		const env = { ...process.env, HOME: home, USERPROFILE: home };
		execFile(
			process.execPath,
			[resolve(root, "dist", service, "setup.mjs"), ...args],
			{ env, timeout: 15_000 },
			(error, stdout, stderr) => {
				for (const secret of secrets) {
					if (secret) assert.ok(!(stdout + stderr).includes(secret), "命令行输出不得泄露凭据");
				}
				done({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
			},
		);
	});
}

function backUp(dir) {
	const target = join(dir, "..", `backup-${randomUUID()}.sqlite`);
	const db = new DatabaseSync(join(dir, "homes-server.sqlite"), { readOnly: true });
	try {
		db.prepare("VACUUM INTO ?").run(target);
	} finally {
		db.close();
	}
	return target;
}

async function restore(home, dir, backup) {
	await home.stop();
	for (const name of readdirSync(dir)) rmSync(join(dir, name));
	copyFileSync(backup, join(dir, "homes-server.sqlite"));
	await home.start();
	await delay(50);
}

async function postTask(url, token, key, data, checkpoint = "0") {
	const response = await fetch(url + homesPaths.tasks, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"x-homes-checkpoint": checkpoint,
		},
		body: JSON.stringify({ key, data }),
	});
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	return body;
}

async function postMail(url, token, key, data, checkpoint = "0") {
	const response = await fetch(url + homesPaths.courier, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"x-homes-checkpoint": checkpoint,
		},
		body: JSON.stringify({ key, data }),
	});
	const body = await response.json();
	assert.equal(response.status, 200, JSON.stringify(body));
	return body;
}

function readHubState(dbPath) {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		return { ...db.prepare("SELECT through,mark,anchor,paused FROM hub_state").get() };
	} finally {
		db.close();
	}
}

test("setup.mjs resume tasks 仅限信使，未配置或无任务库时拒绝且不新建 tasks.sqlite", async (t) => {
	const box = sandbox(t);
	const home = join(box.dir, "home");
	const data = join(box.dir, "data");
	mkdirSync(home, { recursive: true });
	mkdirSync(data, { recursive: true });

	const requests = [];
	const token = randomBytes(32).toString("base64url");
	const server = createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		res.writeHead(200, { "content-type": "application/json", "x-homes-protocol": "1", "x-homes-tasks": "1" });
		res.end(JSON.stringify([{ device: "desk", online: true, lastSeen: Date.now() }]));
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${server.address().port}`;
	box.own(async () => {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	});

	// 1. 编年史不接受 resume <data> tasks，无论是否配置 Homes。
	const chronDir = directory("chronicle", data, home);
	configureHub(chronDir, { url, device: "desk", token });
	const chronRes = await runSetup("chronicle", home, ["resume", data, "tasks"], [token]);
	assert.equal(chronRes.status, 1);
	assert.match(chronRes.stderr, /用法：/);
	assert.ok(!chronRes.stderr.includes("[tasks]"), "编年史用法不应宣传 tasks 参数");
	assert.equal(existsSync(join(chronDir, "tasks.sqlite")), false);
	assert.equal(requests.length, 0);

	// 2. 信使未配置 Homes 时拒绝，且不创建任何配置或任务库。
	const courierDir = directory("courier", data, home);
	const unconfigured = await runSetup("courier", home, ["resume", data, "tasks"], [token]);
	assert.equal(unconfigured.status, 1);
	assert.match(unconfigured.stderr, /请先配置 Homes/);
	assert.equal(existsSync(courierDir), false);
	assert.equal(requests.length, 0);

	// 3. 信使传入未知参数或多余参数时拒绝。
	const badArg = await runSetup("courier", home, ["resume", data, "other"], [token]);
	assert.equal(badArg.status, 1);
	assert.match(badArg.stderr, /用法：.*resume <数据目录> \[tasks\]/);
	const extraArg = await runSetup("courier", home, ["resume", data, "tasks", "extra"], [token]);
	assert.equal(extraArg.status, 1);
	assert.match(extraArg.stderr, /用法：/);

	// 4. 信使已配置 Homes 且有 homes.sqlite，但尚无 tasks.sqlite 时拒绝，不悄悄新建 tasks.sqlite 也不联网。
	configureHub(courierDir, { url, device: "desk", token });
	const courierHub = openHub("courier", courierDir);
	await courierHub.close();
	assert.equal(existsSync(join(courierDir, "homes.sqlite")), true);
	assert.equal(existsSync(join(courierDir, "tasks.sqlite")), false);

	const noTasksDb = await runSetup("courier", home, ["resume", data, "tasks"], [token]);
	assert.equal(noTasksDb.status, 1);
	assert.match(noTasksDb.stderr, /tasks\.sqlite/);
	assert.equal(existsSync(join(courierDir, "tasks.sqlite")), false, "无任务库时不得悄悄新建 tasks.sqlite");
	assert.equal(requests.length, 0, "无任务库时不得发起网络请求");
});

test("setup.mjs resume tasks 连向旧服务（无 X-Homes-Tasks）与损坏水位时拒绝，不解除暂停也不发件", async (t) => {
	const box = sandbox(t);
	const home = join(box.dir, "home");
	const data = join(box.dir, "data");
	mkdirSync(home, { recursive: true });
	mkdirSync(data, { recursive: true });

	const token = randomBytes(32).toString("base64url");
	const requests = [];
	const server = createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		if (req.url === homesPaths.devices) {
			// 旧服务：不返回 X-Homes-Tasks: 1
			res.writeHead(200, { "content-type": "application/json", "x-homes-protocol": "1" });
			res.end(JSON.stringify([{ device: "desk", online: true, lastSeen: Date.now() }]));
			return;
		}
		res.writeHead(404, { "content-type": "application/json", "x-homes-protocol": "1" });
		res.end(JSON.stringify({ error: "missing" }));
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${server.address().port}`;
	box.own(async () => {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	});

	const courierDir = directory("courier", data, home);
	configureHub(courierDir, { url, device: "desk", token });
	const tasksHub = openHub("tasks", courierDir);
	// 构造已有有效水位与待发队列且处于暂停状态的 tasks.sqlite。
	const anchor = randomBytes(16).toString("hex");
	tasksHub.db.prepare("UPDATE hub_state SET through=3,mark=3,anchor=?,paused=1").run(anchor);
	tasksHub.db
		.prepare("INSERT INTO hub_updates VALUES(?,?,?,?,?,?,?)")
		.run(
			"desk/p1",
			"p1",
			"desk",
			0,
			"policy",
			null,
			JSON.stringify({ kind: "policy", to: "laptop", at: 1, send: true, receive: false }),
		);
	await tasksHub.close();

	// 1. 旧服务拒绝恢复，保持 paused=1、原水位和待发队列，不请求 /v1/tasks。
	const oldSrv = await runSetup("courier", home, ["resume", data, "tasks"], [token]);
	assert.equal(oldSrv.status, 1);
	assert.match(oldSrv.stderr, /不支持跨设备任务/);
	assert.deepEqual(readHubState(join(courierDir, "tasks.sqlite")), { through: 3, mark: 3, anchor, paused: 1 });
	assert.deepEqual(requests, ["GET /v1/devices"], "旧服务不应访问 /v1/tasks 也不应触发 POST 发件");

	// 2. 水位被破坏（清空 anchor）时严格拒绝，不能跳过校验。
	const db = new DatabaseSync(join(courierDir, "tasks.sqlite"));
	db.exec("UPDATE hub_state SET anchor=''");
	db.close();
	requests.length = 0;
	const broken = await runSetup("courier", home, ["resume", data, "tasks"], [token]);
	assert.equal(broken.status, 1);
	assert.match(broken.stderr, /没有有效的同步水位/);
	assert.equal(requests.length, 0);
});

test("setup.mjs resume 与 resume tasks 在真实分叉与正确历史恢复下互不影响、不跳过分叉、不触发发件", async (t) => {
	const box = sandbox(t);
	const srvDir = join(box.dir, "server");
	const homeDir = join(box.dir, "home");
	const dataDir = join(box.dir, "data");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(dataDir, { recursive: true });

	let running;
	let port = 0;
	const srv = { url: "" };
	srv.start = async () => {
		running = await startHomes({ dir: srvDir, port });
		srv.url = running.url;
		port = Number(new URL(running.url).port);
	};
	srv.stop = async () => {
		await running?.close();
		running = undefined;
	};
	box.own(() => srv.stop());

	const deskToken = registerDevice(srvDir, "desk");
	const laptopToken = registerDevice(srvDir, "laptop");
	await srv.start();

	const courierDir = directory("courier", dataDir, homeDir);
	configureHub(courierDir, { url: srv.url, device: "desk", token: deskToken });
	const courierHub = openHub("courier", courierDir);
	const tasksHub = openHub("tasks", courierDir);
	box.own(async () => {
		await courierHub.close();
		await tasksHub.close();
	});

	await courierHub.start(() => {});
	await tasksHub.start(() => {});
	await until(() => courierHub.live() && tasksHub.live());

	// 备份前写入普通信与双方策略。
	courierHub.publish({ key: "m1", data: { kind: "message", to: "laptop", at: Date.now(), text: "备份前信件" } });
	const pA = tasksHub.publish({ key: "pa", data: { kind: "policy", to: "laptop", at: Date.now(), send: true, receive: false } });
	await until(() => courierHub.status().pending === 0 && tasksHub.status().pending === 0);
	const pB = await postTask(
		srv.url,
		laptopToken,
		"pb",
		{ kind: "policy", to: "desk", at: Date.now(), send: false, receive: true },
		"0",
	);
	await tasksHub.sync();

	const backup = backUp(srvDir);

	// 备份后继续推进普通信与任务历史。
	courierHub.publish({ key: "m2", data: { kind: "message", to: "laptop", at: Date.now(), text: "备份后信件" } });
	const taskD = tasksHub.publish({
		key: "t1",
		data: {
			kind: "dispatch",
			to: "laptop",
			at: Date.now(),
			consent: pA.id,
			grant: pB.id,
			title: "演示任务",
			text: "请执行检查",
			expires: Date.now() + hourMs,
		},
	});
	await until(() => courierHub.status().pending === 0 && tasksHub.status().pending === 0);
	const intact = backUp(srvDir);

	// 还原旧库并在旧库上由 laptop 追加分叉历史，使序号追平/超过。
	await restore(srv, srvDir, backup);
	await postMail(srv.url, laptopToken, "fork-m1", { kind: "message", to: "desk", at: Date.now(), text: "分叉信件1" });
	await postMail(srv.url, laptopToken, "fork-m2", { kind: "message", to: "desk", at: Date.now(), text: "分叉信件2" });
	await postTask(srv.url, laptopToken, "fork-p1", { kind: "policy", to: "desk", at: Date.now(), send: false, receive: false });
	await postTask(srv.url, laptopToken, "fork-p2", { kind: "policy", to: "desk", at: Date.now(), send: false, receive: true });

	// 两个通道各入队一条待发消息并同步，触发各自进入持久暂停。
	courierHub.publish({ key: "m-queued", data: { kind: "message", to: "laptop", at: Date.now(), text: "暂停期间待发信件" } });
	tasksHub.publish({ key: "stop-queued", data: { kind: "stop", to: "laptop", at: Date.now(), task: taskD.id } });
	await courierHub.sync();
	await tasksHub.sync();
	assert.match(courierHub.status().problem, /已暂停收发/);
	assert.match(tasksHub.status().problem, /resume <数据目录> tasks/);
	assert.equal(readHubState(join(courierDir, "homes.sqlite")).paused, 1);
	assert.equal(readHubState(join(courierDir, "tasks.sqlite")).paused, 1);

	const tasksStateBefore = readHubState(join(courierDir, "tasks.sqlite"));
	const courierStateBefore = readHubState(join(courierDir, "homes.sqlite"));

	// 1. 仍有分叉时，resume tasks 与 resume 都必须拒绝，不能跳过历史分叉。
	const forkedTasks = await runSetup("courier", homeDir, ["resume", dataDir, "tasks"], [deskToken, laptopToken]);
	assert.equal(forkedTasks.status, 1);
	assert.match(forkedTasks.stderr, /历史记录与本机不一致/);
	assert.equal(readHubState(join(courierDir, "tasks.sqlite")).paused, 1);
	assert.equal(readHubState(join(courierDir, "homes.sqlite")).paused, 1);

	const forkedCourier = await runSetup("courier", homeDir, ["resume", dataDir], [deskToken, laptopToken]);
	assert.equal(forkedCourier.status, 1);
	assert.match(forkedCourier.stderr, /历史记录与本机不一致/);

	// 2. 恢复到正确的完整历史（intact）后：先执行 resume tasks，仅解除 tasks.sqlite 暂停，不影响 homes.sqlite，且不触发发件。
	await restore(srv, srvDir, intact);
	const okTasks = await runSetup("courier", homeDir, ["resume", dataDir, "tasks"], [deskToken, laptopToken]);
	assert.equal(okTasks.status, 0, okTasks.stderr);
	assert.match(okTasks.stdout, /跨设备任务历史记录.*已解除任务通道暂停/);

	assert.deepEqual(
		readHubState(join(courierDir, "tasks.sqlite")),
		{ ...tasksStateBefore, paused: 0 },
		"resume tasks 只应清除 paused，不修改水位与游标",
	);
	assert.deepEqual(
		readHubState(join(courierDir, "homes.sqlite")),
		courierStateBefore,
		"resume tasks 不得影响普通信件 homes.sqlite 的暂停状态",
	);
	assert.equal(
		readSnapshot(srvDir).tasks.some((u) => u.key === "stop-queued"),
		false,
		"resume tasks 命令本身不得触发发件",
	);
	assert.equal(
		readSnapshot(srvDir).courier.some((u) => u.key === "m-queued"),
		false,
		"普通信件待发队列此时也不得被发送",
	);

	// tasks 通道运行中实例自动恢复并补发 stop-queued；此时 courier 仍保持暂停。
	await tasksHub.sync();
	await until(() => tasksHub.status().status === "ready" && tasksHub.status().pending === 0 && tasksHub.live());
	assert.equal(
		readSnapshot(srvDir).tasks.some((u) => u.key === "stop-queued"),
		true,
	);
	await courierHub.sync();
	assert.match(courierHub.status().problem, /已暂停收发/, "普通信件仍应保持暂停直到单独执行 resume");
	assert.equal(
		readSnapshot(srvDir).courier.some((u) => u.key === "m-queued"),
		false,
	);

	// 3. 反向隔离验证：再次让 tasks.sqlite 置为 paused=1，执行原有 resume <data> 仅解除 homes.sqlite，不影响 tasks.sqlite。
	tasksHub.db.exec("UPDATE hub_state SET paused=1");
	const okCourier = await runSetup("courier", homeDir, ["resume", dataDir], [deskToken, laptopToken]);
	assert.equal(okCourier.status, 0, okCourier.stderr);
	assert.match(okCourier.stdout, /与本机一致，已解除暂停/);
	assert.equal(readHubState(join(courierDir, "homes.sqlite")).paused, 0);
	assert.equal(readHubState(join(courierDir, "tasks.sqlite")).paused, 1, "原有 resume 不得误解封 tasks.sqlite");
	assert.equal(
		readSnapshot(srvDir).courier.some((u) => u.key === "m-queued"),
		false,
		"原有 resume 命令本身也不触发发件",
	);

	await courierHub.sync();
	await until(() => courierHub.status().status === "ready" && courierHub.status().pending === 0);
	assert.equal(
		readSnapshot(srvDir).courier.some((u) => u.key === "m-queued"),
		true,
	);
	// 最后把 tasks 再次用 resume tasks 解除并验证收尾正常。
	const okTasksAgain = await runSetup("courier", homeDir, ["resume", dataDir, "tasks"], [deskToken, laptopToken]);
	assert.equal(okTasksAgain.status, 0, okTasksAgain.stderr);
	await tasksHub.sync();
	assert.equal(tasksHub.status().status, "ready");
	assert.equal(tasksHub.live(), true);
});
