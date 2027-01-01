import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { RetentionLink } from "../packages/chronicle/retention-link.ts";
import { homesPaths } from "../packages/core/homes.ts";
import { configureHub, openHub, resumeHub } from "../packages/core/hub.ts";
import { permanentKey } from "../packages/core/retention-wire.ts";
import { activateRetention } from "../services/homes/activate.mjs";
import { readSnapshot, registerDevice, startHomes } from "../services/homes/server.mjs";

const page = (session) => ({
	kind: "page",
	session,
	conversation: "main",
	messages: [{ entry: 1, at: 1, role: "user", text: "虚构消息" }],
});
const forget = (session) => ({ key: `forget-${session}`, data: { kind: "forget", session } });

async function until(check, message = "等待超时") {
	for (let i = 0; i < 1000; i++) {
		if (await check()) return;
		await delay(10);
	}
	assert.fail(typeof message === "function" ? message() : message);
}

/** 真实的 Homes 服务，记录客户端请求。intercept 可代替服务端答复，或用 gate 扣住请求。 */
async function setup(t, { active = true } = {}) {
	const base = mkdtempSync(join(tmpdir(), "retention-link-"));
	const dir = join(base, "server");
	const file = join(dir, "homes-server.sqlite");
	const closing = [];
	const gates = [];
	const original = globalThis.fetch;
	const world = { base, dir, file, url: "", log: [], intercept: undefined, own: (fn) => closing.push(fn) };
	globalThis.fetch = async (url, options = {}) => {
		const { pathname } = new URL(url);
		world.log.push(`${options.method ?? "GET"} ${pathname}`);
		return (await intercepted(pathname, options)) ?? original(url, options);
	};
	/** 与真实的 fetch 一样，请求中止时立即结束。否则关闭通道会一直等待被扣住的请求。 */
	const intercepted = async (pathname, options) => {
		if (!world.intercept) return;
		const { signal } = options;
		signal?.throwIfAborted();
		const aborted = Promise.withResolvers();
		const abort = () => aborted.reject(signal.reason);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			return await Promise.race([world.intercept(pathname, options), aborted.promise]);
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	};
	/** 在 intercept 中调用 pass 扣住请求，直到 release。测试结束时自动放行。 */
	world.gate = () => {
		const { promise, resolve } = Promise.withResolvers();
		let held = false;
		const gate = {
			pass() {
				held = true;
				return promise;
			},
			arrived: () => until(() => held, "请求未到达"),
			release: resolve,
		};
		gates.push(gate);
		return gate;
	};
	world.gets = (path) => world.log.filter((line) => line === `GET ${path}`).length;
	let running;
	let port = 0;
	world.stop = async () => {
		await running?.close();
		running = undefined;
	};
	world.start = async () => {
		running = await startHomes({ dir, port });
		// 等待同端口重启后旧 keep-alive 连接完成关闭通知。
		if (port) await delay(50);
		world.url = running.url;
		port = Number(new URL(running.url).port);
	};
	t.after(async () => {
		for (const gate of gates) gate.release();
		const restore = () => {
			globalThis.fetch = original;
		};
		const remove = () => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		// 某一步失败时继续清理，以免影响同一进程中的其他测试。
		const errors = [];
		for (const fn of [...closing.reverse(), restore, world.stop, remove]) {
			try {
				await fn();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length) throw new AggregateError(errors, "清理失败");
	});
	const tokens = Object.fromEntries(["desk", "laptop"].map((name) => [name, registerDevice(dir, name)]));
	if (active) activateRetention({ dir, empty: true });
	await world.start();
	world.activate = async () => {
		await world.stop();
		activateRetention({ dir, empty: true });
		await world.start();
	};
	world.rows = () => {
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			return db
				.prepare("SELECT device,session FROM updates WHERE channel='retention' ORDER BY seq")
				.all()
				.map((row) => `${row.device}/${row.session}`);
		} finally {
			db.close();
		}
	};
	world.posts = () => world.log.filter((line) => line === `POST ${homesPaths.retention}`).length;
	/** 绕过客户端直接提交，用于模拟本机尚未得知的服务端状态。 */
	world.post = async (device, channel, key, data) => {
		const response = await original(world.url + homesPaths[channel], {
			method: "POST",
			headers: { authorization: `Bearer ${tokens[device]}`, "x-homes-checkpoint": "0" },
			body: JSON.stringify({ key, data }),
		});
		assert.equal(response.status, 200);
		await response.body.cancel();
	};
	/** 一台设备的编年史通道和永久收录连接。permanent 代替本机保存的永久收录结论。 */
	world.device = async (name, { start = true, archived = true } = {}) => {
		const target = join(base, name);
		configureHub(target, { url: world.url, device: name, token: tokens[name] });
		const archive = openHub("chronicle", target);
		const permanent = new Set();
		const stats = { changed: 0 };
		const link = new RetentionLink({
			dir: target,
			archive,
			allowed: (session) => permanent.has(session),
			changed: () => {
				stats.changed++;
			},
		});
		const close = async () => {
			await link.close();
			await archive.close();
		};
		closing.push(close);
		if (archived) await archive.start(() => {});
		if (start) await link.start();
		return {
			dir: target,
			token: tokens[name],
			archive,
			link,
			permanent,
			stats,
			close,
			keep(session) {
				permanent.add(session);
				link.keep(session);
			},
			async add(session) {
				archive.publish({ key: `page-${session}`, data: page(session) });
				await until(() => archive.status().pending === 0);
			},
			confirmed: (session) => until(() => link.state(name, session) === "confirmed", "标记未确认"),
		};
	};
	return world;
}
const refusal = (status, error, options) =>
	new Response(JSON.stringify({ error }), {
		status,
		headers: { "x-homes-protocol": "1", "x-homes-checkpoint": options.headers["x-homes-checkpoint"] },
	});
