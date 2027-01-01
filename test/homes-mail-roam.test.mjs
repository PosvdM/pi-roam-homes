import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { init } from "../packages/core/config.ts";
import { Backoff } from "../packages/courier/backoff.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { ctx, entriesOf, eventually, twoHomes, workspaceSession } from "./homes-roam.mjs";

test("失败重试按项延长间隔，最长 5 分钟，设置变化后立即重试", () => {
	const backoff = new Backoff();
	const waits = [];
	let now = 1000;
	for (let i = 0; i < 8; i++) {
		assert.equal(backoff.waiting("a", 1, now), false);
		backoff.failed("a", 1, now);
		const start = now;
		while (backoff.waiting("a", 1, now)) now += 1000;
		waits.push((now - start) / 1000);
	}
	assert.deepEqual(waits, [6, 12, 24, 48, 96, 192, 300, 300]);
	backoff.failed("a", 1, now);
	assert.deepEqual(
		[backoff.waiting("a", 1, now), backoff.waiting("b", 1, now), backoff.waiting("a", 2, now)],
		[true, false, false],
	);
	backoff.failed("a", 2, now);
	assert.deepEqual([backoff.waiting("a", 2, now + 5999), backoff.waiting("a", 2, now + 6000)], [true, false]);
	backoff.failed("a", 2, now);
	backoff.clear("a");
	assert.equal(backoff.waiting("a", 2, now), false);
});

test("信使实例：不启动已共享的会话，其他提醒照常；Homes 配置无效时报错且不改用旧模式", async (t) => {
	const { a, b, homes } = await twoHomes(t, "courier", Inbox);
	const token = homes.register("phone");
	const post = async (key, data) => {
		const response = await fetch(`${homes.url}/v1/courier`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-homes-checkpoint": "0" },
			body: JSON.stringify({ key, data: { at: Date.now(), to: "laptop", kind: "message", ...data } }),
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("x-homes-checkpoint"), "0");
		return `phone/${key}`;
	};
	const status = () => b.call("manage", "status");
	const received = (id) =>
		eventually(
			async () => (await b.call("use", "list", { id })).letters,
			(letters) => letters.length === 1,
		);

	await t.test("新增邀请后不再启动会话进程，设置变化后重试", async () => {
		const by = await owner(b.server, ctx);
		const store = await thingsStore(b.server.host, ctx);
		const topics = ["共享任务", "私人任务"].map((title) => ({ title, topic: `phone/${randomUUID()}` }));
		// 关闭按任务分信时收到的主题不会自动建会话，可以直接绑定带脚本模型的会话。
		for (const [i, topic] of topics.entries()) await received(await post(`first${i}`, { ...topic, text: "首封" }));
		await b.call("manage", "route", { topics: true, session: "", notify: false });
		const [shared, own] = [
			await workspaceSession(b, store.pi, ["已提醒"], { name: "共享" }),
			await workspaceSession(b, store.pi, ["已提醒"], { name: "私人" }),
		];
		await b.call("manage", "link", { topic: topics[0].topic, session: shared.session });
		await b.call("manage", "link", { topic: topics[1].topic, session: own.session });
		const { invite } = await store.createInvite(
			{ workspace: shared.session, role: "viewer", by: { kind: "person", person: by.person } },
			ctx,
		);
		const running = async () => shared.session in (await b.server.workers(ctx));
		assert.equal(await running(), false);
		await b.call("manage", "route", { topics: true, session: "", notify: true });
		for (const [i, topic] of topics.entries()) await received(await post(`second${i}`, { ...topic, text: "正文不应出现" }));

		const woken = (session) =>
			eventually(
				() => entriesOf(b, session),
				(items) => items.some((entry) => entry.kind === "pi.assistant"),
			);
		// 观察时间超过三轮投递。期间不读取共享会话的条目，读取也会启动它的进程。
		let started = false;
		const watch = (async () => {
			for (const end = Date.now() + 11_000; Date.now() < end; await wait(50)) started ||= await running();
		})();
		const entries = await woken(own.session);
		assert.match(JSON.stringify(entries), /信使有新信件/);
		assert.doesNotMatch(JSON.stringify(entries), /正文不应出现/);
		await watch;
		assert.equal(started, false, "不能启动已共享的会话");
		const info = await status();
		assert.equal(info.status, "error");
		assert.match(info.problem, /提醒未送达/);

		const client = await b.server.client(by, ctx);
		await client.root(
			async (root) =>
				withTicks(await root.get(Workspace, { workspace: shared.session }), "share").revokeInvite(
					{ invite, removePeople: false },
					root,
				),
			ctx,
		);
		await b.call("manage", "route", { topics: true, session: "", notify: true });
		assert.match(JSON.stringify(await woken(shared.session)), /信使有新信件/);
		await eventually(status, (value) => value.status === "ready" && value.problem === "");
	});

	await t.test("配置损坏或缓存属于其他设备时标明 Homes，不读取旧配置", async () => {
		const path = join(a.dir, "homes.json");
		const config = JSON.parse(await readFile(path, "utf8"));
		init("courier", a.dir, "desk", { folder: homes.root });
		for (const text of ["{", "{}", JSON.stringify({ ...config, device: "phone", token })]) {
			await writeFile(path, text);
			await a.restart();
			const info = await a.call("manage", "status");
			assert.deepEqual([info.status, info.transport, info.device, info.devices], ["error", "homes", "", []]);
			assert.match(info.problem, /Homes/);
			assert.doesNotMatch(info.problem, /密钥/);
			assert.ok(!info.problem.includes(token));
			await assert.rejects(a.call("use", "list"));
			await assert.rejects(a.call("manage", "route", { session: "", notify: false }));
		}
		await writeFile(path, JSON.stringify(config));
		await a.restart();
		const info = await eventually(
			() => a.call("manage", "status"),
			(value) => value.status === "ready",
		);
		assert.deepEqual([info.transport, info.device], ["homes", "desk"]);
	});
});
