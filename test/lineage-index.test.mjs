// 分支路径：只沿已收录的分叉点追溯，不混入旁支和截止编号之后的内容。
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { SearchIndex } from "../packages/chronicle/index.ts";
import { lineageOf, parentOf } from "../packages/chronicle/lineage.ts";

const session = "abcdef00-1234-7777-8888-000000000001";
const row = (conversation, entry, { parent, device = "desk", text = `${conversation}-${entry}`, ...rest } = {}) => ({
	device,
	session,
	conversation,
	entry,
	at: 1000 + entry,
	role: entry % 2 ? "user" : "assistant",
	text,
	...(parent && { parent: { conversation: parent[0], entry: parent[1] } }),
	...rest,
});
const open = (t, rows) => {
	const index = new SearchIndex();
	t.after(() => index.close());
	index.add(rows);
	return index;
};
const at = (conversation, entry, rest = {}) => ({ device: "desk", session, conversation, entry, ...rest });
const numbers = ({ messages }) => messages.map(({ entry }) => entry);

/** 根对话 1 在 4 处分出 2，2 在 8 处分出 3。5、6 和 9、10 是旁支。 */
const tree = [
	...[1, 2, 3, 4, 5, 6].map((entry) => row("1", entry)),
	...[7, 8, 9, 10].map((entry) => row("2", entry, { parent: ["1", 4] })),
	...[11, 12].map((entry) => row("3", entry, { parent: ["2", 8] })),
];

