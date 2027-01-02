// 编年史正式页面端到端测试共用的虚构档案数据集、真实 Homes 灌数器与最小模拟“定时任务”替身插件。
// 仅使用虚构账号、虚构设备和本地回环地址，不读取宿主机真实配置、备份或外部网络。
import assert from "node:assert/strict";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homesPaths } from "../packages/core/homes.ts";
import { activateRetention } from "../services/homes/activate.mjs";
import { registerDevice, startHomes } from "../services/homes/server.mjs";

/** 模拟“定时任务”独立种子插件的 kind 名称。 */
export const SCHEDULED_STUB_KIND = "test.scheduled-stub.tasks";

/** 虚构同步设备列表。 */
export const FICTIONAL_DEVICES = ["desk-alpha", "laptop-beta", "studio-gamma"];

/** 跨设备同名同 session ID 防串线与分支标记样本。 */
export const SHARED_SESSION_ID = "11111111-1111-4111-8111-111111111111";
export const SHARED_SESSION_TITLE = "部署核对";
export const ALPHA_ONLY_MARKER = "ALPHA-DEVICE-ONLY-101";
export const ALPHA_BRANCH_MARKER = "ALPHA-BRANCH-CONVERSATION-102";
export const BETA_ONLY_MARKER = "BETA-DEVICE-ONLY-202";

/** 全文搜索定位与多页消息翻页样本（62 条消息，第 30 条命中）。 */
export const SEARCH_SESSION_ID = "22222222-2222-4222-8222-222222222222";
export const SEARCH_SESSION_TITLE = "周度复盘记录";
export const SEARCH_KEYWORD = "北极星指标";
export const SEARCH_HIT_ENTRY = 30;
export const SEARCH_FIRST_TEXT = "复盘开头消息-ENTRY-01";
export const SEARCH_HIT_TEXT = "本轮核对北极星指标与离线恢复记录，确认第 30 条消息定位准确。";
export const SEARCH_LAST_TEXT = "复盘结尾消息-ENTRY-62";

/** 仅标题命中样本（正文不含关键词）。 */
export const TITLE_SESSION_ID = "33333333-3333-4333-8333-333333333333";
export const TITLE_KEYWORD = "灯塔巡检";
export const TITLE_SESSION_TITLE = `${TITLE_KEYWORD}汇总`;
export const TITLE_BODY_TEXT = "正文仅记录设备日常状态，不含标题关键词。";

/** 超长原文（单会话超 320KB 预算触发分页）与无空格长串样本。 */
export const LONG_SESSION_ID = "44444444-4444-4444-8444-444444444444";
export const LONG_SESSION_TITLE = "超长原文排查";
export const LONG_OLD_MARKER = "LONG-EARLIER-MESSAGE-001";
export const LONG_HEAD_MARKER = "LONG-LATEST-HEAD-MARKER-004";
export const LONG_TAIL_MARKER = "LONG-LATEST-TAIL-MARKER-999";
export const LONG_UNBROKEN_TOKEN = `UNBROKEN-SEGMENT-${"0123456789abcdef".repeat(8)}`;

/** 不安全 HTML / 外链图片 / 脚本探针样本。 */
export const UNSAFE_SESSION_ID = "55555555-5555-4555-8555-555555555555";
export const UNSAFE_SESSION_TITLE = "外链与脚本安全测试";
export const UNSAFE_SAFE_TEXT = "安全纯文本可见正文-SAFE-PLAIN-777";

/** 连字符、正则元字符与中文混合搜索高亮回归样本。 */
export const SPECIAL_SEARCH_SESSION_ID = "66666666-6666-4666-8666-666666666666";
export const SPECIAL_SEARCH_TITLE = "pi-roam 发布核对 2026-12-31";
export const SPECIAL_META_TERM = "[a+b]*(c.d)?^$|\\k/v";
export const SPECIAL_ZH_TERM = "星港校验";
export const SPECIAL_SEARCH_ENTRY_1 = `启动参数：--port 8080，字面量 ${SPECIAL_META_TERM}（干扰项 aabccdd），中文验证：${SPECIAL_ZH_TERM}。`;
export const SPECIAL_SEARCH_ENTRY_2 = "已确认 2026-12-31 版本 pi-roam 的 --port 参数无误。";

