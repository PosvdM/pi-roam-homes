import { EmptyState, Strong } from "@earendil-works/elanor-react";
import { formatNumber, formatTime, isChordError } from "@earendil-works/pi-roam/v1";
import { plugin, type ThingViewProps, useAction } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Browse, MessageCursor, PageMessage, RetentionInfo, SessionSummary } from "./page-kind.ts";
import { chronicle } from "./plugin.ts";

const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** 阅读页面的文案。命名空间与设置页、契约分开，避免重复注册。 */
export const words = chronicle.messages(
	{
		en: {
			ownerOnly: "Only the owner can read the archive.",
			ownerOnlyNote: "The archive holds private conversations. Nothing is shown to other members.",
			unready: "Chronicle isn't ready",
			unreadyNote: "It may not be set up yet, or the local archive couldn't be opened. Check its status in the plugin's settings.",
			loading: "Loading…",
			retry: "Try again",
			search: "Search titles and messages",
			clear: "Clear search",
			device: "Device",
			allDevices: "All devices",
			sessions: "Archived sessions",
			empty: "No archived sessions yet",
			emptyNote: "Sessions appear here once they have been archived and synced to this device.",
			noMatch: "No matching sessions",
			noMatchNote: "Try other keywords or another device.",
			untitled: "Untitled session",
			facts: (device: string, count: number, kept: string) =>
				`${device} · ${formatNumber(count)} ${count === 1 ? "message" : "messages"} · ${kept}`,
			source: (device: string, session: string) => `${device} · ${session}`,
			moreSessions: "Show older sessions",
			back: "Back to Chronicle",
			messages: "Messages",
			first: "Beginning",
			latest: "Latest",
			older: "Show earlier messages",
			newer: "Show later messages",
			user: "User",
			assistant: "Assistant",
			at: (at: number) => formatTime(at, WHEN),
			match: "Match",
			branch: "Different branch of this session",
			lost: "The matching message is no longer available. Showing the latest messages.",
			gone: "This session is no longer available",
			goneNote: "It may have been excluded or withdrawn.",
			cancel: "Cancel",
			joined: (first: string, second: string) => `${first} · ${second}`,
			permanent: "Kept permanently",
			notKept: "Not permanent yet",
			removing: "Waiting to be removed",
			unconfirmed: "Permanent status unconfirmed",
			due: (at: number) => `expected to become permanent ${formatTime(at, WHEN)} if no new messages arrive`,
			unverified: "waiting for verification; you can keep it permanently now",
			removal: "the original session was deleted from Pi; the archive will be removed after verification",
			atSource: (device: string) => `manage it on ${device}`,
			syncPending: "waiting to sync",
			syncLocal: "recorded on this device only",
			syncConfirmed: "confirmed by Homes",
			syncUnknown: "sync status unknown",
			keep: "Keep permanently",
			keepTitle: (title: string) => `Keep “${title}” permanently?`,
			keepText:
				"The archive stays even if the original session is deleted from Pi. Later messages in this session are kept permanently too. This can't be switched back to the waiting period.",
			keepBackup: "Archived content may be written to GitHub as readable text if backups are set up. Git history cannot be erased.",
			kept: "The archive is now permanent.",
			remove: "Delete archive",
			removeTitle: (title: string) => `Delete the archive of “${title}”?`,
			removeText: "Only the archive is deleted. The original session in Pi is not. This session will never be archived again.",
			removeCopies: "Synced devices are told to clear it. Other copies, backups and Git history cannot be erased.",
			removeFinal: "This cannot be undone.",
			removed: "Archive deleted",
			removedNote: "This session will not be archived again. The original session in Pi was not changed.",
			confirmSource: (device: string, session: string) => `Source: this device (${device}) · Session ${session}`,
			stale: "The archive changed after this page was loaded, so nothing was done. Check the latest content and try again.",
			expired: "The archive has changed, so the confirmation was cancelled. Check the latest content.",
			locale: "en",
			allShort: "All",
			showRetention: "Show retention",
			matchedCount: (count: number, more: boolean) =>
				more
					? `Showing ${formatNumber(count)}+ matching sessions`
					: `${formatNumber(count)} ${count === 1 ? "matching session" : "matching sessions"}`,
			resetFilters: "Reset filters",
			titleMatch: "Title match",
			continuedFrom: (device: string) => `From ${device}`,
			countShort: (count: number) => `${formatNumber(count)} ${count === 1 ? "msg" : "msgs"}`,
			today: "Today",
			yesterday: "Yesterday",
			rowLabel: (title: string, device: string, when: string, count: number, status: string, linked: string) =>
				[title, device, when, `${formatNumber(count)} ${count === 1 ? "message" : "messages"}`, status, linked]
					.filter(Boolean)
					.join(", "),
		},
		"zh-Hans": {
			ownerOnly: "仅所有者可以阅读档案。",
			ownerOnlyNote: "档案包含私人对话，不向其他成员显示任何内容。",
			unready: "编年史暂不可用",
			unreadyNote: "可能尚未初始化，或无法打开本机档案。请在插件设置中查看状态。",
			loading: "正在读取…",
			retry: "重试",
			search: "搜索标题和消息",
			clear: "清除搜索",
			device: "设备",
			allDevices: "全部设备",
			sessions: "已归档的会话",
			empty: "还没有已归档的会话",
			emptyNote: "会话归档并同步到本机后显示在这里。",
			noMatch: "没有匹配的会话",
			noMatchNote: "请更换关键词或设备。",
			untitled: "未命名会话",
			facts: (device: string, count: number, kept: string) => `${device} · ${formatNumber(count)} 条消息 · ${kept}`,
			source: (device: string, session: string) => `${device} · ${session}`,
			moreSessions: "显示更早的会话",
			back: "返回编年史",
			messages: "消息",
			first: "开头",
			latest: "最新",
			older: "显示更早的消息",
			newer: "显示更晚的消息",
			user: "用户",
			assistant: "助手",
			at: (at: number) => formatTime(at, WHEN),
			match: "命中",
			branch: "此会话的另一分支",
			lost: "命中的消息已不可用，已显示最新消息。",
			gone: "此会话已不可用",
			goneNote: "可能已被禁录或撤回。",
			cancel: "取消",
			joined: (first: string, second: string) => `${first} · ${second}`,
			permanent: "永久收录",
			notKept: "尚未永久收录",
			removing: "等待移除",
			unconfirmed: "永久状态未确认",
			due: (at: number) => `如无新消息，预计 ${formatTime(at, WHEN)} 永久收录`,
			unverified: "等待核实，可手动永久收录",
			removal: "原会话已从 Pi 中删除，核实后移除档案",
			atSource: (device: string) => `请在来源设备 ${device} 上操作`,
			syncPending: "等待同步",
			syncLocal: "仅在本机记录",
			syncConfirmed: "Homes 已确认",
			syncUnknown: "同步状态未知",
			keep: "永久收录",
			keepTitle: (title: string) => `永久收录“${title}”？`,
			keepText: "即使从 Pi 中删除原会话，档案也会保留。此会话之后的消息同样永久收录。永久收录后无法恢复为等待状态。",
			keepBackup: "如已配置备份，档案内容可能以可读文字写入 GitHub，Git 历史无法抹除。",
			kept: "已永久收录。",
			remove: "删除档案",
			removeTitle: (title: string) => `删除“${title}”的档案？`,
			removeText: "只删除档案，不删除 Pi 中的原会话。此会话今后不再收录。",
			removeCopies: "将通知其他设备清除。其他副本、备份和 Git 历史无法抹除。",
			removeFinal: "此操作无法撤销。",
			removed: "档案已删除",
			removedNote: "此会话今后不再收录，Pi 中的原会话未改动。",
			confirmSource: (device: string, session: string) => `来源：本机（${device}） · 会话 ${session}`,
			stale: "读取页面后档案有变化，未执行操作。请核对最新内容后重试。",
			expired: "档案有变化，原确认已取消。请核对最新内容。",
			locale: "zh-Hans",
			allShort: "全部",
			showRetention: "显示收录状态",
			matchedCount: (count: number, more: boolean) =>
				more ? `已加载 ${formatNumber(count)}+ 个匹配会话` : `${formatNumber(count)} 个匹配会话`,
			resetFilters: "重置筛选",
			titleMatch: "标题命中",
			continuedFrom: (device: string) => `接自 ${device}`,
			countShort: (count: number) => `${formatNumber(count)} 条`,
			today: "今天",
			yesterday: "昨天",
			rowLabel: (title: string, device: string, when: string, count: number, status: string, linked: string) =>
				[title, device, when, `${formatNumber(count)} 条消息`, status, linked].filter(Boolean).join("，"),
		},
	},
	"reader",
);