test("路径在每级分叉点截断，不含旁支、其他设备和截止编号之后的内容", (t) => {
	const index = open(t, [...tree, row("3", 11, { device: "laptop", text: "另一设备" })]);
	assert.deepEqual(numbers(index.path(at("3", 12))), [1, 2, 3, 4, 7, 8, 11, 12]);
	assert.equal(index.path(at("3", 12)).complete, true);
	assert.ok(index.path(at("3", 12)).messages.every(({ device }) => device === "desk"));
	assert.deepEqual(numbers(index.path(at("3", 11))), [1, 2, 3, 4, 7, 8, 11]);
	// 边界条目没有收录，或位于继承的内容中。
	assert.deepEqual(numbers(index.path(at("3", 10))), [1, 2, 3, 4, 7, 8]);
	assert.deepEqual(numbers(index.path(at("3", 3))), [1, 2, 3]);
	assert.deepEqual(numbers(index.path(at("1", 99))), [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(index.path(at("3", 12, { device: "phone" })), { messages: [], complete: false });
	assert.deepEqual(index.path(at("9", 12)), { messages: [], complete: false });
});

test("按 earlier 继续读取可得到完整路径，条目数和字节预算都有上限", (t) => {
	const index = open(t, tree);
	const found = [];
	let next = at("3", 12);
	for (let i = 0; next && i < 10; i++) {
		const page = index.path({ ...next, limit: 3 });
		assert.ok(page.messages.length <= 3);
		found.unshift(...numbers(page));
		next = page.earlier && at(page.earlier.conversation, page.earlier.entry);
	}
	assert.deepEqual(found, [1, 2, 3, 4, 7, 8, 11, 12]);

	const many = open(
		t,
		Array.from({ length: 60 }, (_, i) => row("1", i + 1)),
	);
	assert.equal(many.path(at("1", 60)).messages.length, 20);
	assert.equal(many.path(at("1", 60, { limit: 999 })).messages.length, 30);
	const large = open(
		t,
		Array.from({ length: 6 }, (_, i) => row("1", i + 1, { text: "长".repeat(40_000) })),
	);
	const page = large.path(at("1", 6));
	assert.deepEqual(numbers(page), [5, 6]);
	assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 321 * 1024);
	assert.deepEqual(page.earlier, { conversation: "1", entry: 4 });
});

test("没有分支来源的旧档案只读本对话，后续消息补上来源后恢复", (t) => {
	const index = open(t, [...tree.slice(0, 6), row("2", 7), row("2", 8)]);
	assert.deepEqual(numbers(index.path(at("2", 8))), [7, 8]);
	assert.equal(index.path(at("2", 8)).complete, false);
	index.add([row("2", 9, { parent: ["1", 4] })]);
	assert.deepEqual(numbers(index.path(at("2", 9))), [1, 2, 3, 4, 7, 8, 9]);
	// 撤回带来源的消息后，来源一并失效。
	index.drop([row("2", 9)]);
	assert.deepEqual(numbers(index.path(at("2", 9))), [7, 8]);
	// 已有消息补上来源时更新版本，重复写入不更新。
	const before = index.revision("desk", session);
	index.add([row("2", 8, { parent: ["1", 4] })]);
	const after = index.revision("desk", session);
	assert.notEqual(after, before);
	index.add([row("2", 8, { parent: ["1", 4] }), row("2", 8)]);
	assert.equal(index.revision("desk", session), after);
	index.remove("desk", session);
	assert.deepEqual(index.path(at("2", 9)), { messages: [], complete: false });
	index.add([row("2", 10)]);
	assert.deepEqual(numbers(index.path(at("2", 10))), [10]);
});

test("来源互相矛盾或成环时只读本对话，父对话未收录时标为不完整", (t) => {
	const conflict = open(t, [...tree, row("2", 13, { parent: ["1", 2] })]);
	assert.deepEqual(numbers(conflict.path(at("2", 13))), [7, 8, 9, 10, 13]);
	assert.equal(conflict.path(at("2", 13)).complete, false);
	const loop = open(t, [row("2", 7, { parent: ["3", 5] }), row("3", 4, { parent: ["2", 3] }), row("3", 5, { parent: ["2", 3] })]);
	assert.deepEqual(
		loop.path(at("2", 7)).messages.map(({ entry }) => entry),
		[7],
	);
	assert.equal(loop.path(at("2", 7)).complete, false);
	const orphan = open(t, [row("3", 11, { parent: ["2", 8] })]);
	assert.deepEqual(numbers(orphan.path(at("3", 11))), [11]);
	assert.equal(orphan.path(at("3", 11)).complete, false);

	// 过长的链有上限，不会一直追溯。
	const deep = lineageOf((conversation) => ({ conversation: String(Number(conversation) + 1), entry: 5 }), {
		conversation: "2",
		entry: 9,
	});
	assert.equal(deep.segments.length, 512);
	assert.equal(deep.complete, false);
	assert.deepEqual(
		lineageOf((id) => (id === "2" ? { conversation: "1", entry: 0 } : undefined), { conversation: "2", entry: 9 }),
		{ segments: [{ conversation: "2", after: 0, through: 9 }], complete: true },
	);
});

test("页面附带的来源格式有误或与消息矛盾时忽略", () => {
	const page = { kind: "page", session, conversation: "2", messages: [{ entry: 7 }] };
	assert.deepEqual(parentOf({ ...page, parent: { conversation: "1", entry: 0, extra: 1 } }), { conversation: "1", entry: 0 });
	for (const parent of [
		undefined,
		null,
		"1",
		{},
		{ conversation: "2", entry: 4 },
		{ conversation: "", entry: 4 },
		{ conversation: "x".repeat(101), entry: 4 },
		{ conversation: "1", entry: -1 },
		{ conversation: "1", entry: 1.5 },
		{ conversation: "1", entry: 7 },
	])
		assert.equal(parentOf({ ...page, parent }), undefined, JSON.stringify(parent));
});

test("单分支翻页与原时间线互不影响，定位编号处可以没有消息", (t) => {
	const index = open(t, tree);
	const { segments } = index.lineage("desk", session, { conversation: "3", entry: Number.MAX_SAFE_INTEGER });
	const read = (direction, options = {}) => index.messages({ device: "desk", session, direction, segments, ...options });
	const older = read("older", { limit: 3 });
	assert.deepEqual([numbers(older), older.hasBefore, older.hasAfter], [[8, 11, 12], true, false]);
	const before = read("older", { limit: 9, cursor: { entry: 8, conversation: "2" } });
	assert.deepEqual([numbers(before), before.hasBefore, before.hasAfter], [[1, 2, 3, 4, 7], false, true]);
	const newer = read("newer", { limit: 2, cursor: { entry: 4, conversation: "1" } });
	assert.deepEqual([numbers(newer), newer.hasBefore, newer.hasAfter], [[7, 8], true, true]);
	const around = read("around", { limit: 4, cursor: { entry: 10, conversation: "3" } });
	assert.deepEqual([numbers(around), around.hasBefore, around.hasAfter], [[7, 8, 11, 12], true, false]);
	const none = read("newer", { cursor: { entry: 12, conversation: "3" } });
	assert.deepEqual([numbers(none), none.hasBefore, none.hasAfter], [[], true, false]);
	assert.equal(numbers(index.messages({ device: "desk", session, direction: "older" })).length, tree.length);
});
