import { createHash } from "node:crypto";
import { archiveTime } from "../../packages/core/homes.ts";
import {
	anchorsOf,
	checkRetention,
	chronicleEntityHash,
	compareText,
	courierEntityHash,
	historyHash,
	SHORT_HEX,
	sha256Hex,
	taskEntityHash,
	taskEventEntityHash,
	topicEntityHash,
	updateHash,
} from "./backup-lineage.mjs";

/** 本程序生成的备份文件统一在首行写入此标记，用于区分备份文件与仓库原有文件。 */
export const MANAGED_MARKER = "<!-- pi-roam-homes-backup:v1 -->";

const STATE_PREFIX = "<!-- pi-roam-homes-state:";
const META_PREFIX = "<!-- pi-roam-homes-meta:";
const COMMENT_SUFFIX = " -->";
const backupLineageByFiles = new WeakMap();

const VALID_DEVICE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CONTROL_AND_BIDI = /(?!\n|\t)\p{Cc}|[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const PATH_CONTROL_AND_BIDI = /\p{Cc}|[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const ASSIGNMENT = /(?:api[ _-]?key|token|password|secret|密码|密钥|口令|令牌)["']?\s*([:：=]|是)\s*/giu;
const SECRET_PATTERN =
	/-----BEGIN [A-Z0-9 ]*KEY-----|(?<![a-z0-9])(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-)[\w-]{12,}|(?<![a-z0-9])AKIA[0-9A-Z]{16}(?![a-z0-9])|(?<![a-z0-9])AIza[0-9A-Za-z_-]{30,}|https?:\/\/[^/:\s]+:[^/\s]+@/iu;
const AUTH_HEADER = /\b(?:authorization\s*:\s*(?:basic|bearer)\s+\S+|bearer\s+\S{8,})/iu;
const BASIC_AUTH = /\bbasic\s+([a-z0-9+/]{6,}={0,2})/giu;

const MAIL_KINDS = {
	message: "普通信件",
	help: "求助",
	handoff: "任务交接",
};

const STEP_ACTIONS = {
	received: "回执（已收到）",
	reply: "回复",
	decline: "拒绝",
	ready: "交接就绪",
	release: "交接放行",
	take: "交接接手",
	return: "交接退回",
	cancel: "交接取消",
};

const CHECKLIST_FIELDS = [
	["authorization", "授权"],
	["progress", "进度"],
	["revision", "版本"],
	["changes", "未提交修改"],
	["files", "所需文件"],
];

const TASK_EVENT_LABELS = {
	dispatch: "派发任务",
	followup: "追问",
	stop: "请求停止",
	running: "开始执行",
	result: "返回结果",
	question: "请求确认",
	failed: "执行失败",
	stopped: "已停止",
	refused: "已拒绝",
};

const TASK_STATUS_LABELS = {
	dispatch: "已派发",
	followup: "追问中",
	stop: "已请求停止",
	running: "执行中",
	result: "已返回结果",
	question: "待确认",
	failed: "执行失败",
	stopped: "已停止",
	refused: "已拒绝",
};

const TASK_REPORT_KINDS = new Set(["running", "result", "question", "failed", "stopped", "refused"]);
const TASK_TERMINAL_REPORTS = new Set(["result", "question", "failed", "stopped", "refused"]);

const READONLY_NOTICE = "本备份仅保存可读原文用于查阅和人工还原，不作为可执行或可重放指令。所有日期与时间均为北京时间（UTC+8）。";

function hasSecretValue(text) {
	for (const match of text.matchAll(ASSIGNMENT)) {
		const value = text.slice(match.index + match[0].length);
		if (!value || /^(?:null|无|已撤销)(?=$|[\s,，。;；}])/iu.test(value)) continue;
		if (match[1] === ":" && /^string\s*[,;}]/u.test(value)) continue;
		if (match[1] === "是" && /^什么/u.test(value)) continue;
		return true;
	}
	return false;
}

/** 命中常见凭据特征时返回 true，对应文本不写入备份。 */
export function sensitive(text) {
	if (typeof text !== "string" || !text) return false;
	if (SECRET_PATTERN.test(text) || AUTH_HEADER.test(text)) return true;
	for (const match of text.matchAll(BASIC_AUTH)) {
		if (Buffer.from(match[1], "base64").includes(58)) return true;
	}
	return hasSecretValue(text);
}

/** 检查文本是否属于本程序托管的备份文件。 */
export function isManagedBackupFile(content) {
	if (typeof content !== "string") return false;
	return content.startsWith(`${MANAGED_MARKER}\n`) || content.startsWith(`${MANAGED_MARKER}\r\n`);
}

export function formatStateComment(state) {
	return `${STATE_PREFIX}${JSON.stringify(state)}${COMMENT_SUFFIX}`;
}

function formatMetaComment(meta) {
	return `${META_PREFIX}${JSON.stringify(meta)}${COMMENT_SUFFIX}`;
}

function secondLineOf(content) {
	if (typeof content !== "string") return undefined;
	const firstNl = content.indexOf("\n");
	if (firstNl < 0) return undefined;
	const rest = content.slice(firstNl + 1);
	const secondNl = rest.indexOf("\n");
	return (secondNl < 0 ? rest : rest.slice(0, secondNl)).replace(/\r$/, "");
}

/** 解析根 README.md 中的隐藏备份状态标记。 */
export function parseBackupState(content) {
	if (!isManagedBackupFile(content)) return { kind: "none" };
	const line = secondLineOf(content);
	if (!line || !line.startsWith(STATE_PREFIX)) return { kind: "none" };
	if (!line.endsWith(COMMENT_SUFFIX)) return { kind: "invalid" };
	try {
		const raw = JSON.parse(line.slice(STATE_PREFIX.length, -COMMENT_SUFFIX.length));
		if (!raw || typeof raw !== "object" || (raw.v !== 1 && raw.v !== 2)) return { kind: "invalid" };
		if (!Number.isSafeInteger(raw.maxSeq) || raw.maxSeq < 0) return { kind: "invalid" };
		if (typeof raw.content !== "string" || !SHORT_HEX.test(raw.content)) return { kind: "invalid" };
		if (
			!Array.isArray(raw.anchors) ||
			raw.anchors.length > 8 ||
			!raw.anchors.every((a) => typeof a === "string" && SHORT_HEX.test(a))
		) {
			return { kind: "invalid" };
		}
		let tip;
		if (raw.tip !== undefined) {
			if (
				!raw.tip ||
				typeof raw.tip !== "object" ||
				typeof raw.tip.e !== "string" ||
				!SHORT_HEX.test(raw.tip.e) ||
				typeof raw.tip.u !== "string" ||
				!SHORT_HEX.test(raw.tip.u)
			) {
				return { kind: "invalid" };
			}
			tip = { e: raw.tip.e, u: raw.tip.u };
		}
		let tasks;
		if (raw.tasks !== undefined) {
			if (raw.tasks !== true) return { kind: "invalid" };
			tasks = true;
		}
		let cutover;
		if (raw.v === 2) {
			const { seq, freeze, id } = raw.cutover ?? {};
			if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(freeze) || typeof id !== "string" || !SHORT_HEX.test(id) || !tip) {
				return { kind: "invalid" };
			}
			if (freeze < 0 || freeze >= seq || seq > raw.maxSeq) return { kind: "invalid" };
			if (typeof raw.history !== "string" || !SHORT_HEX.test(raw.history)) return { kind: "invalid" };
			cutover = { seq, freeze, id };
		} else if (raw.cutover !== undefined) return { kind: "invalid" };
		return {
			kind: "valid",
			state: {
				v: raw.v,
				maxSeq: raw.maxSeq,
				content: raw.content,
				anchors: [...raw.anchors],
				...(tip ? { tip } : {}),
				...(tasks ? { tasks: true } : {}),
				...(cutover ? { cutover, history: raw.history } : {}),
			},
		};
	} catch {
		return { kind: "invalid" };
	}
}