/** 超时未完成时报错，避免卡住整个测试进程。 */
async function within(promise, message) {
	const timer = new AbortController();
	const late = delay(5000, undefined, { signal: timer.signal }).then(() => assert.fail(message));
	try {
		return await Promise.race([promise, late]);
	} finally {
		timer.abort();
		late.catch(() => {});
	}
}
const online = (link) => until(() => link.ready(), "未就绪");

test("测试中途失败时，被扣住的请求不阻塞关闭和清理", async (t) => {
	const original = globalThis.fetch;
	const hooks = [];
	const world = await setup({ after: (fn) => hooks.push(fn) });
	const clean = async () => {
		for (const fn of hooks.splice(0)) await fn();
	};
	t.after(clean);
	const [desk, laptop] = [await world.device("desk"), await world.device("laptop")];
	for (const { link } of [desk, laptop]) {
		link.sync();
		await online(link);
	}
	const gate = world.gate();
	world.intercept = () => gate.pass();
	void desk.archive.sync();
	desk.link.sync();
	await gate.arrived();
	// 没有放行时，关闭会中止请求。
	await within(desk.close(), "关闭被请求阻塞");
	world.own(() => {
		throw new Error("虚构的关闭失败");
	});
	void laptop.archive.sync();
	laptop.link.sync();
	await assert.rejects(within(clean(), "清理被请求阻塞"), { message: "清理失败" });
	assert.equal(globalThis.fetch, original);
	assert.equal(existsSync(world.base), false);
});

test("服务端未启用时不阻塞、不报错、不声称已同步，启用后自动连接并送达", async (t) => {
	const world = await setup(t, { active: false });
	const [session, other] = [randomUUID(), randomUUID()];
	const desk = await world.device("desk");
	await desk.add(session);
	desk.keep(session);
	assert.deepEqual(
		[desk.link.state("desk", session), desk.link.state("desk", other), desk.link.state("laptop", session)],
		["local", "unknown", "unknown"],
	);
	desk.link.sync();
	await delay(50);
	assert.equal(desk.link.ready(), false);
	assert.deepEqual(desk.link.status(), { pending: 0, problem: "" });
	assert.equal(existsSync(join(desk.dir, "retention.sqlite")), false);
	assert.equal(desk.stats.changed, 0);
	assert.ok(!world.log.some((line) => line.endsWith(homesPaths.retention)));

	await world.activate();
	await until(async () => {
		await desk.archive.sync();
		return desk.archive.supportsRetention();
	});
	await online(desk.link);
	assert.ok(desk.stats.changed > 0, "可用后通知调用方重新提交");
	desk.link.keep(session);
	await desk.confirmed(session);
	assert.deepEqual(world.rows(), [`desk/${session}`]);
});

