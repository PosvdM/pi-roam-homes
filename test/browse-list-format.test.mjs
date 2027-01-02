// 编年史列表展示格式化与摘录辅助函数的纯单元测试。
import assert from "node:assert/strict";
import test from "node:test";
import {
	buildExcerpt,
	cleanPreview,
	dayKeyOf,
	deviceKindOf,
	formatClock,
	formatDayHeader,
	parseTitleAttachment,
} from "../packages/chronicle/page-list-format.ts";

test("parseTitleAttachment：折叠通用图片附件前缀，保留有意义名、纯附件名、中间附件和搜索命中", () => {
	assert.deepEqual(parseTitleAttachment("@image.png 信使运行排查", []), {
		hasAttachmentIcon: true,
		display: "信使运行排查",
		full: "@image.png 信使运行排查",
	});
	assert.deepEqual(parseTitleAttachment("@1798729838389_d.png 记忆摘要功能", []), {
		hasAttachmentIcon: true,
		display: "记忆摘要功能",
		full: "@1798729838389_d.png 记忆摘要功能",
	});
	assert.deepEqual(parseTitleAttachment("@c51d1593-image.png @Screenshot_2026-12-31.jpg 多图说明", []), {
		hasAttachmentIcon: true,
		display: "多图说明",
		full: "@c51d1593-image.png @Screenshot_2026-12-31.jpg 多图说明",
	});
	// 有意义的文件名保留原文。
	assert.deepEqual(parseTitleAttachment("@architecture.png 系统边界评审", []), {
		hasAttachmentIcon: false,
		display: "@architecture.png 系统边界评审",
		full: "@architecture.png 系统边界评审",
	});
	// 非图片扩展名保留原文。
	assert.deepEqual(parseTitleAttachment("@image.pdf 扫描件", []), {
		hasAttachmentIcon: false,
		display: "@image.pdf 扫描件",
		full: "@image.pdf 扫描件",
	});
	// 仅含附件名时保留原文，避免标题变空。
	assert.deepEqual(parseTitleAttachment("@image.png", []), {
		hasAttachmentIcon: false,
		display: "@image.png",
		full: "@image.png",
	});
	// 出现在正文中间的附件名不折叠。
	assert.deepEqual(parseTitleAttachment("我刷到一张图 @1798744528249_d.jpg", []), {
		hasAttachmentIcon: false,
		display: "我刷到一张图 @1798744528249_d.jpg",
		full: "我刷到一张图 @1798744528249_d.jpg",
	});
	// 搜索关键词命中附件前缀时展开原文，以便高亮露出。
	assert.deepEqual(parseTitleAttachment("@image.png 信使运行排查", ["image.png"]), {
		hasAttachmentIcon: false,
		display: "@image.png 信使运行排查",
		full: "@image.png 信使运行排查",
	});
});

test("cleanPreview：净化常见 Markdown 符号并保持 HTML 纯文本，搜索词被清理时回退原文", () => {
	assert.equal(
		cleanPreview("## 进度\n- **会话分支** 与 `一键继续` 参见 [说明](https://example.invalid/a)\n> 已通过", []),
		"进度 会话分支 与 一键继续 参见 说明 已通过",
	);
	// HTML 标签保留为字面量纯文本，不解析或静默吞掉脚本文本。
	const unsafe = cleanPreview("<script>alert(1)</script> **安全文本**", []);
	assert.ok(unsafe.includes("<script>alert(1)</script>") && unsafe.includes("安全文本"));
	// 标识符中的双下划线保持原样，不误当作 Markdown 粗体剥离。
	const xssSample =
		"<script>window.__browseXssTriggered='script';</script><a href=\"javascript:window.__browseXssTriggered='js'\">链接</a>";
	assert.equal(cleanPreview(xssSample, []), xssSample);
	assert.equal(
		cleanPreview("对比 foo__bar、baz__qux 与 __init__ / __proto__ 的行为", []),
		"对比 foo__bar、baz__qux 与 __init__ / __proto__ 的行为",
	);
	assert.equal(cleanPreview("检查 __dirname 与 __filename 变量", []), "检查 __dirname 与 __filename 变量");
	// 真正的 Markdown 双下划线强调仍正常净化。
	assert.equal(cleanPreview("__重要提醒__ 与 __strong emphasis__ 已核对", []), "重要提醒 与 strong emphasis 已核对");
	// 若搜索词包含 Markdown 语法本身（例如 `**`），不破坏匹配。
	assert.equal(cleanPreview("确认 **0.2.0** 已发布", ["**0.2.0**"]), "确认 **0.2.0** 已发布");
});