/** 通用附件前缀 + Markdown 预览样本、有意义附件名样本、纯附件标题样本。 */
export const ATTACHMENT_GENERIC_SESSION_ID = "77777777-7777-4777-8777-777777777701";
export const ATTACHMENT_GENERIC_TITLE = "@image.png 截图排查记录";
export const ATTACHMENT_GENERIC_RAW_PREVIEW = "**已核对** `sync.ts` 中的 [配置文档](https://example.invalid/doc)，无遗漏。";
export const ATTACHMENT_GENERIC_CLEAN_PREVIEW = "已核对 sync.ts 中的 配置文档，无遗漏。";
export const ATTACHMENT_MEANINGFUL_SESSION_ID = "77777777-7777-4777-8777-777777777702";
export const ATTACHMENT_MEANINGFUL_TITLE = "@architecture.png 系统边界评审";
export const ATTACHMENT_ONLY_SESSION_ID = "77777777-7777-4777-8777-777777777703";
export const ATTACHMENT_ONLY_TITLE = "@image.png";

/** 额外分页样本数：10 + 48 = 58 个会话，大于列表单页上限 50 条。 */
export const EXTRA_SESSIONS_COUNT = 48;
export const OLDEST_SESSION_ID = `88888888-8888-4888-8888-8888888888${String(EXTRA_SESSIONS_COUNT).padStart(2, "0")}`;
export const OLDEST_SESSION_TITLE = `历史归档会话-${String(EXTRA_SESSIONS_COUNT).padStart(2, "0")}`;

/** 敏感虚构标题、正文与设备名哨兵，用于断言无权视图零泄漏。 */
export const LEAK_SENTINELS = [
	SHARED_SESSION_TITLE,
	ALPHA_ONLY_MARKER,
	BETA_ONLY_MARKER,
	SEARCH_HIT_TEXT,
	TITLE_SESSION_TITLE,
	LONG_HEAD_MARKER,
	UNSAFE_SAFE_TEXT,
	"desk-alpha",
	"laptop-beta",
];

const BASE_TIME = 1_760_000_000_000;

/**
 * 创建独立模拟“定时任务”种子页面替身插件。
 * 不读取宿主机真实插件配置或数据，仅用于在测试实例左侧栏验证相对位置。
 */
export async function createScheduledStubPlugin(dir) {
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "plugin.json"),
		`${JSON.stringify(
			{
				name: "test.scheduled-stub",
				version: "0.0.1",
				title: "Scheduled Stub",
				description: "用于页面测试的模拟定时任务种子页面替身。",
				requires: [],
			},
			null,
			2,
		)}\n`,
	);
	await writeFile(
		join(dir, "plugin.ts"),
		`import { plugin } from "@earendil-works/pi-roam/v1";
export const stub = plugin("test.scheduled-stub");
`,
	);
	await writeFile(
		join(dir, "contract.ts"),
		`import { admin, method, obj, str } from "@earendil-works/pi-roam/v1";
import { stub } from "./plugin.ts";

export const stubMessages = stub.messages({
	en: { title: "Scheduled tasks", view: "View scheduled tasks" },
	"zh-Hans": { title: "定时任务", view: "查看定时任务" },
});
export const ScheduledStubView = stub.view("main");
export const ScheduledStub = stub.thing("tasks", {
	version: 1,
	seed: { name: "定时任务", input: {} },
	methods: { ping: method(obj({}), obj({ ok: str() })) },
	ticks: { view: { label: stubMessages.message("view"), for: "people", gives: ["ping"], atLeast: admin } },
});
`,
	);
	await writeFile(
		join(dir, "server.ts"),
		`import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ScheduledStub } from "./contract.ts";

export default defineFacet((host) => {
	thingServer(host, ScheduledStub, { implement: () => ({ ping: async () => ({ ok: "stub" }) }) });
});
`,
	);
	await writeFile(
		join(dir, "web.tsx"),
		`import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { HistoryIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ScheduledStub, ScheduledStubView, stubMessages } from "./contract.ts";

function ScheduledStubScreen() {
	return <div data-scheduled-stub-screen="">模拟定时任务页面</div>;
}

export default defineFacet((_host, self) => {
	thingPage(self, ScheduledStub, {
		title: stubMessages.message("title"),
		icon: HistoryIcon,
		views: [{ id: ScheduledStubView, title: stubMessages.message("title"), area: "main", component: ScheduledStubScreen }],
		face: { share: false, manage: [] },
	});
	self.contribute(Translations, stubMessages.translations);
});
`,
	);
	return dir;
}

