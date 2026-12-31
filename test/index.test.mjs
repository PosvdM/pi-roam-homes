import assert from "node:assert/strict";
import { test } from "node:test";
import { SearchIndex } from "../packages/chronicle/index.ts";

const row = (entry, text, more = {}) => ({
	device: "d1",
	session: "s1",
	conversation: "c1",
	entry,
	at: 1000 + entry,
	role: "user",
	text,
	...more,
});

function open(t, rows = []) {
	const index = new SearchIndex();
	t.after(() => index.close());
	index.add(rows);
	return index;
}

const entries = (rows) => rows.map((found) => found.entry);

test("中文长词、短词和多词查询", (t) => {
	const index = open(t, [row(1, "今天修复了检索模块的错误"), row(2, "检索结果为空"), row(3, "模块已部署"), row(4, "𠮷野家")]);
	const find = (query) => entries(index.search({ query }));
	assert.deepEqual(find("检索模块"), [1]);
	assert.deepEqual(find("检索"), [2, 1]);
	assert.deepEqual(find("错"), [1]);
	assert.deepEqual(find("模块 检索"), [1]);
	assert.deepEqual(find("检索模块 错误"), [1]);
	assert.deepEqual(find("检索模块　部署"), []);
	assert.deepEqual(find("𠮷野"), [4]);
	assert.deepEqual(find("𠮷野家"), [4]);
	assert.deepEqual(find("索检"), []);
	assert.deepEqual(find(""), []);
	assert.deepEqual(entries(index.search({ query: "", from: 1002, to: 1004 })), [3, 2]);
	assert.deepEqual(find(" \n\t"), []);
});

test("长短词都不区分大小写", (t) => {
	const index = open(t, [row(1, "SQLite 与 Ünïcode İstanbul"), row(2, "ÀÉ")]);
	for (const query of ["sqlite", "SQ", "ÜNÏCODE", "ün", "İstanbul", "İs"]) {
		assert.deepEqual(entries(index.search({ query })), [1], query);
	}
	assert.deepEqual(entries(index.search({ query: "àé" })), [2]);
	assert.equal(index.search({ query: "sqlite" })[0].text, "SQLite 与 Ünïcode İstanbul");
});

test("符号、FTS 语法和 SQL 片段按字面匹配", (t) => {
	const texts = ["C++ 100% a_b", '他说"你好吗"', "'; DROP TABLE rows; --", "foo* OR bar NEAR(x)", "前\0后面的文字", "普通文字"];
	const index = open(
		t,
		texts.map((text, entry) => row(entry, text)),
	);
	const cases = [
		["C++", [0]],
		["++", [0]],
		["0%", [0]],
		["%", [0]],
		["_", [0]],
		["a_b", [0]],
		["a%b", []],
		['"你好吗"', [1]],
		['"', [1]],
		['"""', []],
		["'; DROP TABLE rows; --", [2]],
		["' OR 1=1 --", []],
		["foo*", [3]],
		["fo*", []],
		["bar OR nothing", []],
		["NEAR(x)", [3]],
		["后面的文字", [4]],
		["前\0后", [4]],
		["folded:普通", []],
	];
	for (const [query, expected] of cases) assert.deepEqual(entries(index.search({ query })), expected, query);
	assert.equal(index.search({ query: "普通" }).length, 1);
	assert.equal(index.read({ ...row(4), radius: 0 })[0].text, texts[4]);
});

test("大量查询词", (t) => {
	const words = Array.from({ length: 2000 }, (_, i) => `词${i}`);
	const index = open(t, [row(1, words.join(" ")), row(2, "词1")]);
	assert.deepEqual(entries(index.search({ query: words.join(" ") })), [1]);
});

test("重复写入幂等，更新后旧内容不可检索", (t) => {
	const index = open(t, [row(1, "原来的内容"), row(1, "原来的内容")]);
	index.add([row(1, "原来的内容")]);
	assert.equal(index.search({ query: "原来的内容" }).length, 1);
	index.add([row(1, "更新后文字", { role: "assistant", at: 5 })]);
	assert.deepEqual(index.search({ query: "原来的" }), []);
	assert.deepEqual(index.search({ query: "原来" }), []);
	assert.deepEqual(index.search({ query: "更新后" }), [row(1, "更新后文字", { role: "assistant", at: 5 })]);
});

test("批次中有无效消息时整批回滚", (t) => {
	const index = open(t);
	assert.throws(() => index.add([row(1, "有效的消息"), row(2, "无效的消息", { role: "system" })]));
	assert.deepEqual(index.search({ query: "的消息" }), []);
	index.add([row(1, "有效的消息")]);
	assert.equal(index.search({ query: "的消息" }).length, 1);
});