test("buildExcerpt：短标题保留完整，长标题前裁露出命中，支持正则元字符和代理对安全", () => {
	// 短标题命中在末尾时不裁掉开头字母。
	const shortTitle = buildExcerpt("pi-roam 发布核对 2026-12-31", ["2026-12-31", "--port"], {
		clip: true,
		lead: 12,
		keepStartWidth: 36,
	});
	assert.equal(shortTitle.clippedStart, false);
	assert.equal(shortTitle.segments.map((s) => s.text).join(""), "pi-roam 发布核对 2026-12-31");
	assert.deepEqual(
		shortTitle.segments.filter((s) => s.hit).map((s) => s.text),
		["2026-12-31"],
	);

	// 长标题命中靠后时前裁并保留命中词可见。
	const longTitle = buildExcerpt("关于跨设备编年史归档与多端增量同步稳定性排查记录 2026-12-31", ["2026-12-31"], {
		clip: true,
		lead: 12,
		keepStartWidth: 36,
	});
	assert.equal(longTitle.clippedStart, true);
	const longTitleJoined = longTitle.segments.map((s) => s.text).join("");
	assert.ok(longTitleJoined.includes("2026-12-31"));
	assert.ok(
		longTitleJoined.indexOf("2026-12-31") <= 14,
		`长标题命中词应靠前露出，实际位置：${longTitleJoined.indexOf("2026-12-31")}`,
	);

	// 裁剪量极小时不为了 1~2 个字符强行加省略号。
	const tinyCut = buildExcerpt("ab 很长很长很长很长很长很长很长很长目标词", ["很长很长很长很长很长很长很长很长目标词"], {
		clip: true,
		lead: 1,
		keepStartWidth: 10,
	});
	assert.equal(tinyCut.clippedStart, false);

	const long = "前文铺垫内容很多很多很多很多很多很多很多很多很多很多，这里才出现目标词北极星指标以及后续说明。";
	const excerpt = buildExcerpt(long, ["北极星指标"], { clip: true, lead: 10 });
	assert.equal(excerpt.clippedStart, true);
	const joined = excerpt.segments.map((s) => s.text).join("");
	assert.ok(joined.includes("北极星指标"));
	assert.ok(joined.indexOf("北极星指标") <= 16, `命中词应靠前露出，实际位置：${joined.indexOf("北极星指标")}`);
	assert.deepEqual(
		excerpt.segments.filter((s) => s.hit).map((s) => s.text),
		["北极星指标"],
	);

	// 正则元字符只匹配字面量，不误匹配干扰项。
	const meta = buildExcerpt("前缀 [a+b]*(c.d)?^$|\\k/v 与干扰 aabccdd", ["[a+b]*(c.d)?^$|\\k/v"], { clip: true });
	assert.deepEqual(
		meta.segments.filter((s) => s.hit).map((s) => s.text),
		["[a+b]*(c.d)?^$|\\k/v"],
	);

	// 含 emoji 代理对时不拆坏字符。
	const emojiText = `${"😀".repeat(15)}目标词`;
	const emojiExcerpt = buildExcerpt(emojiText, ["目标词"], { clip: true, lead: 7 });
	for (const seg of emojiExcerpt.segments) {
		assert.equal(seg.text, seg.text.toWellFormed(), "截断不应产生孤立代理对");
	}
});

test("日期分组与时刻格式化：覆盖今天、昨天、同年、跨年与双语", () => {
	const now = new Date(2027, 0, 2, 15, 30, 0).getTime();
	const today = new Date(2027, 0, 2, 3, 5, 0).getTime();
	const yesterday = new Date(2027, 0, 1, 23, 59, 0).getTime();
	const lastYear = new Date(2026, 11, 31, 9, 8, 0).getTime();
	assert.equal(dayKeyOf(today), "2027-01-02");
	assert.equal(formatClock(today), "03:05");
	assert.equal(formatClock(yesterday), "23:59");
	assert.deepEqual(formatDayHeader(today, now, "zh-Hans", { today: "今天", yesterday: "昨天" }), {
		main: "今天",
		sub: "1月2日 周六",
	});
	assert.deepEqual(formatDayHeader(yesterday, now, "zh-Hans", { today: "今天", yesterday: "昨天" }), {
		main: "昨天",
		sub: "1月1日 周五",
	});
	assert.deepEqual(formatDayHeader(lastYear, now, "zh-Hans", { today: "今天", yesterday: "昨天" }), {
		main: "2026年12月31日",
		sub: "周四",
	});
	const enHeader = formatDayHeader(today, now, "en", { today: "Today", yesterday: "Yesterday" });
	assert.equal(enHeader.main, "Today");
	assert.ok(enHeader.sub.length > 0);
});

test("deviceKindOf：识别常见设备名并稳定回退", () => {
	assert.equal(deviceKindOf("mac"), "mac");
	assert.equal(deviceKindOf("mbp-16"), "mac");
	assert.equal(deviceKindOf("vps"), "cloud");
	assert.equal(deviceKindOf("home-server"), "cloud");
	assert.equal(deviceKindOf("iphone-16"), "phone");
	assert.equal(deviceKindOf("desk-win"), "win");
	assert.equal(deviceKindOf("desk-alpha"), "win");
});
