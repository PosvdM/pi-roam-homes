/** 列表纯展示格式化与搜索摘录辅助函数，只生成显示片段，不修改原始档案数据。 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MARKS_MAX = 200;

const pad2 = (value: number) => String(value).padStart(2, "0");

/** 按本机时区生成日期分组键，同日会话归入一组。 */
export function dayKeyOf(at: number): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "unknown";
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 24 小时制本地时刻，用于左侧时间列。 */
export function formatClock(at: number): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "--:--";
	return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const EN_MONTH_DAY = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
const EN_FULL_DATE = new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric" });
const EN_WEEKDAY = new Intl.DateTimeFormat("en", { weekday: "short" });

export type DayHeader = { readonly main: string; readonly sub: string };

/** 生成日期分组标题与副标题，支持中英文和跨年显示。 */
export function formatDayHeader(
	at: number,
	now: number,
	locale: "zh-Hans" | "en",
	labels: { readonly today: string; readonly yesterday: string },
): DayHeader {
	const date = new Date(at);
	const current = new Date(now);
	if (Number.isNaN(date.getTime())) return { main: "", sub: "" };
	const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const diffDays = Math.round((startOf(current) - startOf(date)) / DAY_MS);
	const sameYear = date.getFullYear() === current.getFullYear();

	if (locale === "zh-Hans") {
		const weekday = ZH_WEEKDAYS[date.getDay()] ?? "";
		const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
		if (diffDays === 0) return { main: labels.today, sub: `${monthDay} ${weekday}` };
		if (diffDays === 1) return { main: labels.yesterday, sub: `${monthDay} ${weekday}` };
		return sameYear ? { main: monthDay, sub: weekday } : { main: `${date.getFullYear()}年${monthDay}`, sub: weekday };
	}

	const weekday = EN_WEEKDAY.format(date);
	const monthDay = EN_MONTH_DAY.format(date);
	if (diffDays === 0) return { main: labels.today, sub: `${weekday}, ${monthDay}` };
	if (diffDays === 1) return { main: labels.yesterday, sub: `${weekday}, ${monthDay}` };
	return sameYear ? { main: monthDay, sub: weekday } : { main: EN_FULL_DATE.format(date), sub: weekday };
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "heic", "heif", "avif", "svg", "tif", "tiff"]);
const GENERIC_STEM =
	/^(?:[0-9a-f]{4,16}[-_])?(?:image|img|photo|picture|pic|screenshot|screen[-_]?shot|capture|clipboard|pasted?(?:[-_]?image)?|upload|blob|snapshot|snip|clip|wx[-_]?camera)(?:[-_]?[0-9a-f]{1,16})*$/iu;
const RANDOM_OR_TIME_STEM =
	/^(?:\d{6,}(?:[-_][a-z0-9]{1,4})*|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{12,}(?:[-_][a-z0-9]{1,4})*)$/iu;

function isGenericAttachmentName(filename: string): boolean {
	const dot = filename.lastIndexOf(".");
	if (dot <= 0 || dot === filename.length - 1) return false;
	const stem = filename.slice(0, dot);
	const ext = filename.slice(dot + 1).toLowerCase();
	if (!IMAGE_EXTS.has(ext)) return false;
	return GENERIC_STEM.test(stem) || RANDOM_OR_TIME_STEM.test(stem);
}

export type TitleDisplay = {
	readonly hasAttachmentIcon: boolean;
	readonly display: string;
	readonly full: string;
};

/**
 * 折叠开头通用的图片附件名前缀（如 `@image.png`、`@1798729838389_d.png`）为图标。
 * 有意义的文件名、仅含附件名的标题，或搜索词命中该前缀时保留原文。
 */
export function parseTitleAttachment(title: string, terms: readonly string[]): TitleDisplay {
	const trimmed = title.trim();
	if (!trimmed.startsWith("@")) return { hasAttachmentIcon: false, display: title, full: title };

	let rest = trimmed;
	const prefixes: string[] = [];
	while (rest.startsWith("@")) {
		const match = /^@([^\s/\\]+\.[a-z0-9]{1,8})(?:\s+|$)/iu.exec(rest);
		if (!match) break;
		const filename = match[1] as string;
		if (!isGenericAttachmentName(filename)) return { hasAttachmentIcon: false, display: title, full: title };
		prefixes.push(`@${filename}`);
		rest = rest.slice(match[0].length);
	}

	const cleanedRest = rest.trim();
	if (prefixes.length === 0 || cleanedRest === "") return { hasAttachmentIcon: false, display: title, full: title };

	const prefixText = prefixes.join(" ").toLocaleLowerCase();
	if (terms.some((term) => prefixText.includes(term.toLocaleLowerCase()))) {
		return { hasAttachmentIcon: false, display: title, full: title };
	}

	return { hasAttachmentIcon: true, display: cleanedRest, full: title };
}

const collapseWhitespace = (text: string) => text.replace(/\s+/gu, " ").trim();