test("只删除指定设备的指定会话", (t) => {
	const others = [row(2, "共同内容", { session: "s2" }), row(3, "共同内容", { device: "d2" })];
	const index = open(t, [row(1, "共同内容"), row(4, "共同内容", { conversation: "c2" }), ...others]);
	index.remove("d1", "s1");
	index.remove("d1", "不存在");
	assert.deepEqual(entries(index.search({ query: "共同内容" })), [3, 2]);
	assert.deepEqual(entries(index.search({ query: "共同" })), [3, 2]);
	index.add([row(1, "另一段话")]);
	assert.deepEqual(entries(index.search({ query: "共同内容" })), [3, 2]);
	assert.deepEqual(entries(index.search({ query: "另一段" })), [1]);
});

test("设备和时间范围过滤", (t) => {
	const index = open(t, [
		row(1, "过滤测试", { at: 100 }),
		row(2, "过滤测试", { at: 200 }),
		row(3, "过滤测试", { at: 300 }),
		row(4, "过滤测试", { at: 200, device: "d2" }),
	]);
	for (const query of ["过滤", "过滤测试"]) {
		assert.deepEqual(entries(index.search({ query, from: 100, to: 300 })), [2, 4, 1]);
		assert.deepEqual(entries(index.search({ query, from: 200 })), [3, 2, 4]);
		assert.deepEqual(entries(index.search({ query, to: 0 })), []);
		assert.deepEqual(entries(index.search({ query, device: "d2" })), [4]);
	}
});

test("结果顺序与写入顺序无关，limit 默认 10、最多 30", (t) => {
	const rows = Array.from({ length: 40 }, (_, i) => row(i, "排序测试", { at: 1000 + (i % 4), device: `d${i % 3}` }));
	const forward = open(t, rows);
	const backward = open(t, rows.toReversed());
	for (const query of ["排序", "排序测试"]) {
		const all = forward.search({ query, limit: 100 });
		assert.equal(all.length, 30);
		assert.deepEqual(backward.search({ query, limit: 30 }), all);
		assert.deepEqual(forward.search({ query }), all.slice(0, 10));
		assert.deepEqual(forward.search({ query, limit: 3 }), all.slice(0, 3));
		assert.deepEqual(forward.search({ query, limit: -1 }), []);
	}
});

test("片段包含命中处，长度不超过 480，不拆开代理对", (t) => {
	const filler = "😀".repeat(1000);
	const index = open(t, [
		row(1, `目标词${filler}`),
		row(2, `${filler}目标词${filler}`),
		row(3, `a${filler}目标词${filler}`),
		row(4, `${filler}目标词`),
		row(5, "短文目标词"),
	]);
	for (const query of ["目标", "目标词"]) {
		const found = index.search({ query });
		assert.equal(found.length, 5);
		for (const { entry, text } of found) {
			assert.ok(text.includes("目标词"), `${entry}`);
			assert.ok(text.length <= 480, `${entry}: ${text.length}`);
			assert.ok(text.isWellFormed(), `${entry}`);
			assert.equal(text.startsWith("…"), entry >= 2 && entry <= 4);
			assert.equal(text.endsWith("…"), entry <= 3);
		}
	}
	const long = "长".repeat(600);
	index.add([row(6, `开头${long}`)]);
	assert.ok(index.search({ query: long })[0].text.length <= 480);
});

test("读取相邻消息的原文", (t) => {
	const long = "原文".repeat(1000);
	const rows = Array.from({ length: 20 }, (_, i) => row(i * 10, `${i}${long}`));
	const index = open(t, [
		...rows.toReversed(),
		row(101, "其他对话", { conversation: "c2" }),
		row(102, "其他设备", { device: "d2" }),
	]);
	const read = (entry, radius) => index.read({ device: "d1", session: "s1", conversation: "c1", entry, radius });
	assert.deepEqual(read(100), rows.slice(8, 13));
	assert.deepEqual(read(100, 0), [rows[10]]);
	assert.deepEqual(read(100, 50), rows.slice(4, 17));
	assert.deepEqual(read(0, 1), rows.slice(0, 2));
	assert.deepEqual(read(190, 1), rows.slice(18));
	assert.deepEqual(read(105), []);
});

test("可以重复关闭", () => {
	const index = new SearchIndex();
	index.close();
	index.close();
	assert.throws(() => index.search({ query: "内容" }));
});