export type PageProps = ThingViewProps<typeof Browse, readonly [], Place>;
export type View = NonNullable<PageProps["held"]["can"]["view"]>;
export type Curate = NonNullable<PageProps["held"]["can"]["curate"]>;
/** 页面所在位置。地址中只有设备、会话和消息编号，不含标题、正文或关键词。 */
export type Place =
	| { readonly kind: "list" }
	| { readonly kind: "session"; readonly device: string; readonly session: string; readonly cursor?: MessageCursor };

const web = plugin(chronicle.name);
/** 筛选条件保留到页面关闭。关键词可能涉及隐私，不写入浏览器存储。 */
export const Filters = web.pageSlot<{ readonly query: string; readonly device: string }>("browse-filters", {
	initial: { query: "", device: "" },
});
type Listed = {
	/** 读取时的筛选条件。与当前条件不同时，结果仍在更新。 */
	readonly key: string;
	readonly ready: boolean;
	readonly devices: readonly string[];
	readonly sessions: readonly SessionSummary[];
	readonly more: boolean;
};
/** 已读取的列表。返回时立即显示，宿主才能恢复滚动位置。 */
export const Listing = web.pageSlot<Listed | undefined>("browse-listing", { initial: undefined });

/** 在本页删除的会话。删除不可撤销，迟到的读取结果据此排除，页面关闭后清空。 */
export const Removed = web.pageSlot<readonly string[]>("browse-removed", { initial: [] });
/** 列表是否展示收录状态。默认关闭，仅保存在当前页面会话中。 */
export const ShowRetention = web.pageSlot<boolean>("browse-show-retention", { initial: false });
export const archiveKey = ({ device, session }: { readonly device: string; readonly session: string }) => `${device}~${session}`;
/** 只有 Homes 会确认永久状态，旧传输没有永久标记。 */
export const isConfirmed = (info: RetentionInfo) => info.sync === "confirmed" && info.transport === "homes";
/** 收录状态的简短说明。其他设备的会话只有经 Homes 确认后才显示为永久收录。 */
export const keptOf = (info: RetentionInfo | undefined): "permanent" | "notKept" | "removing" | "unconfirmed" => {
	if (info === undefined || info.phase === "unknown") return "unconfirmed";
	if (info.phase === "permanent") return info.local || isConfirmed(info) ? "permanent" : "unconfirmed";
	if (!info.local) return "unconfirmed";
	return info.phase === "removing" ? "removing" : "notKept";
};