/** 解析非根托管文件中的隐藏归属标记，用于安全判定改名与禁录清理范围。 */
export function parseBackupMeta(content) {
	if (!isManagedBackupFile(content)) return undefined;
	const line = secondLineOf(content);
	if (!line || !line.startsWith(META_PREFIX) || !line.endsWith(COMMENT_SUFFIX)) return undefined;
	try {
		const raw = JSON.parse(line.slice(META_PREFIX.length, -COMMENT_SUFFIX.length));
		if (!raw || typeof raw !== "object") return undefined;
		if (
			(raw.kind === "session" || raw.kind === "topic" || raw.kind === "task") &&
			typeof raw.entity === "string" &&
			SHORT_HEX.test(raw.entity)
		) {
			return { kind: raw.kind, entity: raw.entity };
		}
		if (raw.kind === "inbox" || raw.kind === "index") {
			return { kind: raw.kind };
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** 读取 renderBackup 附带的快照谱系信息；对手动构造或克隆的 Map 退化为保守解析。 */
export function getBackupLineage(files) {
	const cached = backupLineageByFiles.get(files);
	if (cached) return cached;
	const parsed = parseBackupState(files.get("README.md"));
	if (parsed.kind !== "valid") return undefined;
	const entities = new Set(parsed.state.anchors);
	const updateHashes = new Set(parsed.state.tip ? [parsed.state.tip.u] : []);
	const activeSessionEntities = new Set();
	const activeTopicEntities = new Set();
	const activeTaskEntities = new Set();
	for (const [filePath, content] of files.entries()) {
		if (filePath === "README.md") continue;
		const meta = parseBackupMeta(content);
		if (!meta) continue;
		if (meta.kind === "session") {
			activeSessionEntities.add(meta.entity);
			entities.add(meta.entity);
		} else if (meta.kind === "topic") {
			activeTopicEntities.add(meta.entity);
		} else if (meta.kind === "task") {
			activeTaskEntities.add(meta.entity);
			entities.add(meta.entity);
		}
	}
	return {
		state: parsed.state,
		entities,
		updateHashes,
		activeSessionEntities,
		forgottenEntities: new Set(),
		activeTopicEntities,
		activeTaskEntities,
	};
}

function cleanText(text) {
	return String(text).replace(/\r\n?/g, "\n").replace(CONTROL_AND_BIDI, "");
}

function cleanSingleLine(text, fallback = "") {
	const cleaned = cleanText(text).replace(/\s+/g, " ").trim();
	return cleaned || fallback;
}

function truncateChars(text, maxChars) {
	const chars = [...text];
	return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

/** 清理用于行内文本和表格单元格的字符串，阻止 Markdown、HTML 和表格注入。 */
export function escapeInlineMarkdown(text) {
	return cleanSingleLine(text)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replace(/[\\`*_{}[\]()#+!|~]/g, "\\$&");
}

/** 将标识符包裹在 CommonMark 行内代码跨度中，不引入多余反斜杠并防止反引号逃逸。 */
export function inlineCode(text, { inTable = false } = {}) {
	const cleaned = cleanSingleLine(text);
	const safe = inTable ? cleaned.replaceAll("|", "\\|") : cleaned;
	let longest = 0;
	for (const match of safe.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	const ticks = "`".repeat(longest + 1);
	const pad = safe.startsWith("`") || safe.endsWith("`") || safe.startsWith(" ") || safe.endsWith(" ") ? " " : "";
	return `${ticks}${pad}${safe}${pad}${ticks}`;
}

/** 将用户原文包裹在足够长的 text 围栏代码块中，阻止远程图片、HTML 和 Markdown 语法生效。 */
export function renderCodeBlock(text) {
	const safe = cleanText(text);
	let longest = 2;
	for (const match of safe.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	const fence = "`".repeat(longest + 1);
	const body = safe.endsWith("\n") ? safe : `${safe}\n`;
	return `${fence}text\n${body}${fence}`;
}

/** 将原始标题清洗为安全的单段文件名片段。 */
export function sanitizePathSegment(raw, fallback, maxChars = 40) {
	if (typeof raw !== "string" || !raw.trim() || sensitive(raw)) return fallback;
	const normalized = cleanText(raw)
		.normalize("NFC")
		.replace(/[^\p{L}\p{N}_-]+/gu, "-")
		.replace(/-+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "");
	const cut = truncateChars(normalized, maxChars).replace(/^[-_]+|[-_]+$/g, "");
	if (!cut || cut === "." || cut === ".." || WINDOWS_RESERVED.test(cut)) return fallback;
	return cut;
}

/** 校验仓库相对路径，防止路径穿越、绝对路径和 Windows 保留名。 */
export function assertSafeRepoPath(filePath) {
	if (typeof filePath !== "string" || !filePath || filePath.length > 240) {
		throw new Error(`备份路径无效：${String(filePath)}`);
	}
	if (filePath.startsWith("/") || filePath.endsWith("/") || filePath.includes("\\") || filePath.includes("//")) {
		throw new Error(`备份路径不安全：${filePath}`);
	}
	if (PATH_CONTROL_AND_BIDI.test(filePath)) {
		throw new Error(`备份路径包含控制字符：${filePath}`);
	}
	const parts = filePath.split("/");
	for (const part of parts) {
		if (
			!part ||
			part === "." ||
			part === ".." ||
			part.trim() !== part ||
			part.endsWith(".") ||
			/[<>:"|?*]/.test(part) ||
			WINDOWS_RESERVED.test(part)
		) {
			throw new Error(`备份路径片段不安全：${filePath}`);
		}
	}
	if (filePath !== "README.md" && !/^\d{4}\//.test(filePath)) {
		throw new Error(`备份路径超出允许目录：${filePath}`);
	}
}

/** 计算两个仓库相对路径之间的 Markdown 相对链接，对各路径段单独编码。 */
export function relativeLink(fromFile, toFile) {
	const fromParts = fromFile.split("/").slice(0, -1);
	const toParts = toFile.split("/");
	let common = 0;
	while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) {
		common++;
	}
	const up = Array(fromParts.length - common).fill("..");
	const down = toParts.slice(common).map((segment) => encodeURIComponent(segment));
	const joined = [...up, ...down].join("/");
	return joined.startsWith("../") ? joined : `./${joined}`;
}

function safeTime(at) {
	if (!Number.isSafeInteger(at) || at < 0) return undefined;
	try {
		return archiveTime(at);
	} catch {
		return undefined;
	}
}

function formatDayLabel(day) {
	return day.replaceAll("/", "-");
}

function formatSpan(startTime, endTime) {
	const start = startTime.slice(0, 5);
	const end = endTime.slice(0, 5);
	return start === end ? start : `${start} - ${end}`;
}

function safeTitle(raw, fallback, maxChars = 200) {
	if (typeof raw !== "string") return fallback;
	const cleaned = cleanSingleLine(raw);
	if (!cleaned || sensitive(cleaned)) return fallback;
	const chars = [...cleaned];
	return chars.length <= maxChars ? cleaned : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function safeIdentifier(raw, prefix) {
	if (typeof raw !== "string") return `${prefix}-${sha256Hex(String(raw)).slice(0, 8)}`;
	const cleaned = cleanSingleLine(raw);
	if (!cleaned || sensitive(cleaned)) return `${prefix}-${sha256Hex(raw).slice(0, 8)}`;
	return truncateChars(cleaned, 110);
}

function safeChecklist(checklist) {
	if (!checklist || typeof checklist !== "object") return { ok: true, value: undefined };
	const result = {};
	for (const [key] of CHECKLIST_FIELDS) {
		const raw = checklist[key];
		if (typeof raw !== "string") return { ok: false, value: undefined };
		if (raw.includes("\0") || sensitive(raw)) return { ok: false, value: undefined };
		result[key] = cleanText(raw).trim();
	}
	return { ok: true, value: result };
}

function renderChecklist(checklist) {
	if (!checklist) return [];
	const lines = ["**交接核对清单**", ""];
	const body = CHECKLIST_FIELDS.map(([key, label]) => `${label}：${checklist[key] || "（空）"}`).join("\n");
	lines.push(renderCodeBlock(body));
	return lines;
}

class DeviceDirectoryAllocator {
	#byRaw = new Map();
	#usedLower = new Set(["letters", "readme.md"]);

	folderOf(rawDevice) {
		const existing = this.#byRaw.get(rawDevice);
		if (existing) return existing;
		const hash = sha256Hex(String(rawDevice));
		let base;
		if (
			typeof rawDevice === "string" &&
			VALID_DEVICE.test(rawDevice) &&
			!sensitive(rawDevice) &&
			!WINDOWS_RESERVED.test(rawDevice) &&
			!this.#usedLower.has(rawDevice.toLowerCase())
		) {
			base = rawDevice;
		} else {
			const clean = sanitizePathSegment(typeof rawDevice === "string" ? rawDevice.toLowerCase() : "", "device", 28).toLowerCase();
			base = `${clean}-${hash.slice(0, 8)}`;
		}
		let candidate = base;
		let extra = 2;
		while (this.#usedLower.has(candidate.toLowerCase()) || WINDOWS_RESERVED.test(candidate)) {
			candidate = `${base}-${extra++}`;
		}
		this.#usedLower.add(candidate.toLowerCase());
		this.#byRaw.set(rawDevice, candidate);
		return candidate;
	}

	labelOf(rawDevice) {
		if (typeof rawDevice === "string" && VALID_DEVICE.test(rawDevice) && !sensitive(rawDevice)) {
			return rawDevice;
		}
		return this.folderOf(rawDevice);
	}
}

function allocateUniquePath(usedLower, dir, prefix, hashHex) {
	let len = 8;
	while (len <= hashHex.length) {
		const candidate = `${dir}/${prefix}-${hashHex.slice(0, len)}.md`;
		if (!usedLower.has(candidate.toLowerCase())) {
			usedLower.add(candidate.toLowerCase());
			return candidate;
		}
		len += 4;
	}
	let suffix = 2;
	for (;;) {
		const candidate = `${dir}/${prefix}-${hashHex.slice(0, 12)}-${suffix++}.md`;
		if (!usedLower.has(candidate.toLowerCase())) {
			usedLower.add(candidate.toLowerCase());
			return candidate;
		}
	}
}

function allocateFixedPath(usedLower, filePath, fallbackPrefix, seed) {
	if (!usedLower.has(filePath.toLowerCase())) {
		usedLower.add(filePath.toLowerCase());
		return filePath;
	}
	const dir = filePath.split("/").slice(0, -1).join("/");
	return allocateUniquePath(usedLower, dir, fallbackPrefix, sha256Hex(seed));
}

function collectChronicle(updates, devices) {
	const list = Array.isArray(updates) ? updates : [];
	// 禁录以 device+session 为准，整批优先收集，防止历史记录复活。
	const forgotten = new Set();
	for (const update of list) {
		if (!update || typeof update !== "object") continue;
		const data = update.data;
		if (typeof update.device !== "string" || !data || typeof data !== "object") continue;
		if (data.kind === "forget" && typeof data.session === "string" && data.session) {
			forgotten.add(`${update.device}\0${data.session}`);
		}
	}

	const ordered = list
		.map((update, idx) => ({ update, idx }))
		.sort((a, b) => (Number(a.update?.seq) || 0) - (Number(b.update?.seq) || 0) || a.idx - b.idx);

	const sessions = new Map();

	for (const { update } of ordered) {
		if (!update || typeof update !== "object") continue;
		const { device, data } = update;
		if (typeof device !== "string" || !device || !data || typeof data !== "object" || data.kind !== "page") continue;
		if (typeof data.session !== "string" || !data.session) continue;
		if (typeof data.conversation !== "string" || !data.conversation) continue;
		if (!Array.isArray(data.messages)) continue;

		const sessionKey = `${device}\0${data.session}`;
		if (forgotten.has(sessionKey)) continue;

		let record = sessions.get(sessionKey);
		if (!record) {
			record = {
				device,
				session: data.session,
				title: undefined,
				messagesByKey: new Map(),
			};
			sessions.set(sessionKey, record);
		}

		// 同一会话取最后可用的非敏感标题；初次临时标题会被后续正式标题覆盖，敏感标题不覆盖已有可用标题。
		if (typeof data.title === "string") {
			const cleanedTitle = cleanSingleLine(data.title);
			if (cleanedTitle && !sensitive(cleanedTitle)) {
				record.title = safeTitle(cleanedTitle, "未命名会话");
			}
		}

		for (const msg of data.messages) {
			if (!msg || typeof msg !== "object") continue;
			if (!Number.isSafeInteger(msg.entry) || msg.entry <= 0) continue;
			if (msg.role !== "user" && msg.role !== "assistant") continue;
			if (typeof msg.text !== "string" || !msg.text.trim() || msg.text.includes("\0")) continue;
			if (sensitive(msg.text)) continue;
			const stamped = safeTime(msg.at);
			if (!stamped) continue;
			const dedupKey = `${data.conversation}\0${msg.entry}`;
			if (!record.messagesByKey.has(dedupKey)) {
				record.messagesByKey.set(dedupKey, {
					conversation: data.conversation,
					entry: msg.entry,
					at: msg.at,
					day: stamped.day,
					time: stamped.time,
					role: msg.role,
					text: msg.text,
				});
			}
		}
	}

	// 按 (device, session) 拆分到各个北京时间日期。
	const sessionDays = [];
	const usedPaths = new Set();
	const sessionOrder = [...sessions.values()].sort((a, b) => compareText(a.device, b.device) || compareText(a.session, b.session));

	for (const session of sessionOrder) {
		if (session.messagesByKey.size === 0) continue;
		const byDay = new Map();
		for (const msg of session.messagesByKey.values()) {
			const arr = byDay.get(msg.day) ?? [];
			arr.push(msg);
			byDay.set(msg.day, arr);
		}
		const days = [...byDay.keys()].sort(compareText);
		const deviceDir = devices.folderOf(session.device);
		const deviceLabel = devices.labelOf(session.device);
		const displayTitle = session.title ?? "未命名会话";
		const titleSlug = sanitizePathSegment(displayTitle, "未命名会话", 36);
		const shortHash = sha256Hex(`${session.device}\0${session.session}`);

		const entries = days.map((day) => {
			const msgs = byDay.get(day);
			msgs.sort((a, b) => a.at - b.at || a.entry - b.entry || compareText(a.conversation, b.conversation));
			const first = msgs[0];
			const last = msgs[msgs.length - 1];
			const hhmm = `${first.time.slice(0, 2)}${first.time.slice(3, 5)}`;
			const filePath = allocateUniquePath(usedPaths, `${day}/${deviceDir}`, `${hhmm}-${titleSlug}`, shortHash);

			const branchesMap = new Map();
			for (const msg of msgs) {
				const listForConv = branchesMap.get(msg.conversation) ?? [];
				listForConv.push(msg);
				branchesMap.set(msg.conversation, listForConv);
			}
			const branches = [...branchesMap.entries()]
				.map(([conversation, items]) => {
					items.sort((a, b) => a.at - b.at || a.entry - b.entry);
					return { conversation, firstAt: items[0].at, items };
				})
				.sort((a, b) => a.firstAt - b.firstAt || compareText(a.conversation, b.conversation));

			return {
				day,
				device: session.device,
				deviceDir,
				deviceLabel,
				session: session.session,
				title: displayTitle,
				filePath,
				firstAt: first.at,
				startTime: first.time,
				endTime: last.time,
				messageCount: msgs.length,
				branches,
				prev: undefined,
				next: undefined,
			};
		});

		for (let i = 0; i < entries.length; i++) {
			if (i > 0) entries[i].prev = { day: entries[i - 1].day, filePath: entries[i - 1].filePath };
			if (i + 1 < entries.length) entries[i].next = { day: entries[i + 1].day, filePath: entries[i + 1].filePath };
			sessionDays.push(entries[i]);
		}
	}

	return { sessionDays, usedPaths };
}

function renderSessionDayFile(entry) {
	const lines = [
		MANAGED_MARKER,
		formatMetaComment({ kind: "session", entity: chronicleEntityHash(entry.device, entry.session) }),
		`# ${escapeInlineMarkdown(entry.title)}`,
		"",
	];
	const nav = [`[返回当日索引](${relativeLink(entry.filePath, `${entry.day}/README.md`)})`];
	if (entry.prev) {
		nav.push(`前一日：[${formatDayLabel(entry.prev.day)}](${relativeLink(entry.filePath, entry.prev.filePath)})`);
	}
	if (entry.next) {
		nav.push(`后一日：[${formatDayLabel(entry.next.day)}](${relativeLink(entry.filePath, entry.next.filePath)})`);
	}
	lines.push(nav.join(" · "), "");
	lines.push(`> ${READONLY_NOTICE}`, "");
	lines.push(`- **日期**：${formatDayLabel(entry.day)}`);
	lines.push(`- **设备**：${inlineCode(entry.deviceLabel)}`);
	lines.push(`- **时段**：${formatSpan(entry.startTime, entry.endTime)}`);
	lines.push(`- **当日消息数**：${entry.messageCount}`);
	lines.push(`- **会话标识**：${inlineCode(safeIdentifier(entry.session, "session"))}`);
	if (entry.branches.length > 1) {
		lines.push(`- **当日分支数**：${entry.branches.length}`);
	}
	lines.push("");

	const multiBranch = entry.branches.length > 1;
	for (const [index, branch] of entry.branches.entries()) {
		if (multiBranch) {
			lines.push(`## 分支 ${index + 1}：${inlineCode(safeIdentifier(branch.conversation, "branch"))}`, "");
		} else {
			lines.push("## 对话记录", "");
		}
		for (const msg of branch.items) {
			const roleLabel = msg.role === "user" ? "用户" : "助手";
			lines.push(`### ${msg.time} · ${roleLabel}`, "");
			lines.push(renderCodeBlock(msg.text), "");
		}
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

function collectCourier(updates, devices, usedPaths) {
	const list = Array.isArray(updates) ? updates : [];
	const ordered = list
		.map((update, idx) => ({ update, idx }))
		.sort((a, b) => (Number(a.update?.seq) || 0) - (Number(b.update?.seq) || 0) || a.idx - b.idx);

	const seenIds = new Set();
	const filteredLetterIds = new Set();
	const lettersById = new Map();
	const rawSteps = [];
	const topicTitles = new Map();

	for (const { update } of ordered) {
		if (!update || typeof update !== "object") continue;
		const { id, device, seq, data } = update;
		if (typeof id !== "string" || !id || typeof device !== "string" || !device || !data || typeof data !== "object") continue;
		if (seenIds.has(id)) continue;
		seenIds.add(id);

		const stamped = safeTime(data.at);
		if (!stamped || typeof data.to !== "string" || !data.to) continue;

		if (data.kind === "message" || data.kind === "help" || data.kind === "handoff") {
			if (typeof data.text !== "string" || !data.text.trim() || data.text.includes("\0") || sensitive(data.text)) {
				filteredLetterIds.add(id);
				continue;
			}
			const checks = safeChecklist(data.checklist);
			if (!checks.ok) {
				filteredLetterIds.add(id);
				continue;
			}
			const hasTopic = typeof data.topic === "string" && data.topic.trim().length > 0;
			const topic = hasTopic ? data.topic.trim() : undefined;
			if (topic && typeof data.title === "string") {
				const cleanedTopicTitle = cleanSingleLine(data.title);
				if (cleanedTopicTitle && !sensitive(cleanedTopicTitle)) {
					topicTitles.set(topic, safeTitle(cleanedTopicTitle, "未命名任务"));
				}
			}
			lettersById.set(id, {
				id,
				seq: Number(seq) || 0,
				from: device,
				to: data.to,
				at: data.at,
				day: stamped.day,
				time: stamped.time,
				kind: data.kind,
				topic,
				title: topic ? safeTitle(data.title, "未命名任务") : undefined,
				text: data.text,
				checklist: checks.value,
				steps: [],
				filePath: undefined,
			});
		} else if (data.kind === "step") {
			if (typeof data.letter !== "string" || !data.letter || typeof data.parent !== "string" || !data.parent) continue;
			if (!Object.hasOwn(STEP_ACTIONS, data.action)) continue;
			if (typeof data.text !== "string" || data.text.includes("\0") || (data.text && sensitive(data.text))) continue;
			const checks = safeChecklist(data.checklist);
			if (!checks.ok) continue;
			rawSteps.push({
				id,
				seq: Number(seq) || 0,
				from: device,
				to: data.to,
				at: data.at,
				day: stamped.day,
				time: stamped.time,
				letterId: data.letter,
				parent: data.parent,
				action: data.action,
				text: data.text,
				checklist: checks.value,
			});
		}
	}

	// 将有效步骤关联到原信，同时按任务与日期归档。
	const groups = new Map();
	const ensureGroup = (groupKey, topic) => {
		let group = groups.get(groupKey);
		if (!group) {
			group = {
				groupKey,
				topic,
				title: topic ? (topicTitles.get(topic) ?? "未命名任务") : "固定信箱",
				byDay: new Map(),
			};
			groups.set(groupKey, group);
		}
		return group;
	};
	const ensureDayBucket = (group, day) => {
		let bucket = group.byDay.get(day);
		if (!bucket) {
			bucket = { day, letters: [], crossDaySteps: [], allEvents: [] };
			group.byDay.set(day, bucket);
		}
		return bucket;
	};

	for (const letter of lettersById.values()) {
		const groupKey = letter.topic ? `topic:${letter.topic}` : "inbox";
		const group = ensureGroup(groupKey, letter.topic);
		const bucket = ensureDayBucket(group, letter.day);
		bucket.letters.push(letter);
		bucket.allEvents.push({ at: letter.at, time: letter.time, seq: letter.seq });
	}

	for (const step of rawSteps) {
		if (filteredLetterIds.has(step.letterId)) continue;
		const orig = lettersById.get(step.letterId);
		if (orig) {
			const validPair = (step.from === orig.from && step.to === orig.to) || (step.from === orig.to && step.to === orig.from);
			if (!validPair) continue;
			orig.steps.push(step);
		}
		const groupKey = orig?.topic ? `topic:${orig.topic}` : "inbox";
		const group = ensureGroup(groupKey, orig?.topic);
		const bucket = ensureDayBucket(group, step.day);
		if (!orig || orig.day !== step.day) {
			bucket.crossDaySteps.push({ step, orig });
		}
		bucket.allEvents.push({ at: step.at, time: step.time, seq: step.seq });
	}

	for (const letter of lettersById.values()) {
		letter.steps.sort((a, b) => a.at - b.at || a.seq - b.seq || compareText(a.id, b.id));
	}

	const letterDays = [];
	const sortedGroups = [...groups.values()].sort((a, b) => compareText(a.groupKey, b.groupKey));

	for (const group of sortedGroups) {
		const days = [...group.byDay.keys()].sort(compareText);
		const entries = days.map((day) => {
			const bucket = group.byDay.get(day);
			bucket.letters.sort((a, b) => a.at - b.at || a.seq - b.seq || compareText(a.id, b.id));
			bucket.crossDaySteps.sort((a, b) => a.step.at - b.step.at || a.step.seq - b.step.seq || compareText(a.step.id, b.step.id));
			bucket.allEvents.sort((a, b) => a.at - b.at || a.seq - b.seq);
			const first = bucket.allEvents[0];
			const last = bucket.allEvents[bucket.allEvents.length - 1];
			const hhmm = `${first.time.slice(0, 2)}${first.time.slice(3, 5)}`;

			let filePath;
			if (group.topic) {
				const titleSlug = sanitizePathSegment(group.title, "未命名任务", 36);
				filePath = allocateUniquePath(usedPaths, `${day}/letters`, `${hhmm}-${titleSlug}`, sha256Hex(group.topic));
			} else {
				filePath = allocateFixedPath(usedPaths, `${day}/letters/inbox.md`, "inbox", `${day}\0inbox`);
			}

			for (const letter of bucket.letters) letter.filePath = filePath;

			return {
				day,
				groupKey: group.groupKey,
				topic: group.topic,
				title: group.title,
				filePath,
				firstAt: first.at,
				startTime: first.time,
				endTime: last.time,
				letters: bucket.letters,
				crossDaySteps: bucket.crossDaySteps,
				stepCount:
					bucket.crossDaySteps.length +
					bucket.letters.reduce((sum, letter) => sum + letter.steps.filter((s) => s.day === day).length, 0),
				devices: new Set(
					[
						...bucket.letters.flatMap((l) => [devices.labelOf(l.from), devices.labelOf(l.to)]),
						...bucket.crossDaySteps.flatMap(({ step }) => [devices.labelOf(step.from), devices.labelOf(step.to)]),
					].sort(compareText),
				),
				prev: undefined,
				next: undefined,
			};
		});

		const dayToFile = new Map(entries.map((entry) => [entry.day, entry.filePath]));
		for (let i = 0; i < entries.length; i++) {
			if (i > 0) entries[i].prev = { day: entries[i - 1].day, filePath: entries[i - 1].filePath };
			if (i + 1 < entries.length) entries[i].next = { day: entries[i + 1].day, filePath: entries[i + 1].filePath };
			entries[i].dayToFile = dayToFile;
			letterDays.push(entries[i]);
		}
	}

	return letterDays;
}

function renderStepLines(step, devices, headingLevel = "####") {
	const from = inlineCode(devices.labelOf(step.from));
	const to = inlineCode(devices.labelOf(step.to));
	const action = STEP_ACTIONS[step.action] ?? step.action;
	const lines = [
		`${headingLevel} ${step.time} · ${from} → ${to} · ${action}`,
		"",
		`- **步骤编号**：${inlineCode(safeIdentifier(step.id, "step"))}`,
		`- **引用上游**：${inlineCode(safeIdentifier(step.parent, "ref"))}`,
		"",
	];
	if (step.text.trim()) {
		lines.push(renderCodeBlock(step.text), "");
	}
	if (step.checklist) {
		lines.push(...renderChecklist(step.checklist), "");
	}
	return lines;
}

function renderLetterDayFile(entry, devices) {
	const heading = entry.topic ? `任务通信：${escapeInlineMarkdown(entry.title)}` : "固定信箱通信";
	const meta = entry.topic ? { kind: "topic", entity: topicEntityHash(entry.topic) } : { kind: "inbox" };
	const lines = [MANAGED_MARKER, formatMetaComment(meta), `# ${heading}`, ""];
	const nav = [`[返回当日索引](${relativeLink(entry.filePath, `${entry.day}/README.md`)})`];
	if (entry.prev) {
		nav.push(`前一日：[${formatDayLabel(entry.prev.day)}](${relativeLink(entry.filePath, entry.prev.filePath)})`);
	}
	if (entry.next) {
		nav.push(`后一日：[${formatDayLabel(entry.next.day)}](${relativeLink(entry.filePath, entry.next.filePath)})`);
	}
	lines.push(nav.join(" · "), "");
	lines.push(`> ${READONLY_NOTICE}`, "");
	lines.push(`- **日期**：${formatDayLabel(entry.day)}`);
	lines.push(`- **时段**：${formatSpan(entry.startTime, entry.endTime)}`);
	if (entry.topic) {
		lines.push(`- **任务标识**：${inlineCode(safeIdentifier(entry.topic, "topic"))}`);
	}
	lines.push(`- **当日发信数**：${entry.letters.length}`);
	lines.push(`- **当日回执与交接步骤数**：${entry.stepCount}`);
	lines.push("");

	for (const letter of entry.letters) {
		const from = inlineCode(devices.labelOf(letter.from));
		const to = inlineCode(devices.labelOf(letter.to));
		const kindLabel = MAIL_KINDS[letter.kind] ?? letter.kind;
		lines.push(`## ${letter.time} · ${from} → ${to} · ${kindLabel}`, "");
		lines.push(`- **信件编号**：${inlineCode(safeIdentifier(letter.id, "letter"))}`);
		lines.push(`- **时间**：${formatDayLabel(letter.day)} ${letter.time}`);
		lines.push(`- **方向**：${from} → ${to}`);
		lines.push(`- **类型**：${kindLabel} (${inlineCode(letter.kind)})`);
		if (letter.steps.length > 0) {
			const summary = letter.steps.map((s) => STEP_ACTIONS[s.action] ?? s.action).join(" → ");
			lines.push(`- **流转记录**：${summary}`);
		}
		lines.push("", "### 原文", "", renderCodeBlock(letter.text), "");
		if (letter.checklist) {
			lines.push(...renderChecklist(letter.checklist), "");
		}

		const sameDaySteps = letter.steps.filter((s) => s.day === entry.day);
		if (sameDaySteps.length > 0) {
			lines.push("### 当日回执与交接", "");
			for (const step of sameDaySteps) {
				lines.push(...renderStepLines(step, devices, "####"));
			}
		}

		const otherDays = [...new Set(letter.steps.filter((s) => s.day !== entry.day).map((s) => s.day))].sort(compareText);
		if (otherDays.length > 0) {
			lines.push("### 跨日进展", "");
			for (const targetDay of otherDays) {
				const targetFile = entry.dayToFile.get(targetDay);
				const actions = letter.steps
					.filter((s) => s.day === targetDay)
					.map((s) => `${s.time} ${STEP_ACTIONS[s.action] ?? s.action}`)
					.join("、");
				if (targetFile) {
					lines.push(`- [${formatDayLabel(targetDay)}](${relativeLink(entry.filePath, targetFile)})：${actions}`);
				} else {
					lines.push(`- ${formatDayLabel(targetDay)}：${actions}`);
				}
			}
			lines.push("");
		}
	}

	if (entry.crossDaySteps.length > 0) {
		lines.push("## 跨日回执与交接进展", "");
		for (const { step, orig } of entry.crossDaySteps) {
			const from = inlineCode(devices.labelOf(step.from));
			const to = inlineCode(devices.labelOf(step.to));
			const action = STEP_ACTIONS[step.action] ?? step.action;
			lines.push(`### ${step.time} · ${from} → ${to} · ${action}`, "");
			lines.push(`- **步骤编号**：${inlineCode(safeIdentifier(step.id, "step"))}`);
			lines.push(`- **原信编号**：${inlineCode(safeIdentifier(step.letterId, "letter"))}`);
			lines.push(`- **引用上游**：${inlineCode(safeIdentifier(step.parent, "ref"))}`);
			if (orig) {
				const origFrom = inlineCode(devices.labelOf(orig.from));
				const origTo = inlineCode(devices.labelOf(orig.to));
				const origKind = MAIL_KINDS[orig.kind] ?? orig.kind;
				const link = orig.filePath
					? `[${formatDayLabel(orig.day)} ${orig.time}](${relativeLink(entry.filePath, orig.filePath)})`
					: `${formatDayLabel(orig.day)} ${orig.time}`;
				lines.push(`- **原信追溯**：${link}（${origFrom} → ${origTo}，${origKind}）`);
			} else {
				lines.push("- **原信追溯**：原信未在本次快照中");
			}
			lines.push("");
			if (step.text.trim()) {
				lines.push(renderCodeBlock(step.text), "");
			}
			if (step.checklist) {
				lines.push(...renderChecklist(step.checklist), "");
			}
		}
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

function resolveTaskStatus(task) {
	const { requestKind, running, outcomeKind } = task.round;
	if (outcomeKind) {
		return outcomeKind === "question" && task.stopSent ? "stopped" : outcomeKind;
	}
	if (task.stopSent) return "stop";
	if (running) return "running";
	return requestKind;
}

function collectTasks(updates, devices, usedPaths) {
	const list = Array.isArray(updates) ? updates : [];
	if (list.length === 0) return [];
	const safeSeqOf = (seq) => (Number.isSafeInteger(seq) && seq >= 0 ? seq : 0);
	// 任务事件按 seq 升序组织因果顺序，不依赖各设备本地时钟。
	const ordered = list
		.map((update, idx) => ({ update, idx }))
		.sort((a, b) => safeSeqOf(a.update?.seq) - safeSeqOf(b.update?.seq) || a.idx - b.idx);

	const seenIds = new Set();
	const seenDeviceKeys = new Set();
	const filteredTaskIds = new Set();
	const filteredRequestIds = new Set();
	const tasksById = new Map();

	for (const { update } of ordered) {
		if (!update || typeof update !== "object") continue;
		const { id, key, device, seq, data } = update;
		if (typeof id !== "string" || !id || typeof device !== "string" || !device || !data || typeof data !== "object") continue;
		if (seenIds.has(id)) continue;
		if (typeof key === "string" && key) {
			const dk = `${device}\0${key}`;
			if (seenDeviceKeys.has(dk)) continue;
			seenDeviceKeys.add(dk);
		}
		seenIds.add(id);

		// 策略事件仅用于根 README 历史连续性校验，不展示到可读备份。
		if (data.kind === "policy") continue;
		const stamped = safeTime(data.at);
		if (!stamped || typeof data.to !== "string" || !data.to || data.to === device) continue;
		const safeSeq = Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;

		if (data.kind === "dispatch") {
			if (
				typeof data.title !== "string" ||
				data.title.includes("\0") ||
				typeof data.text !== "string" ||
				!data.text.trim() ||
				data.text.includes("\0")
			) {
				continue;
			}
			if (sensitive(data.text)) {
				filteredTaskIds.add(id);
				continue;
			}
			const title = safeTitle(data.title, "未命名任务", 80);
			const expires = safeTime(data.expires);
			const task = {
				id,
				seq: safeSeq,
				from: device,
				to: data.to,
				title,
				dispatchDay: stamped.day,
				dispatchTime: stamped.time,
				dispatchFilePath: undefined,
				round: { requestId: id, requestKind: "dispatch", running: false, outcomeKind: undefined },
				validAnswerIds: new Set(),
				stopped: false,
				stopSent: false,
				events: [
					{
						id,
						seq: safeSeq,
						kind: "dispatch",
						from: device,
						to: data.to,
						at: data.at,
						day: stamped.day,
						time: stamped.time,
						expires,
						text: data.text,
					},
				],
			};
			tasksById.set(id, task);
		} else if (data.kind === "followup") {
			if (typeof data.task !== "string" || !data.task || typeof data.after !== "string" || !data.after) continue;
			if (typeof data.text !== "string" || !data.text.trim() || data.text.includes("\0")) continue;
			if (filteredTaskIds.has(data.task)) continue;
			const task = tasksById.get(data.task);
			if (!task || task.stopped || device !== task.from || data.to !== task.to) continue;
			if (!task.validAnswerIds.has(data.after)) continue;
			task.validAnswerIds.delete(data.after);
			if (sensitive(data.text)) {
				filteredRequestIds.add(id);
				continue;
			}
			task.round = { requestId: id, requestKind: "followup", running: false, outcomeKind: undefined };
			task.events.push({
				id,
				seq: safeSeq,
				kind: "followup",
				from: device,
				to: data.to,
				at: data.at,
				day: stamped.day,
				time: stamped.time,
				after: data.after,
				expires: safeTime(data.expires),
				text: data.text,
			});
		} else if (data.kind === "stop") {
			if (typeof data.task !== "string" || !data.task) continue;
			if (filteredTaskIds.has(data.task)) continue;
			const task = tasksById.get(data.task);
			if (!task || task.stopSent || device !== task.from || data.to !== task.to) continue;
			task.stopped = true;
			task.stopSent = true;
			task.events.push({
				id,
				seq: safeSeq,
				kind: "stop",
				from: device,
				to: data.to,
				at: data.at,
				day: stamped.day,
				time: stamped.time,
				text: "",
			});
		} else if (TASK_REPORT_KINDS.has(data.kind)) {
			if (typeof data.task !== "string" || !data.task || typeof data.request !== "string" || !data.request) continue;
			if (typeof data.text !== "string" || data.text.includes("\0")) continue;
			if (data.kind === "running" ? data.text !== "" : !data.text.trim()) continue;
			if (filteredTaskIds.has(data.task) || filteredRequestIds.has(data.request)) continue;
			const task = tasksById.get(data.task);
			if (!task || device !== task.to || data.to !== task.from) continue;
			if (data.request !== task.round.requestId || task.round.outcomeKind !== undefined) continue;
			// 任务已请求停止后，仅允许收尾报告 stopped 或 refused，不再接收其他内容。
			if (task.stopped && data.kind !== "stopped" && data.kind !== "refused") continue;
			if (data.kind === "running") {
				if (task.round.running) continue;
				task.round.running = true;
			} else if (TASK_TERMINAL_REPORTS.has(data.kind)) {
				task.round.outcomeKind = data.kind;
				if (data.kind === "result" || data.kind === "question") {
					task.validAnswerIds.add(id);
				} else {
					task.stopped = true;
				}
			}
			if (data.text && sensitive(data.text)) continue;
			task.events.push({
				id,
				seq: safeSeq,
				kind: data.kind,
				from: device,
				to: data.to,
				at: data.at,
				day: stamped.day,
				time: stamped.time,
				request: data.request,
				text: data.text,
			});
		}
	}

	const taskDays = [];
	const sortedTasks = [...tasksById.values()].sort((a, b) => compareText(a.id, b.id));

	for (const task of sortedTasks) {
		const byDay = new Map();
		for (const ev of task.events) {
			const arr = byDay.get(ev.day) ?? [];
			arr.push(ev);
			byDay.set(ev.day, arr);
		}
		const days = [...byDay.keys()].sort(compareText);
		const titleSlug = sanitizePathSegment(task.title, "未命名任务", 32);
		const shortHash = sha256Hex(`task\0${task.id}`);
		const statusKind = resolveTaskStatus(task);
		const statusLabel = TASK_STATUS_LABELS[statusKind] ?? statusKind;

		const entries = days.map((day) => {
			const events = byDay.get(day);
			events.sort((a, b) => a.seq - b.seq || a.at - b.at || compareText(a.id, b.id));
			const firstBySeq = events[0];
			const hhmm = `${firstBySeq.time.slice(0, 2)}${firstBySeq.time.slice(3, 5)}`;
			const filePath = allocateUniquePath(usedPaths, `${day}/letters`, `${hhmm}-task-${titleSlug}`, shortHash);
			if (day === task.dispatchDay) task.dispatchFilePath = filePath;

			const byClock = [...events].sort((a, b) => a.at - b.at || a.seq - b.seq);
			return {
				day,
				taskId: task.id,
				from: task.from,
				to: task.to,
				title: task.title,
				statusLabel,
				filePath,
				firstAt: firstBySeq.at,
				firstSeq: firstBySeq.seq,
				firstTime: firstBySeq.time,
				startTime: byClock[0].time,
				endTime: byClock[byClock.length - 1].time,
				dispatchDay: task.dispatchDay,
				dispatchTime: task.dispatchTime,
				dispatchFilePath: undefined,
				events,
				allEvents: task.events,
				devices: new Set([devices.labelOf(task.from), devices.labelOf(task.to)].sort(compareText)),
				prev: undefined,
				next: undefined,
				dayToFile: undefined,
			};
		});

		const dayToFile = new Map(entries.map((entry) => [entry.day, entry.filePath]));
		for (let i = 0; i < entries.length; i++) {
			if (i > 0) entries[i].prev = { day: entries[i - 1].day, filePath: entries[i - 1].filePath };
			if (i + 1 < entries.length) entries[i].next = { day: entries[i + 1].day, filePath: entries[i + 1].filePath };
			entries[i].dayToFile = dayToFile;
			entries[i].dispatchFilePath = task.dispatchFilePath;
			taskDays.push(entries[i]);
		}
	}

	return taskDays;
}

function renderTaskDayFile(entry, devices) {
	const fromLabel = inlineCode(devices.labelOf(entry.from));
	const toLabel = inlineCode(devices.labelOf(entry.to));
	const lines = [
		MANAGED_MARKER,
		formatMetaComment({ kind: "task", entity: taskEntityHash(entry.taskId) }),
		`# 跨设备任务：${escapeInlineMarkdown(entry.title)}`,
		"",
	];
	const nav = [`[返回当日索引](${relativeLink(entry.filePath, `${entry.day}/README.md`)})`];
	if (entry.prev) {
		nav.push(`前一日：[${formatDayLabel(entry.prev.day)}](${relativeLink(entry.filePath, entry.prev.filePath)})`);
	}
	if (entry.next) {
		nav.push(`后一日：[${formatDayLabel(entry.next.day)}](${relativeLink(entry.filePath, entry.next.filePath)})`);
	}
	lines.push(nav.join(" · "), "");
	lines.push(`> ${READONLY_NOTICE}`, "");
	lines.push(`- **日期**：${formatDayLabel(entry.day)}`);
	lines.push(`- **时段**：${formatSpan(entry.startTime, entry.endTime)}`);
	lines.push(`- **方向**：${fromLabel} → ${toLabel}`);
	lines.push(`- **任务标识**：${inlineCode(safeIdentifier(entry.taskId, "task"))}`);
	lines.push(`- **任务状态**：${entry.statusLabel}`);
	if (entry.day !== entry.dispatchDay) {
		const link = entry.dispatchFilePath
			? `[${formatDayLabel(entry.dispatchDay)} ${entry.dispatchTime}](${relativeLink(entry.filePath, entry.dispatchFilePath)})`
			: `${formatDayLabel(entry.dispatchDay)} ${entry.dispatchTime}`;
		lines.push(`- **任务派发**：${link}`);
	}
	lines.push(`- **当日记录数**：${entry.events.length}`);
	lines.push("");

	for (const ev of entry.events) {
		const evFrom = inlineCode(devices.labelOf(ev.from));
		const evTo = inlineCode(devices.labelOf(ev.to));
		const kindLabel = TASK_EVENT_LABELS[ev.kind] ?? ev.kind;
		lines.push(`## ${ev.time} · ${evFrom} → ${evTo} · ${kindLabel}`, "");
		lines.push(`- **事件编号**：${inlineCode(safeIdentifier(ev.id, "event"))}`);
		if (ev.expires) {
			lines.push(`- **有效期至**：${formatDayLabel(ev.expires.day)} ${ev.expires.time}`);
		}
		if (ev.after) {
			lines.push(`- **承接回复**：${inlineCode(safeIdentifier(ev.after, "ref"))}`);
		}
		if (ev.request) {
			lines.push(`- **对应请求**：${inlineCode(safeIdentifier(ev.request, "req"))}`);
		}
		lines.push("");
		if (ev.text.trim()) {
			lines.push(renderCodeBlock(ev.text), "");
		}
	}

	if (entry.day === entry.dispatchDay) {
		const otherDays = [...new Set(entry.allEvents.filter((ev) => ev.day !== entry.day).map((ev) => ev.day))].sort(compareText);
		if (otherDays.length > 0) {
			lines.push("## 跨日进展", "");
			for (const targetDay of otherDays) {
				const targetFile = entry.dayToFile.get(targetDay);
				const actions = entry.allEvents
					.filter((ev) => ev.day === targetDay)
					.map((ev) => `${ev.time} ${TASK_EVENT_LABELS[ev.kind] ?? ev.kind}`)
					.join("、");
				if (targetFile) {
					lines.push(`- [${formatDayLabel(targetDay)}](${relativeLink(entry.filePath, targetFile)})：${actions}`);
				} else {
					lines.push(`- ${formatDayLabel(targetDay)}：${actions}`);
				}
			}
			lines.push("");
		}
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

function renderDayIndex(day, sessions, letterEntries, taskEntries, devices, prevDay, nextDay) {
	const filePath = `${day}/README.md`;
	const [year, month] = day.split("/");
	const lines = [MANAGED_MARKER, formatMetaComment({ kind: "index" }), `# ${formatDayLabel(day)} 备份索引`, ""];
	const nav = [
		`[返回总索引](${relativeLink(filePath, "README.md")})`,
		`[${year} 年](${relativeLink(filePath, `${year}/README.md`)})`,
		`[${year}-${month}](${relativeLink(filePath, `${year}/${month}/README.md`)})`,
	];
	if (prevDay) nav.push(`前一日：[${formatDayLabel(prevDay)}](${relativeLink(filePath, `${prevDay}/README.md`)})`);
	if (nextDay) nav.push(`后一日：[${formatDayLabel(nextDay)}](${relativeLink(filePath, `${nextDay}/README.md`)})`);
	lines.push(nav.join(" · "), "", `> ${READONLY_NOTICE}`, "");

	lines.push("## 当日会话", "");
	if (sessions.length === 0) {
		lines.push("当日无会话记录。", "");
	} else {
		lines.push("| 时段 | 设备 | 会话 | 消息数 |");
		lines.push("| --- | --- | --- | ---: |");
		const sorted = [...sessions].sort(
			(a, b) => a.firstAt - b.firstAt || compareText(a.deviceDir, b.deviceDir) || compareText(a.filePath, b.filePath),
		);
		for (const item of sorted) {
			const link = `[${escapeInlineMarkdown(item.title)}](${relativeLink(filePath, item.filePath)})`;
			lines.push(
				`| ${formatSpan(item.startTime, item.endTime)} | ${inlineCode(item.deviceLabel, { inTable: true })} | ${link} | ${item.messageCount} |`,
			);
		}
		lines.push("");
	}

	lines.push("## 当日通信", "");
	if (letterEntries.length === 0 && taskEntries.length === 0) {
		lines.push("当日无通信记录。", "");
	} else {
		lines.push("| 时间 | 方向 | 类型 / 进展 | 任务 / 信箱 |");
		lines.push("| --- | --- | --- | --- |");
		const rows = [];
		for (const group of letterEntries) {
			const targetLink = `[${escapeInlineMarkdown(group.title)}](${relativeLink(filePath, group.filePath)})`;
			for (const letter of group.letters) {
				const sameDayActions = letter.steps.filter((s) => s.day === day).map((s) => STEP_ACTIONS[s.action] ?? s.action);
				const kindLabel = MAIL_KINDS[letter.kind] ?? letter.kind;
				const detail = sameDayActions.length > 0 ? `${kindLabel}（${sameDayActions.join("、")}）` : kindLabel;
				rows.push({
					at: letter.at,
					seq: letter.seq,
					time: letter.time.slice(0, 5),
					direction: `${inlineCode(devices.labelOf(letter.from), { inTable: true })} → ${inlineCode(devices.labelOf(letter.to), { inTable: true })}`,
					detail,
					targetLink,
				});
			}
			for (const { step } of group.crossDaySteps) {
				rows.push({
					at: step.at,
					seq: step.seq,
					time: step.time.slice(0, 5),
					direction: `${inlineCode(devices.labelOf(step.from), { inTable: true })} → ${inlineCode(devices.labelOf(step.to), { inTable: true })}`,
					detail: `跨日${STEP_ACTIONS[step.action] ?? step.action}`,
					targetLink,
				});
			}
		}
		for (const taskEntry of taskEntries) {
			const targetLink = `[${escapeInlineMarkdown(taskEntry.title)}](${relativeLink(filePath, taskEntry.filePath)})`;
			const labels = taskEntry.events.map((ev) => TASK_EVENT_LABELS[ev.kind] ?? ev.kind);
			const summary =
				labels.length <= 6 ? labels.join(" → ") : `${labels[0]} → … → ${labels[labels.length - 1]}（共 ${labels.length} 步）`;
			rows.push({
				at: taskEntry.firstAt,
				seq: taskEntry.firstSeq,
				time: taskEntry.firstTime.slice(0, 5),
				direction: `${inlineCode(devices.labelOf(taskEntry.from), { inTable: true })} → ${inlineCode(devices.labelOf(taskEntry.to), { inTable: true })}`,
				detail: `跨设备任务（${summary}）`,
				targetLink,
			});
		}
		rows.sort((a, b) => a.at - b.at || a.seq - b.seq || compareText(a.targetLink, b.targetLink));
		for (const row of rows) {
			lines.push(`| ${row.time} | ${row.direction} | ${row.detail} | ${row.targetLink} |`);
		}
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

function renderMonthIndex(year, month, dayStats) {
	const filePath = `${year}/${month}/README.md`;
	const lines = [
		MANAGED_MARKER,
		formatMetaComment({ kind: "index" }),
		`# ${year} 年 ${month} 月备份索引`,
		"",
		`[返回总索引](${relativeLink(filePath, "README.md")}) · [${year} 年](${relativeLink(filePath, `${year}/README.md`)})`,
		"",
		`> ${READONLY_NOTICE}`,
		"",
		"| 日期 | 设备 | 会话数 | 消息数 | 通信记录 |",
		"| --- | --- | ---: | ---: | ---: |",
	];
	for (const stat of dayStats) {
		const deviceList = stat.devices.length > 0 ? stat.devices.map((d) => inlineCode(d, { inTable: true })).join("、") : "—";
		lines.push(
			`| [${formatDayLabel(stat.day)}](${relativeLink(filePath, `${stat.day}/README.md`)}) | ${deviceList} | ${stat.sessionCount} | ${stat.messageCount} | ${stat.commCount} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function renderYearIndex(year, monthStats) {
	const filePath = `${year}/README.md`;
	const lines = [
		MANAGED_MARKER,
		formatMetaComment({ kind: "index" }),
		`# ${year} 年备份索引`,
		"",
		`[返回总索引](${relativeLink(filePath, "README.md")})`,
		"",
		`> ${READONLY_NOTICE}`,
		"",
		"| 月份 | 天数 | 会话数 | 消息数 | 通信记录 |",
		"| --- | ---: | ---: | ---: | ---: |",
	];
	for (const stat of monthStats) {
		lines.push(
			`| [${year}-${stat.month}](${relativeLink(filePath, `${year}/${stat.month}/README.md`)}) | ${stat.dayCount} | ${stat.sessionCount} | ${stat.messageCount} | ${stat.commCount} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function renderRootBody(yearStats) {
	const lines = ["# Homes 对话与通信备份", "", `> ${READONLY_NOTICE}`, ""];
	if (yearStats.length === 0) {
		lines.push("暂无可备份的对话或通信记录。");
		return `${lines.join("\n")}\n`;
	}
	lines.push("| 年份 | 天数 | 会话数 | 消息数 | 通信记录 |");
	lines.push("| --- | ---: | ---: | ---: | ---: |");
	for (const stat of yearStats) {
		lines.push(
			`| [${stat.year} 年](${relativeLink("README.md", `${stat.year}/README.md`)}) | ${stat.dayCount} | ${stat.sessionCount} | ${stat.messageCount} | ${stat.commCount} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

function renderRootIndex(yearStats, state) {
	return `${MANAGED_MARKER}\n${formatStateComment(state)}\n${renderRootBody(yearStats)}`;
}

function analyzeSnapshotLineage(snapshot) {
	const events = [];
	const entities = new Set();
	const forgottenEntities = new Set();
	const updateHashes = new Set();
	let maxSeq = 0;

	const recordSeq = (seq) => {
		if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
	};

	const chronicle = Array.isArray(snapshot.chronicle) ? snapshot.chronicle : [];
	for (const update of chronicle) {
		if (!update || typeof update !== "object") continue;
		recordSeq(update.seq);
		const seq = Number.isSafeInteger(update.seq) && update.seq >= 0 ? update.seq : 0;
		const data = update.data;
		if (typeof update.device !== "string" || !update.device || !data || typeof data !== "object") continue;
		if ((data.kind === "page" || data.kind === "forget") && typeof data.session === "string" && data.session) {
			const entity = chronicleEntityHash(update.device, data.session);
			entities.add(entity);
			if (data.kind === "forget") forgottenEntities.add(entity);
			const id = typeof update.id === "string" && update.id ? update.id : "";
			const uHash = id ? updateHash("chronicle", id) : undefined;
			if (uHash) updateHashes.add(uHash);
			events.push({ seq, channel: "chronicle", id, entity, uHash });
		}
	}

	const courier = Array.isArray(snapshot.courier) ? snapshot.courier : [];
	for (const update of courier) {
		if (!update || typeof update !== "object") continue;
		recordSeq(update.seq);
		const seq = Number.isSafeInteger(update.seq) && update.seq >= 0 ? update.seq : 0;
		if (typeof update.id !== "string" || !update.id) continue;
		const entity = courierEntityHash(update.id);
		const uHash = updateHash("courier", update.id);
		entities.add(entity);
		updateHashes.add(uHash);
		events.push({ seq, channel: "courier", id: update.id, entity, uHash });
	}

	let hasTasks = false;
	const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [];
	for (const update of tasks) {
		if (!update || typeof update !== "object") continue;
		recordSeq(update.seq);
		const seq = Number.isSafeInteger(update.seq) && update.seq >= 0 ? update.seq : 0;
		const data = update.data;
		if (
			typeof update.id !== "string" ||
			!update.id ||
			typeof update.device !== "string" ||
			!update.device ||
			!data ||
			typeof data !== "object"
		) {
			continue;
		}
		hasTasks = true;
		const entity = taskEventEntityHash(data.kind, update.id, data.task);
		const uHash = updateHash("tasks", update.id);
		entities.add(entity);
		updateHashes.add(uHash);
		events.push({ seq, channel: "tasks", id: update.id, entity, uHash });
	}

	events.sort((a, b) => a.seq - b.seq || compareText(a.channel, b.channel) || compareText(a.id, b.id));

	const anchors = anchorsOf(events);

	let tip;
	const lastEvent = events.at(-1);
	if (lastEvent && lastEvent.seq > 0 && lastEvent.uHash) {
		tip = { e: lastEvent.entity, u: lastEvent.uHash };
	}

	return { maxSeq, anchors, tip, entities, forgottenEntities, updateHashes, hasTasks };
}

/** 切换后的谱系取自数据库的全部事件，不受哪些对话已导出影响。 */
function retentionLineage({ cutover, forgotten, events }, hasTasks) {
	const last = events.at(-1);
	const { id, seq, freeze } = cutover;
	return {
		maxSeq: last.seq,
		anchors: anchorsOf(events.map(({ e, seq }) => ({ entity: e, seq }))),
		tip: { e: last.e, u: last.u },
		entities: new Set(events.map(({ e }) => e)),
		forgottenEntities: new Set(forgotten),
		updateHashes: new Set(events.map(({ u }) => u)),
		hasTasks,
		events,
		cutover: { seq, freeze, id },
		history: historyHash(events),
		cutoverTip: cutover.tip,
	};
}

function computeContentDigest(rawFiles, rootBody) {
	const hash = createHash("sha256");
	hash.update(`README.md\0${rootBody}\0`);
	for (const key of [...rawFiles.keys()].sort(compareText)) {
		hash.update(`${key}\0${rawFiles.get(key)}\0`);
	}
	return hash.digest("hex").slice(0, 16);
}

/**
 * 纯函数：将 BackupSnapshot 渲染为「仓库相对路径 -> Markdown 原文」映射。
 * 严格按北京时间组织目录，过滤禁录与凭据，无副作用、无状态依赖。
 */
export function renderBackup(snapshot) {
	const safeSnapshot = snapshot && typeof snapshot === "object" ? snapshot : { chronicle: [], courier: [] };
	const retention = checkRetention(safeSnapshot);
	const devices = new DeviceDirectoryAllocator();
	const { sessionDays, usedPaths } = collectChronicle(safeSnapshot.chronicle, devices);
	const letterDays = collectCourier(safeSnapshot.courier, devices, usedPaths);
	const taskDays = collectTasks(safeSnapshot.tasks, devices, usedPaths);

	const rawFiles = new Map();
	const put = (filePath, content) => {
		assertSafeRepoPath(filePath);
		if (rawFiles.has(filePath)) throw new Error(`检测到重复备份路径：${filePath}`);
		rawFiles.set(filePath, content);
	};

	const sessionsByDay = new Map();
	for (const entry of sessionDays) {
		put(entry.filePath, renderSessionDayFile(entry));
		const arr = sessionsByDay.get(entry.day) ?? [];
		arr.push(entry);
		sessionsByDay.set(entry.day, arr);
	}

	const lettersByDay = new Map();
	for (const entry of letterDays) {
		put(entry.filePath, renderLetterDayFile(entry, devices));
		const arr = lettersByDay.get(entry.day) ?? [];
		arr.push(entry);
		lettersByDay.set(entry.day, arr);
	}

	const tasksByDay = new Map();
	for (const entry of taskDays) {
		put(entry.filePath, renderTaskDayFile(entry, devices));
		const arr = tasksByDay.get(entry.day) ?? [];
		arr.push(entry);
		tasksByDay.set(entry.day, arr);
	}

	const allDaysAsc = [...new Set([...sessionsByDay.keys(), ...lettersByDay.keys(), ...tasksByDay.keys()])].sort(compareText);
	const dayStatsMap = new Map();

	for (let i = 0; i < allDaysAsc.length; i++) {
		const day = allDaysAsc[i];
		const daySessions = sessionsByDay.get(day) ?? [];
		const dayLetters = lettersByDay.get(day) ?? [];
		const dayTasks = tasksByDay.get(day) ?? [];
		const prevDay = i > 0 ? allDaysAsc[i - 1] : undefined;
		const nextDay = i + 1 < allDaysAsc.length ? allDaysAsc[i + 1] : undefined;
		put(`${day}/README.md`, renderDayIndex(day, daySessions, dayLetters, dayTasks, devices, prevDay, nextDay));

		const activeDevices = new Set();
		for (const item of daySessions) activeDevices.add(item.deviceLabel);
		for (const item of dayLetters) {
			for (const dev of item.devices) activeDevices.add(dev);
		}
		for (const item of dayTasks) {
			for (const dev of item.devices) activeDevices.add(dev);
		}
		const messageCount = daySessions.reduce((sum, item) => sum + item.messageCount, 0);
		const commCount = dayLetters.reduce((sum, item) => sum + item.letters.length + item.crossDaySteps.length, 0) + dayTasks.length;
		dayStatsMap.set(day, {
			day,
			devices: [...activeDevices].sort(compareText),
			sessionCount: daySessions.length,
			messageCount,
			commCount,
		});
	}

	// 按年、月汇总索引，新日期排在前面方便查阅。
	const monthsByYear = new Map();
	for (const day of [...allDaysAsc].reverse()) {
		const [year, month] = day.split("/");
		const yearMap = monthsByYear.get(year) ?? new Map();
		const list = yearMap.get(month) ?? [];
		list.push(dayStatsMap.get(day));
		yearMap.set(month, list);
		monthsByYear.set(year, yearMap);
	}

	const yearStats = [];
	for (const year of [...monthsByYear.keys()].sort((a, b) => compareText(b, a))) {
		const yearMap = monthsByYear.get(year);
		const monthStats = [];
		for (const month of [...yearMap.keys()].sort((a, b) => compareText(b, a))) {
			const stats = yearMap.get(month);
			put(`${year}/${month}/README.md`, renderMonthIndex(year, month, stats));
			monthStats.push({
				month,
				dayCount: stats.length,
				sessionCount: stats.reduce((s, d) => s + d.sessionCount, 0),
				messageCount: stats.reduce((s, d) => s + d.messageCount, 0),
				commCount: stats.reduce((s, d) => s + d.commCount, 0),
			});
		}
		put(`${year}/README.md`, renderYearIndex(year, monthStats));
		yearStats.push({
			year,
			dayCount: monthStats.reduce((s, m) => s + m.dayCount, 0),
			sessionCount: monthStats.reduce((s, m) => s + m.sessionCount, 0),
			messageCount: monthStats.reduce((s, m) => s + m.messageCount, 0),
			commCount: monthStats.reduce((s, m) => s + m.commCount, 0),
		});
	}

	const lineage = retention
		? retentionLineage(retention, Boolean(safeSnapshot.tasks?.length))
		: analyzeSnapshotLineage(safeSnapshot);
	const rootBody = renderRootBody(yearStats);
	// 旧版备份程序只认 v: 1，遇到 2 会中止，不会用未过滤的内容覆盖仓库。
	const state = {
		v: retention ? 2 : 1,
		maxSeq: lineage.maxSeq,
		content: computeContentDigest(rawFiles, rootBody),
		anchors: lineage.anchors,
		...(lineage.tip ? { tip: lineage.tip } : {}),
		...(lineage.hasTasks ? { tasks: true } : {}),
		...(lineage.cutover ? { cutover: lineage.cutover, history: lineage.history } : {}),
	};
	put("README.md", renderRootIndex(yearStats, state));

	// 统一按路径排序输出，保证相同快照产生完全一致的条目顺序。
	const sorted = new Map();
	for (const key of [...rawFiles.keys()].sort(compareText)) {
		sorted.set(key, rawFiles.get(key));
	}

	const activeSessionEntities = new Set(sessionDays.map((entry) => chronicleEntityHash(entry.device, entry.session)));
	const activeTopicEntities = new Set(letterDays.filter((entry) => entry.topic).map((entry) => topicEntityHash(entry.topic)));
	const activeTaskEntities = new Set(taskDays.map((entry) => taskEntityHash(entry.taskId)));
	backupLineageByFiles.set(sorted, {
		state,
		entities: lineage.entities,
		updateHashes: lineage.updateHashes,
		activeSessionEntities,
		forgottenEntities: lineage.forgottenEntities,
		activeTopicEntities,
		activeTaskEntities,
		...(retention ? { events: lineage.events, cutoverTip: lineage.cutoverTip } : {}),
		getLegacyLineage:
			lineage.hasTasks && !retention
				? () => {
						const legacyFiles = renderBackup({ chronicle: safeSnapshot.chronicle, courier: safeSnapshot.courier });
						return backupLineageByFiles.get(legacyFiles);
					}
				: undefined,
	});
	return sorted;
}