test("已有缓存但服务端未启用时保留标记，不显示为故障", async (t) => {
	const world = await setup(t, { active: false });
	const session = randomUUID();
	const first = await world.device("desk");
	await first.add(session);
	await first.close();
	await openHub("retention", first.dir).close();

	const before = world.gets(homesPaths.devices);
	const desk = await world.device("desk");
	desk.keep(session);
	// 编年史通道启动和收到通知时各请求一次，第三次来自永久收录通道。
	await until(() => world.gets(homesPaths.devices) >= before + 3);
	assert.equal(desk.link.state("desk", session), "pending");
	assert.equal(desk.link.ready(), false);
	assert.deepEqual(desk.link.status(), { pending: 1, problem: "" });
	assert.ok(!world.log.some((line) => line.endsWith(homesPaths.retention)));
	await world.activate();
	desk.link.sync();
	await desk.confirmed(session);
	assert.deepEqual(world.rows(), [`desk/${session}`]);
});

test("标记在各设备可见，同号会话互不影响，重复提交不产生请求或通知", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const [desk, laptop] = [await world.device("desk"), await world.device("laptop")];
	for (const device of [desk, laptop]) {
		await device.add(session);
		device.link.sync();
		await online(device.link);
	}
	const before = laptop.stats.changed;
	desk.keep(session);
	assert.equal(desk.link.state("desk", session), "pending");
	await desk.confirmed(session);
	await until(() => laptop.link.state("desk", session) === "confirmed");
	assert.equal(laptop.link.state("laptop", session), "unknown");
	assert.equal(laptop.stats.changed, before, "其他设备的标记不触发本机处理");

	const [posts, changed] = [world.posts(), desk.stats.changed];
	for (let i = 0; i < 3; i++) desk.link.keep(session);
	desk.link.sync();
	await delay(100);
	assert.deepEqual([world.posts(), desk.stats.changed], [posts, changed]);
	// 非会话 ID 只按未知处理。
	assert.equal(desk.link.state("desk", "x"), "unknown");
});

test("断线重启后先恢复已确认的标记，重新连通前不就绪", async (t) => {
	const world = await setup(t);
	const [session, later] = [randomUUID(), randomUUID()];
	const first = await world.device("desk");
	for (const id of [session, later]) await first.add(id);
	first.link.sync();
	await online(first.link);
	first.keep(session);
	await first.confirmed(session);
	await first.close();
	await world.stop();

	const desk = await world.device("desk");
	assert.equal(desk.link.state("desk", session), "confirmed", "本机状态丢失时也能恢复");
	assert.equal(desk.link.ready(), false);
	assert.equal(desk.stats.changed, 0);
	desk.keep(later);
	await until(() => desk.link.status().problem !== "");
	assert.match(desk.link.status().problem, /^永久收录：无法连接/);
	assert.deepEqual([desk.link.state("desk", later), desk.link.status().pending], ["pending", 1]);

	await world.start();
	desk.link.sync();
	await desk.confirmed(later);
	await online(desk.link);
	assert.ok(desk.stats.changed >= 2, "就绪和确认都通知");
	assert.equal(desk.link.status().problem, "");

	// 运行中断线也不再就绪，恢复后再次通知。
	await world.stop();
	desk.link.sync();
	await until(() => !desk.link.ready());
	const before = desk.stats.changed;
	await world.start();
	desk.link.sync();
	await until(() => desk.stats.changed > before);
	assert.equal(desk.link.ready(), true);
});