export const PAGE_SIZE = 50;
export const QUERY_MAX = 200;
const POLL_MS = 30_000;

export const termsOf = (query: string) => query.split(/\s+/u).filter(Boolean);
export const keyOf = ({ entry, conversation }: MessageCursor) => `${entry}~${conversation}`;
export const cursorOf = ({ entry, conversation }: PageMessage): MessageCursor => ({ entry, conversation });

/** 服务端拒绝访问时先清除页面上的内容，再交给 `useAction` 处理。 */
export function useReading(view: View, refuse: () => void) {
	const { overlap } = useAction(view);
	return useCallback(
		<T,>(call: Parameters<typeof overlap<T>>[0]) =>
			overlap<T>(async (ctx) => {
				try {
					return await call(ctx);
				} catch (error) {
					if (isChordError(error, "forbidden")) refuse();
					throw error;
				}
			}),
		[overlap, refuse],
	);
}

/** 页面可见时定期调用，重新可见时立即调用。 */
export function usePoll(poll: () => void) {
	const latest = useRef(poll);
	useLayoutEffect(() => {
		latest.current = poll;
	}, [poll]);
	useEffect(() => {
		const tick = () => {
			if (document.visibilityState === "visible") latest.current();
		};
		const timer = setInterval(tick, POLL_MS);
		document.addEventListener("visibilitychange", tick);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, []);
}

/**
 * 内容变化前后保持首个可见行的位置。更新前调用返回的函数，`content` 改变并绘制后校正滚动。
 * 滚动容器须关闭浏览器自带的滚动锚定，以免重复校正。
 */
export function useKeepPlace(scroller: RefObject<HTMLElement | null>, content: unknown) {
	const kept = useRef<{ readonly key: string; readonly top: number }>(undefined);
	useLayoutEffect(() => {
		const { current: element } = scroller;
		const { current: row } = kept;
		kept.current = undefined;
		// 宿主正在恢复位置时不干预。
		if (element === null || row === undefined || element.dataset.restoring !== undefined) return;
		const now = rowsOf(element).find((each) => each.dataset.scrollAnchor === row.key);
		if (now !== undefined) element.scrollTop += now.getBoundingClientRect().top - row.top;
	}, [content]);
	return useCallback(() => {
		const { current: element } = scroller;
		if (element === null) return;
		const view = element.getBoundingClientRect().top;
		const row = rowsOf(element).find((each) => each.getBoundingClientRect().bottom > view);
		const key = row?.dataset.scrollAnchor;
		if (row !== undefined && key !== undefined) kept.current = { key, top: row.getBoundingClientRect().top };
	}, [scroller]);
}
const rowsOf = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>("[data-scroll-anchor]")];

