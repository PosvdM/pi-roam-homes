import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { eventually, startHomesServer } from "./homes-roam.mjs";

const topical = { session: "", notify: false, topics: true };
const checklist = { authorization: "演示", progress: "完成", revision: "v1", changes: "无", files: "齐全" };
const handoff = { kind: "handoff", key: "k", title: "同名任务", text: "请接手", checklist };

/** 在当前进程内用真实的 Hub 和服务连接几台设备，不启动 Pi 实例。 */
async function connect(t, ...names) {
	const homes = await startHomesServer(t, { manageCleanup: false });
	const nodes = names.map((device) => {
		const dir = join(homes.root, device);
		configureHub(dir, { url: homes.url, device, token: homes.register(device) });
		const node = {
			box: undefined,
			async open() {
				node.box = new Mailbox(openHub("courier", dir));
				await node.box.journal.start(0);
			},
			async close() {
				await node.box?.journal.close();
				node.box = undefined;
			},
			async restart() {
				await node.close();
				await node.open();
			},
			state: (id) => node.box.list({ id }).letters[0]?.state,
			act: (id, action, session) => node.box.respond({ id, action, text: `${device} ${action}`, checklist }, session).state,
		};
		return node;
	});
	t.after(async () => {
		for (const node of nodes) await node.close();
		await homes.cleanup();
	});
	for (const node of nodes) {
		await node.open();
		node.box.configure(topical);
	}
	// 服务重启后，首个请求可能用到已断开的旧连接而失败。同步完成一轮才算成功。
	const sync = async (...list) => {
		for (const node of list) {
			const started = Date.now();
			await eventually(async () => {
				await node.box.journal.sync();
				return node.box.status().lastSync >= started;
			});
		}
	};
	await sync(...nodes);
	return { homes, nodes, sync };
}
const steps = (homes, id) =>
	homes
		.snapshot()
		.courier.filter(({ data }) => data.letter === id)
		.map(({ data }) => data.action);

test("Homes 交接：断网时提交的放行和接管不算生效，重启并自动重连后才由服务端确认", async (t) => {
	const {
		homes,
		nodes: [a, b],
		sync,
	} = await connect(t, "desk", "laptop");
	const [sender, receiver] = [randomUUID(), randomUUID()];
	const { id, topic } = a.box.send({ ...handoff, to: "laptop" }, sender);
	await sync(a, b, a);
	b.box.autoLink(topic, receiver);
	b.act(id, "ready", receiver);
	await sync(b, a);
	assert.deepEqual([a.state(id), b.state(id)], ["ready", "ready"]);

	await homes.stop();
	assert.equal(a.act(id, "release", sender), "ready");
	await a.box.journal.sync();
	assert.equal(a.box.status().status, "error");
	await a.restart();
	const offline = a.box.status();
	assert.deepEqual([a.state(id), offline.pending, offline.peers], ["ready", 1, ["laptop"]]);
	assert.throws(() => a.act(id, "cancel", sender), /不允许/);
	assert.throws(() => b.act(id, "take", receiver), /不允许/);
	assert.ok(!steps(homes, id).includes("release"));

	// 此后不手动同步放行，验证两台设备自行重连。
	await homes.restart();
	await eventually(() => a.state(id) === "released" && b.state(id) === "released");

	await homes.stop();
	assert.equal(b.act(id, "take", receiver), "released");
	assert.equal(b.act(id, "take", receiver), "released");
	assert.throws(() => b.act(id, "return", receiver), /不允许/);
	await b.restart();
	const [pending] = b.box.list({ id }, receiver).letters;
	assert.equal(pending.state, "released");
	assert.ok(!pending.steps.some(({ action }) => action === "take"));
	assert.equal(a.state(id), "released");
	assert.ok(!steps(homes, id).includes("take"));

	await homes.restart();
	await eventually(() => a.state(id) === "taken" && b.state(id) === "taken");
	assert.deepEqual(steps(homes, id), ["received", "ready", "release", "take"]);
	assert.deepEqual([a.box.status().pending, b.box.status().pending], [0, 0]);
});