test("缓存丢失后从服务端取回本机标记，取回前不就绪", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const first = await world.device("desk");
	await first.add(session);
	first.link.sync();
	await online(first.link);
	first.keep(session);
	await first.confirmed(session);
	await first.close();
	rmSync(join(first.dir, "retention.sqlite"));

	const gate = world.gate();
	world.intercept = async (path) => {
		if (path === homesPaths.retention) await gate.pass();
	};
	const desk = await world.device("desk");
	await until(() => desk.archive.supportsRetention());
	desk.link.sync();
	await gate.arrived();
	// 编年史通道此时照常同步，不影响结果。
	const before = world.gets(homesPaths.chronicle);
	await desk.archive.sync();
	assert.ok(world.gets(homesPaths.chronicle) > before);
	assert.equal(desk.archive.live(), true);
	assert.deepEqual([desk.link.ready(), desk.link.state("desk", session)], [false, "unknown"]);
	gate.release();
	await online(desk.link);
	assert.equal(desk.link.state("desk", session), "confirmed");
});

test("归档页未到时标记保持待发，页面确认后送达", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const desk = await world.device("desk");
	await until(() => desk.archive.supportsRetention());
	desk.link.sync();
	await online(desk.link);
	const before = desk.stats.changed;
	desk.keep(session);
	await until(() => world.posts() === 1);
	desk.link.sync();
	await delay(50);
	assert.deepEqual([world.posts(), desk.stats.changed], [1, before]);
	assert.equal(desk.link.state("desk", session), "pending");
	assert.deepEqual(desk.link.status(), { pending: 1, problem: "" });
	await desk.add(session);
	desk.link.sync();
	await desk.confirmed(session);
});

test("离线期间禁录或撤销的标记在联网后不发送，也不进入备份", async (t) => {
	const world = await setup(t);
	const [forgotten, revoked, kept] = [randomUUID(), randomUUID(), randomUUID()];
	const first = await world.device("desk");
	for (const id of [forgotten, revoked, kept]) await first.add(id);
	first.link.sync();
	await online(first.link);
	await world.stop();
	for (const id of [forgotten, revoked, kept]) first.keep(id);
	assert.equal(first.link.status().pending, 3);
	first.archive.publish(forget(forgotten));
	first.permanent.delete(revoked);
	assert.deepEqual(
		[forgotten, revoked, kept].map((id) => first.link.state("desk", id)),
		["unknown", "unknown", "pending"],
	);
	await first.close();

	// allowed 仍把禁录的会话视为永久，由禁录标记拦下。
	const desk = await world.device("desk", { start: false });
	desk.permanent.add(forgotten).add(kept);
	await world.start();
	await desk.link.start();
	desk.link.sync();
	void desk.archive.sync();
	await desk.confirmed(kept);
	await until(() => desk.link.status().pending === 0);
	assert.equal(world.posts(), 1, "禁录和撤销的标记没有发出");
	assert.deepEqual(world.rows(), [`desk/${kept}`]);
	assert.equal(readSnapshot(world.dir).retention.permanent.length, 1);
	desk.link.keep(forgotten);
	desk.link.keep(revoked);
	assert.equal(desk.link.status().pending, 0);

	// 重新永久收录后可以再次提交。
	desk.keep(revoked);
	await desk.confirmed(revoked);
	assert.equal(readSnapshot(world.dir).retention.permanent.length, 2);
});

test("禁录优先于在途和已确认的标记，其他设备同样如此", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const [desk, laptop] = [await world.device("desk"), await world.device("laptop")];
	await desk.add(session);
	for (const { link } of [desk, laptop]) {
		link.sync();
		await online(link);
	}
	const gate = world.gate();
	world.intercept = async (path, options) => {
		if (path === homesPaths.retention && options.method === "POST") await gate.pass();
	};
	desk.keep(session);
	await gate.arrived();
	assert.equal(world.posts(), 1);
	// 标记已经发出，无法撤回。禁录使它在本机和备份中都不生效。
	desk.archive.publish(forget(session));
	assert.equal(desk.link.state("desk", session), "unknown");
	gate.release();
	await until(() => desk.archive.status().pending === 0 && desk.link.status().pending === 0);
	await until(() => laptop.archive.db.prepare("SELECT 1 FROM hub_updates WHERE kind='forget'").get() !== undefined);
	for (const { link } of [desk, laptop]) assert.equal(link.state("desk", session), "unknown");
	assert.deepEqual(readSnapshot(world.dir).retention.permanent, []);
});

