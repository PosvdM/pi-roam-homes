import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Mailbox } from "../packages/courier/mailbox.ts";
import { Reminders } from "../packages/courier/notice.ts";
import { outcome } from "../packages/courier/post.ts";
import { Topics } from "../packages/courier/topics.ts";

/** 用真实信箱和投递记录。信件投影、授权和网络由测试控制。 */
function setup(t) {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	const box = new Mailbox({
		channel: "courier",
		live: () => true,
		supportsContinuity: () => true,
		db,
		device: "desk",
		devices: () => [],
		status: () => ({}),
		atomic: (fn) => fn(),
	});
	box.configure({ topics: true, notify: true, session: "" });
	const topics = new Topics(db);
	const bind = () => {
		const topic = topics.create("desk", randomUUID());
		topics.add(topic);
		return topic;
	};
	const items = new Map();
	const pending = new Set();
	const denied = new Set();
	box.journal.items = () => [...items.values()];
	box.journal.get = (id) => items.get(id);
	box.automatic = (id) => !denied.has(id);
	box.fresh = () => true;
	box.offered = (id) => items.get(id)?.offered;
	box.pendingContinuation = (session) => [...pending].filter((id) => box.card(id, session));
	box.continued = (id) => pending.delete(id);

	const add = (topic, key, action = "arrived", offered = true) => {
		const outgoing = ["ready", "take", "decline", "return"].includes(action);
		const from = outgoing ? "desk" : "laptop";
		const id = `${from}/${key}`;
		const letter = {
			id,
			from,
			to: outgoing ? "laptop" : "desk",
			topic: topic.id,
			kind: "handoff",
			text: "机密正文",
			title: "机密标题",
			steps: [],
			state: "received",
		};
		const set = (action) => {
			const step = action === "taken" ? "take" : action === "arrived" ? "received" : action;
			const steps = [{ action: step, from: action === "taken" || action === "arrived" ? "desk" : "laptop", text: "机密进展" }];
			const value = { ...letter, steps, state: outcome[step] };
			items.set(id, { letter: value, latest: value, verified: true, offered });
		};
		set(action);
		return { id, set };
	};
	const queue = new Reminders();
	const delivered = [];
	const place = async (card, valid) => {
		if (!valid()) return false;
		delivered.push(card);
		return true;
	};
	const tick = async (put = place, generation = 1) => {
		const warning = queue.tick(box, generation, put, () => true);
		await queue.close();
		return warning;
	};
	const inputs = () => delivered.filter((c) => c.text);
	const cards = () => delivered.filter((c) => !c.text);
	return { box, bind, add, tick, place, inputs, cards, pending, denied };
}

test("同主题的放行、自动来信和普通信独立确认；离线不发自动提示，恢复后逐封复核", async (t) => {
	const { box, bind, add, tick, inputs, cards } = setup(t);
	const topic = bind();
	const old = add(topic, "old", "release");
	const next = add(topic, "next");
	// 本机已提交空回执，但服务端尚未确认。原信已送达，提醒不必等回执。
	const item = box.journal.get(next.id);
	item.letter = { ...item.letter, state: "sent", steps: [] };
	const manual = add(topic, "manual", "arrived", false);
	box.fresh = () => false;
	await tick();
	assert.deepEqual(
		cards().map((c) => c.ref.id),
		[old.id, next.id, manual.id],
	);
	assert.equal(inputs().length, 1);
	assert.match(inputs()[0].text, /不要自动交接/);
	assert.doesNotMatch(inputs()[0].text, /机密|manual|handoff_status/);
	box.fresh = () => true;
	await tick();
	await tick();
	await tick();
	assert.deepEqual(
		inputs().map((c) => [c.ref.id, c.update]),
		[
			[manual.id, false],
			[old.id, true],
			[next.id, false],
		],
	);
	assert.match(inputs()[1].text, /已放行/);
	assert.match(inputs()[2].text, /已授权的接续请求/);
	for (const input of inputs().slice(1)) {
		assert.ok(input.text.includes(`posvdm__courier__inbox__handoff_status({id:"${input.ref.id}"})`));
		assert.match(input.text, /不轮询/);
		assert.doesNotMatch(input.text, /机密/);
	}
	assert.equal(cards().length, 3);
});

test("放行在投递中失效时不入队；接手确认超时后只补一次专用提醒", async (t) => {
	const { bind, add, tick, inputs, cards, place, pending } = setup(t);
	const topic = bind();
	const letter = add(topic, "take", "release");
	const late = add(topic, "late", "taken");
	await tick(async (card, current) => {
		if (card.text) letter.set("taken");
		return place(card, current);
	});
	await tick();
	assert.deepEqual(inputs(), []);
	assert.equal(cards().length, 2);
	pending.add(late.id);
	await tick(async () => false);
	assert.ok(pending.has(late.id));
	await tick();
	await tick();
	assert.equal(pending.size, 0);
	assert.equal(inputs().length, 1);
	assert.equal(inputs()[0].update, true);
	assert.match(inputs()[0].text, /已获服务端确认/);
	assert.match(inputs()[0].text, /laptop\/late/);
});

test("撤权和异常编号不能触发自动提醒，回执和接管确认不唤醒，拒绝、退回和取消仍通知", async (t) => {
	const { bind, add, tick, inputs, cards, denied, place } = setup(t);
	const topic = bind();
	const ready = add(topic, "ok", "ready");
	const revoked = add(topic, "revoked");
	add(topic, 'malformed"\n');
	add(topic, "done", "take");
	await tick();
	assert.equal(inputs().length, 1);
	assert.match(inputs()[0].text, /已准备接手/);
	ready.set("received");
	await tick(async (card, current) => {
		denied.add(revoked.id);
		return place(card, current);
	});
	await tick();
	assert.equal(inputs().length, 1);
	for (const action of ["decline", "return", "cancel"]) {
		add(topic, action, action);
		await tick();
		assert.match(inputs().at(-1).text, /不要自动交接/);
		assert.equal(inputs().at(-1).update, true);
	}
	assert.equal(inputs().length, 4);
	assert.equal(cards().length, 3);
});

test("慢会话和失败不阻挡其他会话，重试使用同一个键；忙时只写一次主卡", async (t) => {
	const { bind, add, tick, inputs, cards, place } = setup(t);
	const list = Array.from({ length: 6 }, (_, n) => add(bind(), `k${n}`));
	const attempts = [];
	const put = async (card, current) => {
		if (!card.text) return place(card, current);
		if (card.ref.id === list[0].id) {
			attempts.push(card.requestId);
			throw new Error("投递失败");
		}
		if (card.ref.id !== list[5].id) return false;
		return place(card, current);
	};
	await tick(put);
	assert.equal(await tick(put), true);
	assert.deepEqual(
		inputs().map((c) => c.ref.id),
		[list[5].id],
	);
	assert.equal(cards().length, 6);
	await tick(put, 2);
	assert.equal(attempts.length, 2);
	assert.equal(attempts[0], attempts[1]);
	await tick(place, 3);
	await tick(place, 3);
	assert.equal(cards().length, 6);
	assert.equal(inputs().length, 6);
});