test("Homes 交接竞争：服务端先到为准，落败的步骤撤回，同名任务不受影响", async (t) => {
	const {
		homes,
		nodes: [a, b],
		sync,
	} = await connect(t, "desk", "laptop");
	const tasks = Array.from({ length: 3 }, () => ({ sender: randomUUID(), receiver: randomUUID() }));
	for (const task of tasks) Object.assign(task, a.box.send({ ...handoff, to: "laptop" }, task.sender));
	await sync(a, b, a);
	for (const { topic, receiver } of tasks) assert.equal(b.box.autoLink(topic, receiver), true);
	const [first, second, other] = tasks;

	// 双方断网后各自操作，再依次联网，固定到达服务端的先后。
	const offline = async (act) => {
		await homes.stop();
		act();
		await a.close();
		await b.close();
		await homes.restart();
	};
	await offline(() => {
		assert.equal(a.act(first.id, "cancel", first.sender), "received");
		assert.equal(b.act(first.id, "ready", first.receiver), "received");
		assert.equal(b.act(other.id, "ready", other.receiver), "received");
	});
	await a.open();
	await sync(a);
	await b.open();
	await sync(b, a);
	assert.deepEqual([a.state(first.id), b.state(first.id)], ["cancelled", "cancelled"]);
	assert.deepEqual(steps(homes, first.id), ["received", "cancel"]);
	assert.throws(() => b.act(first.id, "ready", first.receiver), /不允许/);
	assert.deepEqual([a.state(other.id), b.state(other.id)], ["ready", "ready"]);

	await offline(() => {
		assert.equal(a.act(second.id, "cancel", second.sender), "received");
		assert.equal(b.act(second.id, "decline", second.receiver), "received");
	});
	await b.open();
	await sync(b);
	await a.open();
	await sync(a, b);
	assert.deepEqual([a.state(second.id), b.state(second.id)], ["declined", "declined"]);
	assert.deepEqual(steps(homes, second.id), ["received", "decline"]);

	// 被拒的步骤重启后不会重现，其余任务继续完成，各会话只看到自己的信。
	await a.restart();
	await b.restart();
	assert.deepEqual([a.box.status().pending, b.box.status().pending], [0, 0]);
	a.act(other.id, "release", other.sender);
	await sync(a, b);
	b.act(other.id, "take", other.receiver);
	await sync(b, a);
	for (const [node, side] of [
		[a, "sender"],
		[b, "receiver"],
	])
		assert.deepEqual(
			tasks.map((task) => node.box.list({}, task[side]).letters.map(({ id, state }) => [id, state])),
			[[[first.id, "cancelled"]], [[second.id, "declined"]], [[other.id, "taken"]]],
		);
});

test("Homes 受邀设备只能参与寄给自己的信；发给已撤销设备的信撤回，不阻塞后续信件", async (t) => {
	const {
		homes,
		nodes: [a, b, c],
		sync,
	} = await connect(t, "desk", "laptop", "tablet");
	const [s1, s2, s3] = Array.from({ length: 3 }, () => randomUUID());
	const { id, topic } = a.box.send({ ...handoff, to: "laptop" }, s1);
	await sync(a, b);
	b.box.autoLink(topic, s2);
	b.box.send({ kind: "help", key: "k", to: "tablet", text: "请协助核对" }, s2);
	await sync(b, c);
	assert.equal(c.box.autoLink(topic, s3), true);
	assert.equal(c.state(id), undefined);
	assert.throws(() => c.act(id, "ready", s3), /找不到/);
	const joined = c.box.send({ kind: "message", key: "k", to: "desk", text: "已核对" }, s3);
	await sync(c, a);
	assert.equal(a.box.list({ id: joined.id }, s1).letters[0].topic, topic);

	// 名单仍包含 tablet 时排队，联网前撤销该设备。
	await homes.stop();
	const lost = a.box.send({ kind: "message", key: "lost", to: "tablet", text: "无法送达" }, s1);
	const kept = a.box.send({ kind: "message", key: "kept", to: "laptop", text: "正常送达" }, s1);
	homes.revoke("tablet");
	await homes.restart();
	await sync(a, b);
	assert.deepEqual([a.state(lost.id), b.state(kept.id), a.box.status().pending], [undefined, "received", 0]);
	await a.restart();
	assert.equal(a.state(lost.id), undefined);
});