test("服务端已禁录而本机尚未得知时，只提交一次", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const desk = await world.device("desk");
	await desk.add(session);
	desk.link.sync();
	await online(desk.link);
	// 编年史通道正常，但禁录标记还在拉取途中。
	const gate = world.gate();
	world.intercept = async (path) => {
		if (path === homesPaths.chronicle) await gate.pass();
	};
	void desk.archive.sync();
	await gate.arrived();
	const { key, data } = forget(session);
	await world.post("desk", "chronicle", key, data);
	const before = desk.stats.changed;
	desk.keep(session);
	await until(() => desk.link.status().pending === 0);
	for (let i = 0; i < 3; i++) desk.link.keep(session);
	await delay(50);
	assert.deepEqual([world.posts(), desk.stats.changed], [1, before]);
	assert.deepEqual([desk.link.state("desk", session), desk.link.status().problem], ["local", ""]);
	gate.release();
	await until(() => desk.link.state("desk", session) === "unknown");
});

for (const [condition, slow] of [
	["", undefined],
	["（网络较慢）", (method) => (method === "GET" ? delay(30) : undefined)],
	[
		"（事件循环繁忙）",
		() => {
			const end = performance.now() + 15;
			while (performance.now() < end);
		},
	],
])
	test(`服务端异常拒收时保留标记并提示，恢复后送达${condition}`, async (t) => {
		const world = await setup(t);
		const session = randomUUID();
		const desk = await world.device("desk");
		await desk.add(session);
		desk.link.sync();
		await online(desk.link);
		// 只记录调用，仍执行真实的同步。返回的 Promise 在整次同步结束后完成。
		const syncs = t.mock.method(Object.getPrototypeOf(desk.archive), "sync").mock;
		let refused;
		world.intercept = async (path, options) => {
			const method = options.method ?? "GET";
			await slow?.(method);
			if (refused && path === homesPaths.retention && method === "POST") return refusal(...refused, options);
		};
		let stage;
		let before;
		let attempts;
		const begin = (name) => {
			stage = name;
			before = world.posts();
			attempts = 0;
		};
		const warned = () => /1 项永久标记未被/.test(desk.link.status().problem);
		const explain = (text) => () =>
			`${stage} 阶段${text}：${JSON.stringify({
				attempts,
				posts: world.posts() - before,
				state: desk.link.state("desk", session),
				pending: desk.link.status().pending,
				warned: warned(),
				archiveLive: desk.archive.live(),
				ready: desk.link.ready(),
			})}`;
		// 同步期间再次调用只会并入当前同步，不重发刚被拒收的标记。因此等它结束后，仍未提交才再次发起。
		const resend = async () => {
			while (attempts < 5) {
				attempts++;
				desk.link.sync();
				const call = syncs.calls.at(-1);
				assert.equal(call?.this.channel, "retention");
				let done = false;
				void call.result.then(() => {
					done = true;
				});
				await until(() => done, explain("同步未结束"));
				if (world.posts() > before) return;
			}
			assert.fail(explain("未重新提交")());
		};
		for (const [status, error] of [
			[400, "invalid"],
			[403, "forbidden"],
			[409, "conflict"],
		]) {
			refused = [status, error];
			begin(status);
			desk.keep(session);
			await resend();
			await until(() => world.posts() > before && warned(), explain("未提示拒收"));
			assert.equal(desk.link.state("desk", session), "pending", explain("标记未保留")());
			assert.ok(world.posts() - before <= 2, explain("连续重复提交")());
		}
		refused = undefined;
		begin("恢复");
		await resend();
		await until(() => desk.link.state("desk", session) === "confirmed", explain("标记未确认"));
		await until(() => desk.link.status().problem === "", explain("提示未清除"));
	});