/** 去除常见 Markdown 装饰符号以提升扫读密度，始终保持纯文本不解析 HTML。 */
function stripMarkdown(raw: string): string {
	const lines = raw
		.replace(/```[^\n]*\n?/gu, " ")
		.split(/\r?\n/u)
		.map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?)/u, ""));
	return collapseWhitespace(
		lines
			.join(" ")
			.replace(/!\[([^\]]*)\]\((?:https?:\/\/|data:)[^)\s]+\)/giu, (_, alt: string) => alt.trim())
			.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)\s]+\)/giu, "$1")
			.replace(/`([^`\n]+)`/gu, "$1")
			.replace(/\*\*([^*\n]+)\*\*/gu, "$1")
			.replace(/(?<![\p{L}\p{N}_.])__([^\s_\n](?:[^_\n]*[^\s_\n])?)__(?![\p{L}\p{N}_])/gu, (full, inner: string) =>
				/^[A-Za-z][A-Za-z0-9]*$/u.test(inner) ? full : inner,
			)
			.replace(/~~([^~\n]+)~~/gu, "$1"),
	);
}

/** 净化列表预览文本；若净化导致原文本中存在的搜索关键词消失，则退回仅压缩空白的原文。 */
export function cleanPreview(raw: string, terms: readonly string[]): string {
	const plain = collapseWhitespace(raw);
	const cleaned = stripMarkdown(raw);
	if (cleaned === "") return plain;
	if (terms.length === 0) return cleaned;
	const rawLower = plain.toLocaleLowerCase();
	const cleanedLower = cleaned.toLocaleLowerCase();
	for (const term of terms) {
		const lower = term.toLocaleLowerCase();
		if (rawLower.includes(lower) && !cleanedLower.includes(lower)) return plain;
	}
	return cleaned;
}

export type TextSegment = { readonly text: string; readonly hit: boolean };
export type Excerpt = { readonly clippedStart: boolean; readonly segments: readonly TextSegment[] };

const escapeRegExp = (term: string) => term.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");

function matchRanges(text: string, terms: readonly string[]): readonly [number, number][] {
	if (terms.length === 0 || text === "") return [];
	const unique = [...new Set(terms.filter(Boolean))].sort((a, b) => b.length - a.length);
	if (unique.length === 0) return [];
	const pattern = new RegExp(unique.map(escapeRegExp).join("|"), "giu");
	const ranges: [number, number][] = [];
	for (const found of text.matchAll(pattern)) {
		if (ranges.length >= MARKS_MAX) break;
		const start = found.index;
		const end = start + found[0].length;
		if (end > start) ranges.push([start, end]);
	}
	return ranges;
}

function safeCutIndex(text: string, wanted: number): number {
	let cut = Math.max(0, wanted);
	const floor = Math.max(0, cut - 6);
	for (let i = cut; i > floor; i--) {
		if (/[\s，。、；：,.!?;:/-]/u.test(text[i - 1] ?? "")) {
			cut = i;
			break;
		}
	}
	// 避免从 UTF-16 代理对中间切断。
	if (cut > 0 && cut < text.length) {
		const code = text.charCodeAt(cut);
		if (code >= 0xdc00 && code <= 0xdfff) cut -= 1;
	}
	return cut;
}

/** 估算单行显示宽度：非 ASCII 宽字符按 2 计，ASCII 字符按 1 计。 */
function displayWidth(text: string): number {
	let width = 0;
	for (const ch of text) {
		width += (ch.codePointAt(0) ?? 0) > 0x7f ? 2 : 1;
	}
	return width;
}

/**
 * 为搜索关键词切分高亮片段；`clip` 开启且首个命中位置靠后时，从命中前保留少量前文截断并前置省略号，
 * 使命中词在单行/两行区域内直接露出。当首个命中位于 `keepStartWidth` 显示宽度内或裁剪量极小时，保持开头完整。
 */
export function buildExcerpt(
	text: string,
	terms: readonly string[],
	options: { readonly clip?: boolean; readonly lead?: number; readonly keepStartWidth?: number } = {},
): Excerpt {
	const ranges = matchRanges(text, terms);
	if (ranges.length === 0) return { clippedStart: false, segments: text === "" ? [] : [{ text, hit: false }] };

	const lead = options.lead ?? 18;
	const keepStartWidth = options.keepStartWidth ?? 0;
	const firstStart = ranges[0]?.[0] ?? 0;
	const firstEnd = ranges[0]?.[1] ?? firstStart;
	let cut = 0;
	if (options.clip && firstStart > lead) {
		const fitsFromStart = keepStartWidth > 0 && displayWidth(text.slice(0, firstEnd)) <= keepStartWidth;
		if (!fitsFromStart) {
			const candidate = safeCutIndex(text, firstStart - lead);
			if (displayWidth(text.slice(0, candidate)) >= 4) cut = candidate;
		}
	}

	const segments: TextSegment[] = [];
	let cursor = cut;
	for (const [start, end] of ranges) {
		if (end <= cursor) continue;
		const hitStart = Math.max(start, cursor);
		if (hitStart > cursor) segments.push({ text: text.slice(cursor, hitStart), hit: false });
		segments.push({ text: text.slice(hitStart, end), hit: true });
		cursor = end;
	}
	if (cursor < text.length) segments.push({ text: text.slice(cursor), hit: false });
	return { clippedStart: cut > 0, segments };
}

export type DeviceIconKind = "mac" | "cloud" | "phone" | "win";

/** 按设备名启发式选择轻量轮廓图标，无法识别时回退为通用桌面设备图标。 */
export function deviceKindOf(device: string): DeviceIconKind {
	const lower = device.toLowerCase();
	if (/(?:^|[-_])(?:mac|mbp|imac|macbook|osx|darwin)(?:$|[-_\d])/u.test(lower)) return "mac";
	if (/(?:^|[-_])(?:vps|srv|server|cloud|ecs|nas|box|linux|ubuntu|debian|homelab)(?:$|[-_\d])/u.test(lower)) return "cloud";
	if (/(?:^|[-_])(?:phone|iphone|android|ipad|mobile)(?:$|[-_\d])/u.test(lower)) return "phone";
	return "win";
}