/** 整页的空白、无权限和不可用状态。 */
export function Blank({ state, title, note, children }: { state: string; title: string; note?: string; children?: ReactNode }) {
	return (
		<EmptyState.Root data-chronicle-blank={state} role="status">
			<EmptyState.Body>
				<EmptyState.Copy>
					<EmptyState.Title level={2}>{title}</EmptyState.Title>
					{note === undefined ? null : <EmptyState.Description>{note}</EmptyState.Description>}
				</EmptyState.Copy>
				{children === undefined ? null : <EmptyState.Actions>{children}</EmptyState.Actions>}
			</EmptyState.Body>
		</EmptyState.Root>
	);
}

/** 长消息中单字关键词可能命中极多处，只标出前面这些。 */
const MARKS_MAX = 200;

/** 标出关键词，其余内容保持纯文本。 */
export function Marked({ text, terms }: { readonly text: string; readonly terms: readonly string[] }) {
	if (terms.length === 0) return text;
	// u 模式下普通连字符不是元字符，转义为 \- 会导致 RegExp 语法错误，因此只转义真正的正则元字符。
	const longest = [...terms].sort((a, b) => b.length - a.length).map((term) => term.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&"));
	const parts: ReactNode[] = [];
	let from = 0;
	for (const found of text.matchAll(new RegExp(longest.join("|"), "giu"))) {
		if (parts.length >= MARKS_MAX * 2) break;
		parts.push(
			text.slice(from, found.index),
			<Strong key={found.index} data-chronicle-mark="">
				{found[0]}
			</Strong>,
		);
		from = found.index + found[0].length;
	}
	return [...parts, text.slice(from)];
}