test("历史分叉时暂停且不就绪，手动同步不解除，恢复历史并核对后继续", async (t) => {
	const world = await setup(t);
	const [session, later] = [randomUUID(), randomUUID()];
	const desk = await world.device("desk");
	for (const id of [session, later]) await desk.add(id);
	desk.link.sync();
	await online(desk.link);
	const copy = () => {
		const target = join(world.base, `${randomUUID()}.sqlite`);
		const db = new DatabaseSync(world.file, { readOnly: true });
		db.prepare("VACUUM INTO ?").run(target);
		db.close();
		return target;
	};
	const restore = async (source) => {
		await world.stop();
		for (const name of readdirSync(world.dir)) rmSync(join(world.dir, name));
		copyFileSync(source, world.file);
		await world.start();
	};
	const old = copy();
	desk.keep(session);
	await desk.confirmed(session);
	const intact = copy();
	await restore(old);
	desk.keep(later);
	desk.link.sync();
	await until(() => /已暂停收发.*resume <数据目录> retention/.test(desk.link.status().problem));
	assert.equal(desk.link.ready(), false);
	assert.deepEqual([desk.link.state("desk", session), desk.link.state("desk", later)], ["confirmed", "pending"]);

	await restore(intact);
	const posts = world.posts();
	desk.link.sync();
	await delay(100);
	assert.deepEqual([desk.link.ready(), world.posts()], [false, posts]);
	await resumeHub("retention", desk.dir);
	desk.link.sync();
	await desk.confirmed(later);
	await online(desk.link);
});

test("缓存打不开时不影响归档，提示并在修复后重试", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	mkdirSync(join(world.base, "desk"));
	const desk = await world.device("desk", { start: false });
	const file = join(desk.dir, "retention.sqlite");
	writeFileSync(file, "不是数据库，仅用于测试".repeat(100));
	await desk.link.start();
	await desk.add(session);
	desk.keep(session);
	assert.match(desk.link.status().problem, /无法打开 retention\.sqlite/);
	assert.deepEqual([desk.link.ready(), desk.link.state("desk", session)], [false, "local"]);
	rmSync(file);
	await until(() => desk.archive.supportsRetention());
	desk.link.sync();
	await online(desk.link);
	assert.equal(desk.link.status().problem, "");
	desk.link.keep(session);
	await desk.confirmed(session);
});

test("关闭或中止后不再发送和通知，可重复关闭，未送达的标记留待下次", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const first = await world.device("desk");
	await first.add(session);
	first.link.sync();
	await online(first.link);
	const gate = world.gate();
	world.intercept = async (path, options) => {
		if (path === homesPaths.retention && options.method === "POST") await gate.pass();
	};
	first.keep(session);
	await gate.arrived();
	assert.equal(world.posts(), 1);
	const before = first.stats.changed;
	await Promise.all([first.link.close(), first.link.close()]);
	world.intercept = undefined;
	first.link.keep(session);
	first.link.sync();
	await delay(50);
	assert.deepEqual([first.link.ready(), first.link.state("desk", session)], [false, "unknown"]);
	assert.deepEqual(first.link.status(), { pending: 0, problem: "" });
	assert.deepEqual([world.posts(), first.stats.changed], [1, before]);
	await first.close();

	const abort = new AbortController();
	const desk = await world.device("desk", { start: false });
	desk.permanent.add(session);
	await desk.link.start(abort.signal);
	await desk.confirmed(session);
	abort.abort();
	assert.equal(desk.link.ready(), false);
	await assert.rejects(desk.link.start(abort.signal), { name: "AbortError" });
});

