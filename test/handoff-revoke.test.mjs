import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { eventually, startHomesServer } from "./homes-roam.mjs";

/** 两端先确认双向授权，再让 desk 在离线时只撤销接收。 */
async function pair(t) {
	const homes = await startHomesServer(t, { manageCleanup: false });
	const hubs = [];
	t.after(async () => {
		for (const hub of hubs) await hub.close();
		await homes.cleanup();
	});
	let single = true;
	const desk = join(homes.root, "desk");
	const laptop = join(homes.root, "laptop");
	for (const [device, dir] of [
		["desk", desk],
		["laptop", laptop],
	])
		configureHub(dir, { url: homes.url, device, token: homes.register(device) });
	const open = async (dir) => {
		const hub = openHub("courier", dir);
		hubs.push(hub);
		const box = new Mailbox(hub, [], () => dir !== desk || single);
		await box.journal.start(30000);
		const access = () => box.handoffAccess().peers[0];
		const set = (send, receive) => {
			const { peer, revision } = access();
			box.handoffPolicy({ peer, revision, send, receive });
		};
		return { hub, box, access, set };
	};
	const a = await open(desk),
		b = await open(laptop);
	for (const node of [a, b]) {
		await node.hub.sync();
		node.box.configure({ session: "", topics: true, notify: true });
		node.set(true, true);
		await node.hub.sync();
	}
	await a.hub.sync();
	await b.hub.sync();
	assert.ok(a.access().canReceive && b.access().canSend);
	await homes.stop();
	a.set(true, false);
	await a.hub.sync();
	assert.equal(a.hub.status().pending, 1);
	const reconnect = async (node) => {
		await homes.restart();
		await eventually(async () => {
			await node.hub.sync();
			return node.hub.live() && !node.hub.status().pending;
		});
		await eventually(async () => {
			await b.hub.sync();
			return b.hub.live() && !b.access().canSend;
		});
	};
	const policies = () =>
		homes
			.snapshot()
			.courier.filter((x) => x.device === "desk" && x.data.kind === "handoffPolicy")
			.map(({ data }) => [data.send, data.receive]);
	return {
		a,
		b,
		homes,
		reconnect,
		policies,
		multi: () => {
			single = false;
		},
		restart: async () => {
			await a.hub.close();
			return open(desk);
		},
	};
}

test("离线撤回接收后实例变为多人，本机不再允许部分授权，必须向服务端提交一次全关", async (t) => {
	const { a, b, multi, reconnect, policies } = await pair(t);
	multi();
	await reconnect(a);
	assert.deepEqual(policies(), [
		[true, true],
		[false, false],
	]);
	assert.equal(a.access().send, false);
	assert.equal(b.access().canReceive, false);
	const session = randomUUID();
	assert.throws(
		() =>
			b.box.handoff(
				{
					key: "demo",
					to: "desk",
					text: "虚构测试",
					checklist: { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" },
				},
				session,
				{ session, conversation: "1", entry: 7 },
			),
		/授权/,
	);
});

test("Hub 已删队列而拒收回调尚未执行时退出，重启回放后补交全关", async (t) => {
	const { a, b, homes, multi, policies, restart } = await pair(t);
	multi();
	let interrupted = false;
	a.hub.onRejected = () => {
		interrupted = true;
	};
	await homes.restart();
	await eventually(async () => {
		await a.hub.sync();
		return interrupted;
	});
	assert.equal(a.hub.status().pending, 0);
	assert.deepEqual(policies(), [[true, true]]);
	const resumed = await restart();
	await eventually(async () => {
		await resumed.hub.sync();
		return resumed.hub.live() && !resumed.hub.status().pending;
	});
	await eventually(async () => {
		await b.hub.sync();
		return b.hub.live() && !b.access().canSend;
	});
	await resumed.hub.sync();
	assert.deepEqual(policies(), [
		[true, true],
		[false, false],
	]);
});

test("重启后先回放排队策略；被取代的部分授权不会覆盖更新的设置", async (t) => {
	const { a, b, reconnect, policies, restart } = await pair(t);
	a.set(true, true);
	a.set(true, false);
	const resumed = await restart();
	await reconnect(resumed);
	assert.deepEqual(policies(), [
		[true, true],
		[true, false],
	]);
	assert.equal(resumed.access().canSend, true);
	assert.equal(b.access().canReceive, true);
});

test("离线停用按任务分信已排队全关，无需再次补交", async (t) => {
	const { a, reconnect, policies, restart } = await pair(t);
	a.box.configure({ session: "", topics: false, notify: false });
	const resumed = await restart();
	await reconnect(resumed);
	assert.deepEqual(policies(), [
		[true, true],
		[false, false],
	]);
});

test("断线期间对端被撤销，恢复后只提交全关，不重试已失效的开启策略", async (t) => {
	const { a, b, homes, policies } = await pair(t);
	await b.hub.close();
	homes.revoke("laptop");
	await homes.restart();
	await eventually(async () => {
		await a.hub.sync();
		return a.hub.live() && !a.hub.status().pending;
	});
	assert.equal(a.access(), undefined);
	const closed = policies();
	assert.ok(closed.length >= 2);
	assert.ok(closed.slice(1).every(([send, receive]) => !send && !receive));
	await a.hub.sync();
	assert.deepEqual(policies(), closed);
});

test("确认后、清除待确认标记前中断，重放已确认策略不会误补全关", async (t) => {
	const { a, homes, policies, reconnect, restart } = await pair(t);
	await reconnect(a);
	const { id } = homes.snapshot().courier.findLast((x) => x.device === "desk" && x.data.kind === "handoffPolicy");
	a.hub.db.prepare("INSERT INTO handoff_unsettled VALUES(?,?)").run("laptop", id);
	const resumed = await restart();
	await resumed.hub.sync();
	assert.equal(resumed.access().canSend, true);
	assert.deepEqual(policies(), [
		[true, true],
		[true, false],
	]);
});