async function submitPage(url, token, key, data) {
	const res = await fetch(`${url}${homesPaths.chronicle}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			"x-homes-checkpoint": "0",
		},
		body: JSON.stringify({ key, data }),
	});
	assert.equal(res.status, 200, `写入 Homes 虚构归档失败（${key}）：${await res.text()}`);
}

/**
 * 启动独立临时目录中的真实 Homes 服务，并按正式协议灌入多设备虚构档案。
 * 正式 dist/chronicle 插件随后通过真实 Homes 客户端拉取并建立索引。
 * `retention` 为 true 时先离线激活永久收录，再写入档案。
 */
export async function startSeededHomes(rootDir, trapOrigin, { retention = false } = {}) {
	const dataDir = join(rootDir, "homes-server");
	await mkdir(dataDir, { recursive: true });
	if (retention) {
		await (await startHomes({ dir: dataDir, port: 0 })).close();
		activateRetention({ dir: dataDir, empty: true });
	}
	const server = await startHomes({ dir: dataDir, port: 0 });
	const tokens = Object.fromEntries(FICTIONAL_DEVICES.map((device) => [device, registerDevice(dataDir, device)]));

	// 1. 跨设备同名同 session ID（desk-alpha 含分支切换，laptop-beta 独立正文）
	await submitPage(server.url, tokens["desk-alpha"], "shared-alpha-1", {
		kind: "page",
		session: SHARED_SESSION_ID,
		conversation: "conv-root",
		title: SHARED_SESSION_TITLE,
		messages: [
			{ entry: 1, at: BASE_TIME + 90_000, role: "user", text: `alpha 部署核对请求：${ALPHA_ONLY_MARKER}` },
			{ entry: 2, at: BASE_TIME + 91_000, role: "assistant", text: "alpha 根对话确认完成。" },
		],
	});
	await submitPage(server.url, tokens["desk-alpha"], "shared-alpha-2", {
		kind: "page",
		session: SHARED_SESSION_ID,
		conversation: "conv-branch-2",
		title: SHARED_SESSION_TITLE,
		messages: [
			{ entry: 3, at: BASE_TIME + 92_000, role: "user", text: `分支续查：${ALPHA_BRANCH_MARKER}` },
			{ entry: 4, at: BASE_TIME + 95_000, role: "assistant", text: "alpha 分支回复确认。" },
		],
	});
	await submitPage(server.url, tokens["laptop-beta"], "shared-beta-1", {
		kind: "page",
		session: SHARED_SESSION_ID,
		conversation: "conv-beta",
		title: SHARED_SESSION_TITLE,
		messages: [
			{ entry: 1, at: BASE_TIME + 88_000, role: "user", text: `beta 同名会话请求：${BETA_ONLY_MARKER}` },
			{ entry: 2, at: BASE_TIME + 89_000, role: "assistant", text: "beta 回复与 alpha 严格隔离。" },
		],
	});

	// 2. 全文搜索命中 + 前后翻页（62 条消息，第 30 条命中）
	const searchMessages = [];
	for (let entry = 1; entry <= 62; entry++) {
		let text = `周度复盘记录条目-${String(entry).padStart(2, "0")}`;
		if (entry === 1) text = SEARCH_FIRST_TEXT;
		if (entry === SEARCH_HIT_ENTRY) text = SEARCH_HIT_TEXT;
		if (entry === 62) text = SEARCH_LAST_TEXT;
		searchMessages.push({
			entry,
			at: BASE_TIME + 70_000 + entry * 100,
			role: entry % 2 === 1 ? "user" : "assistant",
			text,
		});
	}
	await submitPage(server.url, tokens["laptop-beta"], "search-content-1", {
		kind: "page",
		session: SEARCH_SESSION_ID,
		conversation: "conv-main",
		title: SEARCH_SESSION_TITLE,
		messages: searchMessages,
	});

	// 3. 仅标题命中
	await submitPage(server.url, tokens["studio-gamma"], "search-title-1", {
		kind: "page",
		session: TITLE_SESSION_ID,
		conversation: "conv-gamma",
		title: TITLE_SESSION_TITLE,
		messages: [
			{ entry: 1, at: BASE_TIME + 65_000, role: "user", text: TITLE_BODY_TEXT },
			{ entry: 2, at: BASE_TIME + 66_000, role: "assistant", text: "仅标题匹配验证完成。" },
		],
	});

	// 4. 超长原文会话（4 条各约 105KB，合计 > 420KB，触发 320KB 单页预算分页）
	const filler = "超长归档正文段落内容用于验证单次预算分页与窄屏换行排版。".repeat(1200);
	const longPages = [
		{ entry: 1, role: "user", text: `${LONG_OLD_MARKER}\n${filler}` },
		{ entry: 2, role: "assistant", text: `超长中间消息-002\n${filler}` },
		{ entry: 3, role: "user", text: `超长中间消息-003\n${filler}` },
		{ entry: 4, role: "assistant", text: `${LONG_HEAD_MARKER}\n${LONG_UNBROKEN_TOKEN}\n${filler}\n${LONG_TAIL_MARKER}` },
	];
	for (const item of longPages) {
		await submitPage(server.url, tokens["desk-alpha"], `long-msg-${item.entry}`, {
			kind: "page",
			session: LONG_SESSION_ID,
			conversation: "conv-long",
			title: LONG_SESSION_TITLE,
			messages: [{ entry: item.entry, at: BASE_TIME + 60_000 + item.entry * 1000, role: item.role, text: item.text }],
		});
	}

	// 5. 外链图片与 HTML 脚本探针（全部指向本地回环陷阱）
	await submitPage(server.url, tokens["desk-alpha"], "unsafe-probe-1", {
		kind: "page",
		session: UNSAFE_SESSION_ID,
		conversation: "conv-unsafe",
		title: UNSAFE_SESSION_TITLE,
		messages: [
			{
				entry: 1,
				at: BASE_TIME + 55_000,
				role: "user",
				text: `${UNSAFE_SAFE_TEXT}\n![外部图片](${trapOrigin}/md-image.png)\n<img src="${trapOrigin}/raw-image.png" onerror="window.__browseXssTriggered='img'">`,
			},
			{
				entry: 2,
				at: BASE_TIME + 56_000,
				role: "assistant",
				text: `<script>window.__browseXssTriggered='script';</script><iframe src="${trapOrigin}/embed.html"></iframe><a href="javascript:window.__browseXssTriggered='js'">链接</a>`,
			},
		],
	});

	// 6. 连字符、正则元字符与中文混合搜索高亮回归样本
	await submitPage(server.url, tokens["studio-gamma"], "special-search-1", {
		kind: "page",
		session: SPECIAL_SEARCH_SESSION_ID,
		conversation: "conv-special",
		title: SPECIAL_SEARCH_TITLE,
		messages: [
			{ entry: 1, at: BASE_TIME + 50_000, role: "user", text: SPECIAL_SEARCH_ENTRY_1 },
			{ entry: 2, at: BASE_TIME + 51_000, role: "assistant", text: SPECIAL_SEARCH_ENTRY_2 },
		],
	});

	// 6.5 附件前缀与 Markdown 预览净化样本
	await submitPage(server.url, tokens["desk-alpha"], "attachment-generic-1", {
		kind: "page",
		session: ATTACHMENT_GENERIC_SESSION_ID,
		conversation: "conv-att-1",
		title: ATTACHMENT_GENERIC_TITLE,
		messages: [{ entry: 1, at: BASE_TIME + 54_000, role: "assistant", text: ATTACHMENT_GENERIC_RAW_PREVIEW }],
	});
	await submitPage(server.url, tokens["laptop-beta"], "attachment-meaningful-1", {
		kind: "page",
		session: ATTACHMENT_MEANINGFUL_SESSION_ID,
		conversation: "conv-att-2",
		title: ATTACHMENT_MEANINGFUL_TITLE,
		messages: [{ entry: 1, at: BASE_TIME + 53_000, role: "user", text: "架构边界评审结论已归档。" }],
	});
	await submitPage(server.url, tokens["studio-gamma"], "attachment-only-1", {
		kind: "page",
		session: ATTACHMENT_ONLY_SESSION_ID,
		conversation: "conv-att-3",
		title: ATTACHMENT_ONLY_TITLE,
		messages: [{ entry: 1, at: BASE_TIME + 52_000, role: "user", text: "仅含图片附件标题的回归样本。" }],
	});

	// 7. 补充 48 个历史会话（跨两天分布），使总会话数达到 58（超过单页 50 条上限）以验证日期分组与列表分页
	for (let i = 1; i <= EXTRA_SESSIONS_COUNT; i++) {
		const device = FICTIONAL_DEVICES[(i - 1) % FICTIONAL_DEVICES.length];
		const suffix = String(i).padStart(2, "0");
		const dayShift = i <= 5 ? 0 : 24 * 60 * 60 * 1000;
		await submitPage(server.url, tokens[device], `extra-${suffix}`, {
			kind: "page",
			session: `88888888-8888-4888-8888-8888888888${suffix}`,
			conversation: "conv-hist",
			title: `历史归档会话-${suffix}`,
			messages: [{ entry: 1, at: BASE_TIME - dayShift - i * 10_000, role: "user", text: `历史归档条目 #${suffix}` }],
		});
	}

	return {
		url: server.url,
		tokens,
		totalSessions: 10 + EXTRA_SESSIONS_COUNT,
		close: () => server.close(),
	};
}

/** 复制正式构建产物 dist/chronicle 到独立临时目录，供单测按需重载配置且不改写原构建目录。 */
export async function copyBuiltChronicle(distChronicleDir, targetDir) {
	await cp(distChronicleDir, targetDir, { recursive: true });
	return targetDir;
}