test("编年史通道单独分叉暂停时，标记照常拉取但推迟发送，跨重启保留，恢复后各发送一次", async (t) => {
	const world = await setup(t);
	const [queued, added, remote] = [randomUUID(), randomUUID(), randomUUID()];
	const [first, laptop] = [await world.device("desk"), await world.device("laptop")];
	for (const id of [queued, added]) await first.add(id);
	await laptop.add(remote);
	for (const { link } of [first, laptop]) {
		link.sync();
		await online(link);
	}
	world.intercept = (path, options) => (path === homesPaths.chronicle ? refusal(409, "history_changed", options) : undefined);
	await first.archive.sync();
	assert.match(first.archive.status().problem, /已暂停收发/);
	world.intercept = undefined;
	assert.equal(first.link.ready(), false, "永久收录通道可用也不算就绪");
	first.keep(queued);
	const before = world.gets(homesPaths.retention);
	first.link.sync();
	await until(() => world.gets(homesPaths.retention) > before);
	laptop.keep(remote);
	await laptop.confirmed(remote);
	first.link.sync();
	await until(() => first.link.state("laptop", remote) === "confirmed");
	const posts = world.posts();
	assert.deepEqual(first.link.status(), { pending: 1, problem: "" });
	// 推迟期间不连续请求。
	await delay(100);
	const quiet = world.log.length;
	await delay(300);
	assert.ok(world.log.length - quiet <= 2);
	// 以前的拒绝提示须保留到所有者手动同步。
	await first.close();
	const cache = new DatabaseSync(join(first.dir, "retention.sqlite"));
	cache.prepare("INSERT INTO hub_rejected VALUES('desk/old',NULL,'{}','虚构原因')").run();
	cache.close();

	const desk = await world.device("desk");
	desk.permanent.add(queued);
	desk.keep(added);
	await delay(300);
	assert.deepEqual(
		[queued, added].map((id) => desk.link.state("desk", id)),
		["pending", "pending"],
	);
	assert.deepEqual([world.posts(), desk.link.ready(), desk.stats.changed], [posts, false, 0]);

	await resumeHub("chronicle", desk.dir);
	void desk.archive.sync();
	for (const id of [queued, added]) await desk.confirmed(id);
	await online(desk.link);
	assert.equal(world.posts(), posts + 2);
	assert.ok(desk.stats.changed >= 3, "恢复就绪和两次确认都通知");
	assert.match(desk.link.status().problem, /虚构原因/);
});

test("编年史通道故障后自行恢复时随即补发，恢复前手动同步也不发送", async (t) => {
	const world = await setup(t);
	const [session, forgotten] = [randomUUID(), randomUUID()];
	const desk = await world.device("desk");
	for (const id of [session, forgotten]) await desk.add(id);
	desk.link.sync();
	await online(desk.link);
	world.intercept = (path) => (path === homesPaths.chronicle ? new Response("", { status: 502 }) : undefined);
	await desk.archive.sync();
	for (const id of [session, forgotten]) desk.keep(id);
	for (let i = 0; i < 3; i++) {
		desk.link.sync();
		await delay(50);
	}
	assert.deepEqual([world.posts(), desk.link.ready()], [0, false]);
	assert.deepEqual(desk.link.status(), { pending: 2, problem: "" });
	// 推迟期间禁录的会话，恢复后不发送标记。
	desk.archive.publish(forget(forgotten));
	const before = desk.stats.changed;
	const started = performance.now();
	world.intercept = undefined;
	await desk.confirmed(session);
	await until(() => desk.link.status().pending === 0);
	assert.ok(performance.now() - started < 10_000, "不等下一次定时同步");
	assert.equal(world.posts(), 1);
	assert.ok(desk.stats.changed > before);
	assert.equal(desk.link.ready(), true);
	assert.equal(desk.archive.status().pending, 0);
	assert.equal(readSnapshot(world.dir).retention.permanent.length, 1);
});

test("就绪和发送不依赖两个通道的启动先后，且要求编年史通道支持永久收录", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const first = await world.device("desk");
	await first.add(session);
	first.link.sync();
	await online(first.link);
	await world.stop();
	first.keep(session);
	await first.close();
	await world.start();

	const before = world.gets(homesPaths.retention);
	const desk = await world.device("desk", { archived: false });
	desk.permanent.add(session);
	await until(() => world.gets(homesPaths.retention) > before);
	await delay(100);
	assert.deepEqual([world.posts(), desk.link.ready(), desk.link.state("desk", session)], [0, false, "pending"]);

	// 首次拉取未完成时仍推迟。
	const gate = world.gate();
	world.intercept = async (path) => {
		if (path === homesPaths.chronicle) await gate.pass();
	};
	desk.archive.supportsRetention = () => false;
	await desk.archive.start(() => {});
	await gate.arrived();
	desk.link.sync();
	await delay(100);
	assert.equal(world.posts(), 0);
	gate.release();
	await until(() => desk.archive.live());
	desk.link.sync();
	await delay(100);
	assert.deepEqual([world.posts(), desk.link.ready(), desk.stats.changed], [0, false, 0]);
	delete desk.archive.supportsRetention;
	await desk.archive.sync();
	await desk.confirmed(session);
	await online(desk.link);
	assert.equal(world.posts(), 1);
	assert.ok(desk.stats.changed >= 2);
});

test("逐条发送前核对编年史通道，在途的标记不撤回，其余的推迟", async (t) => {
	const world = await setup(t);
	const [inflight, next] = [randomUUID(), randomUUID()];
	const desk = await world.device("desk");
	for (const id of [inflight, next]) await desk.add(id);
	desk.link.sync();
	await online(desk.link);
	const gate = world.gate();
	world.intercept = async (path, options) => {
		if (path === homesPaths.chronicle) return refusal(409, "history_changed", options);
		if (path === homesPaths.retention && options.method === "POST") await gate.pass();
	};
	for (const id of [inflight, next]) desk.keep(id);
	await gate.arrived();
	assert.equal(world.posts(), 1);
	await desk.archive.sync();
	assert.equal(desk.archive.live(), false);
	gate.release();
	await desk.confirmed(inflight);
	await delay(100);
	assert.deepEqual([world.posts(), desk.link.state("desk", next)], [1, "pending"]);
	assert.deepEqual(world.rows(), [`desk/${inflight}`]);
});

test("canPush 只用于永久收录通道，返回 false 或抛错时保留队列，wake 后补发", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const desk = await world.device("desk", { start: false });
	let calls = 0;
	const closed = () => {
		calls++;
		return false;
	};
	desk.archive.canPush = closed;
	await desk.add(session);
	for (const [channel, data] of [
		["courier", { kind: "message", to: "laptop", at: 1, text: "虚构信件" }],
		["tasks", { kind: "policy", to: "laptop", at: 1, send: true, receive: false }],
	]) {
		// 信使使用自己的设备目录。
		const dir = join(world.base, "courier");
		configureHub(dir, { url: world.url, device: "desk", token: desk.token });
		const hub = openHub(channel, dir);
		world.own(() => hub.close());
		hub.canPush = closed;
		await hub.start(() => {});
		hub.publish({ key: "a", data });
		await until(() => hub.status().pending === 0 && hub.status().status === "ready");
	}
	assert.equal(calls, 0);

	const hub = openHub("retention", desk.dir);
	world.own(() => hub.close());
	const rejected = [];
	hub.onRejected = (item) => rejected.push(item.id);
	hub.canPush = closed;
	await hub.start(() => {});
	hub.publish({ key: permanentKey(session), data: { kind: "permanent", session } });
	await until(() => calls > 0);
	hub.canPush = () => {
		throw new Error("虚构故障");
	};
	await hub.sync();
	assert.deepEqual([hub.status().pending, hub.status().problem, hub.live(), world.posts()], [1, "", true, 0]);
	hub.canPush = () => true;
	hub.wake();
	await until(() => hub.status().pending === 0);
	assert.deepEqual([world.posts(), rejected], [1, []]);
});

test("编年史通道不调用 beforePush，永久收录通道未设置时全部发送", async (t) => {
	const world = await setup(t);
	const session = randomUUID();
	const desk = await world.device("desk", { start: false });
	let calls = 0;
	desk.archive.beforePush = () => {
		calls++;
		return false;
	};
	await desk.add(session);
	assert.equal(calls, 0);
	const hub = openHub("retention", desk.dir);
	world.own(() => hub.close());
	await hub.start(() => {});
	hub.publish({ key: permanentKey(session), data: { kind: "permanent", session } });
	await until(() => hub.status().pending === 0);
	assert.deepEqual(world.rows(), [`desk/${session}`]);
});
