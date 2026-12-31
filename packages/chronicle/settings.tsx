import { Button, Stack } from "@earendil-works/elanor-react";
import { formatNumber, formatTime, type Static, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ActionRow,
	ConfirmSheet,
	DeleteIcon,
	ErrorLine,
	InputRow,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SheetFrame,
	SwitchRow,
	type ThingSettingsProps,
	UndoIcon,
	useAction,
	useMessages,
	useSheet,
	useTargetNames,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import type { Archive, Defaults, DevicePresence, Grant, Overview, Progress, Results, Transport } from "./contract.ts";
import { chronicle } from "./plugin.ts";
import styles from "./web.module.css";

const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** 设置界面的文案。命名空间与 contract.ts 的 messages 分开，避免重复注册。 */
export const words = chronicle.messages(
	{
		en: {
			ownerOnly: "Only the owner can manage the archive.",
			loading: "Loading…",
			statusLabel: "Status",
			disabled: "Not set up",
			ready: "Ready",
			syncing: "Syncing",
			error: "Needs attention",
			setup: "Follow the README to set up the archive, then restart Pi Roam.",
			transportLabel: "Sync mode",
			transportHomes: "Homes service",
			transportGithub: "GitHub (legacy)",
			transportFolder: "Local folder (legacy)",
			homesOnlineNote: "Live connection online",
			homesOfflineNote: "Offline; using local cache",
			homesSyncingNote: "Syncing with Homes service",
			homesErrorNote: "Connection unavailable; using local cache",
			homesDefaultNote: "Synced via Homes service with local cache",
			device: "This device",
			noDevice: "Not set",
			pending: "Waiting to sync",
			queue: "Offline queue",
			queueEmpty: "Empty",
			queueCount: (count: number) => `${formatNumber(count)}`,
			queuePendingNote: "Queued locally; sent automatically on reconnect.",
			queueEmptyNote: "All local changes sent.",
			filtered: "Possible credentials skipped here",
			count: (count: number) => formatNumber(count),
			lastSync: "Last synced",
			never: "Never",
			at: (at: number) => formatTime(at, WHEN),
			lagNone: "Waiting for first sync",
			lagUnderMinute: "Sync lag < 1 min",
			lagMinutes: (minutes: number) => `Sync lag ~${formatNumber(minutes)} min`,
			lagHours: (hours: number) => `Sync lag ~${formatNumber(hours)} hr`,
			lagDays: (days: number) => `Sync lag ~${formatNumber(days)} d`,
			devicesHeading: "Devices",
			devicesSummary: (online: number, total: number) => `${formatNumber(online)} of ${formatNumber(total)} devices online`,
			noDevices: "No device status yet.",
			selfTag: "This device",
			online: "Online",
			offline: "Offline",
			lastSeenAt: (at: number) => `Last seen: ${formatTime(at, WHEN)}`,
			neverSeen: "Never seen",
			refresh: "Refresh",
			sync: "Sync now",
			defaultsHeading: "Global defaults",
			defaultsNote:
				"Applies to a single-user Pi used only by you, including regular main sessions with inherited access across workspaces. Sessions shared with other people, groups, or active invites, as well as archived, deleted, and permanently excluded sessions, are not included. Listed sessions below override these defaults.",
			globalArchive: "Archive by default",
			globalArchiveWhat:
				"Archives existing history and new messages of eligible sessions; independent of default search. Turning on starts their session workers without sending messages.",
			globalRead: "Search the whole archive by default",
			globalReadWhat:
				"Lets eligible sessions' main agents search archived messages of all sessions on all devices; independent of default archiving.",
			globalArchiveTitle: "Enable default archiving?",
			globalArchiveConfirm:
				"Eligible sessions will start their workers (without sending messages) to archive existing history and future messages. Archived content is stored and backed up as readable plaintext; filters can miss secrets, and existing copies and Git history cannot be erased. Exclude sensitive sessions below first (you can exclude them before turning this on). Default archiving and default search are independent.",
			globalReadTitle: "Enable default archive search?",
			globalReadConfirm:
				"Warning: on this single-user Pi, the main agent of every eligible main session not listed below (including sessions with inherited access) will be able to search all archived messages across all sessions and devices. What it finds is sent to the model each session uses.",
			enable: "Enable",
			progress: "Global scan progress",
			progressRunning: "Scanning…",
			progressFailedValue: (failed: number) => `${formatNumber(failed)} failed`,
			progressPair: (done: number, total: number) => `${formatNumber(done)} / ${formatNumber(total)}`,
			progressRunningNote: "Starting eligible session workers to catch up history (global defaults only, excluding manual grants).",
			progressRunningFailed: (failed: number) =>
				`Starting eligible session workers (excluding manual grants); ${formatNumber(failed)} failed so far.`,
			progressFailedNote: (failed: number) =>
				`${formatNumber(failed)} sessions unfinished (global defaults only, excluding manual grants). Retry to scan them again.`,
			progressUnfinishedNote:
				"Some sessions are unfinished (global defaults only, excluding manual grants). Retry to continue scanning.",
			progressDoneNote: "Global-default scan finished (excluding manual grants).",
			progressEmptyNote: "No eligible sessions to scan yet (global defaults only, excluding manual grants).",
			retryScan: "Retry unfinished",
			rescan: "Rescan",
			grants: "Session access",
			grantsNote:
				"Sessions not listed are not archived and cannot search. You can also exclude sensitive sessions below before turning on global defaults. Granting archive access starts the session worker without sending any message.",
			grantsDefaultsNote:
				"Sessions listed here override global defaults. Set archiving to Paused and search off to exclude a session. Open a session to restore defaults or never archive it.",
			noGrants: "No sessions listed.",
			noGrantsDefaults: "No session overrides. Eligible sessions follow the global defaults above.",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
			grantExcluded: (archive: string, read: string) => `Excluded · ${archive} · ${read}`,
			readOn: "Can search the whole archive",
			readOff: "Cannot search",
			archive: "Archiving",
			off: "Paused",
			new: "New messages",
			all: "All history",
			offWhat: "Archives nothing more. What is already archived stays.",
			newWhat: "Archives messages from the moment access is given.",
			allWhat: "Archives the session's existing history and new messages.",
			read: "Search the whole archive",
			readWhat: "Lets this session's main agent read archived messages of every session on every device.",
			inherit: "Use global defaults",
			inheritTitle: (name: string) => `Use global defaults for ${name}?`,
			inheritArchive:
				"This session will follow global defaults: its existing history and new messages will be archived and synced as readable plaintext (existing copies and Git history cannot be erased), starting its session worker without sending messages.",
			inheritAct: "Use defaults",
			add: "Add a session",
			addDefaultsNote:
				"You can exclude sensitive sessions even before enabling global defaults: paste a session ID or link, keep Archiving paused and search off, then choose Exclude session. Excluding does not remove earlier copies.",
			session: "Session ID",
			sessionWhat: "A session UUID, or a link containing /w/…/UUID",
			sessionNamed: (name: string) => `Session: ${name}`,
			sessionUnknown: "This session was not found on this Pi. Check the ID.",
			save: "Give access",
			exclude: "Exclude session",
			invalid: "Enter a session UUID or a session link.",
			notSession: "This link is to a workspace. Open the session and copy its link.",
			listed: "This session is already listed. Change it in the list above.",
			confirmTitle: (name: string) => `Change access for ${name}?`,
			confirmAll:
				"The session's existing history will also be archived and synced as readable plaintext. Existing copies and Git history cannot be erased.",
			confirmRead:
				"Warning: the main agent of this session will be able to search every archived message of all sessions and devices. What it finds is sent to the model it uses. Allow this only for a session you trust.",
			confirm: "Allow",
			forget: "Never archive this session…",
			forgetTitle: (name: string) => `Never archive ${name}?`,
			forgetText:
				"This device will permanently stop archiving this session, even when global defaults are enabled. Its messages are removed from the search index, and synced devices are told to clear them. Existing Git backup history cannot be erased.",
			forgetAct: "Never archive",
			search: "Search the archive",
			searchNote:
				"Finds messages containing every word. Results are old messages shown as plain text and are not sent to any agent.",
			query: "Keywords",
			queryHint: "Separate words with spaces",
			deviceFilter: "Device (optional)",
			deviceFilterWhat: "The full device name",
			searchAct: "Search",
			noResults: "No matching messages.",
			limited: (count: number) => `Showing the ${formatNumber(count)} newest matches. Add keywords to narrow them down.`,
			user: "User",
			assistant: "Assistant",
			source: (role: string, at: number, device: string, session: string) =>
				`${role} · ${formatTime(at, WHEN)} · ${device} · ${session}`,
			unnamed: (id: string) => `Session ${id}`,
			around: "Show surrounding messages",
			aroundTitle: "Surrounding messages",
			gone: "This message is no longer in the index.",
		},
		"zh-Hans": {
			ownerOnly: "仅 owner 可以管理档案。",
			loading: "正在读取…",
			statusLabel: "状态",
			disabled: "未初始化",
			ready: "就绪",
			syncing: "正在同步",
			error: "出现问题",
			setup: "请按 README 完成初始化，然后重启 Pi Roam。",
			transportLabel: "同步方式",
			transportHomes: "Homes 服务",
			transportGithub: "GitHub（旧模式）",
			transportFolder: "本地目录（旧模式）",
			homesOnlineNote: "实时连接在线",
			homesOfflineNote: "当前离线，使用本机缓存",
			homesSyncingNote: "正在与 Homes 服务同步",
			homesErrorNote: "连接异常，使用本机缓存",
			homesDefaultNote: "经 Homes 服务同步并缓存在本机",
			device: "本机设备",
			noDevice: "未设置",
			pending: "待同步",
			queue: "离线队列",
			queueEmpty: "已清空",
			queueCount: (count: number) => `${formatNumber(count)} 条`,
			queuePendingNote: "暂存本机，恢复连接后自动补发",
			queueEmptyNote: "本机改动已全部发出",
			filtered: "跳过疑似含凭据的消息（本机）",
			count: (count: number) => formatNumber(count),
			lastSync: "上次同步",
			never: "从未同步",
			at: (at: number) => formatTime(at, WHEN),
			lagNone: "等待首次同步",
			lagUnderMinute: "同步延迟 < 1 分钟",
			lagMinutes: (minutes: number) => `同步延迟约 ${formatNumber(minutes)} 分钟`,
			lagHours: (hours: number) => `同步延迟约 ${formatNumber(hours)} 小时`,
			lagDays: (days: number) => `同步延迟约 ${formatNumber(days)} 天`,
			devicesHeading: "设备状态",
			devicesSummary: (online: number, total: number) => `共 ${formatNumber(total)} 台设备，${formatNumber(online)} 台在线`,
			noDevices: "暂未获取到设备状态。",
			selfTag: "本机",
			online: "在线",
			offline: "离线",
			lastSeenAt: (at: number) => `最近在线：${formatTime(at, WHEN)}`,
			neverSeen: "从未在线",
			refresh: "刷新",
			sync: "立即同步",
			defaultsHeading: "全局默认授权",
			defaultsNote:
				"适用于仅自己使用的单人实例，包含所有工作区中默认继承权限的普通主会话；不含已授权给他人或群组、有有效邀请、已归档、已删除及永久禁录的会话。下方单独列出的会话优先于全局默认。",
			globalArchive: "默认归档",
			globalArchiveWhat: "归档符合条件会话的历史和后续消息；与默认检索相互独立。开启时会启动会话进程，不会发送消息。",
			globalRead: "默认检索全部档案",
			globalReadWhat: "允许符合条件会话的主代理检索所有设备、所有会话的归档消息；与默认归档相互独立。",
			globalArchiveTitle: "开启全局默认归档？",
			globalArchiveConfirm:
				"将启动符合条件的会话进程，补录历史并同步后续消息，不会向模型提问。归档内容会以可读明文保存与备份，过滤可能遗漏敏感信息，已有副本和 Git 历史无法抹除。请先在下方排除敏感会话（全局未开时也可先排除）。默认归档与默认检索相互独立，不会自动开放检索。",
			globalReadTitle: "开启全局默认检索？",
			globalReadConfirm:
				"所有符合条件的主会话（含今后新建的会话）都能检索各设备的全部档案，结果会发送给各自使用的模型。下方单独设置的权限优先。",
			enable: "开启",
			progress: "全局扫描进度",
			progressRunning: "正在扫描…",
			progressFailedValue: (failed: number) => `${formatNumber(failed)} 个失败`,
			progressPair: (done: number, total: number) => `${formatNumber(done)} / ${formatNumber(total)}`,
			progressRunningNote: "正在启动符合条件的会话进程并补录历史（全局默认范围累计，不含手动授权）。",
			progressRunningFailed: (failed: number) =>
				`正在启动符合条件的会话进程（不含手动授权），已有 ${formatNumber(failed)} 个失败。`,
			progressFailedNote: (failed: number) =>
				`有 ${formatNumber(failed)} 个会话未完成（全局默认范围累计，不含手动授权），可重试未完成会话。`,
			progressUnfinishedNote: "仍有未完成会话（全局默认范围累计，不含手动授权），可点击重试继续扫描。",
			progressDoneNote: "全局默认范围内的会话已扫描完成（不含手动授权）。",
			progressEmptyNote: "暂未发现全局默认范围内待扫描的会话（不含手动授权）。",
			retryScan: "重试未完成会话",
			rescan: "重新扫描",
			grants: "会话授权",
			grantsNote:
				"未列出的会话不会归档，也不能检索。开启全局默认前，也可在下方先添加并排除敏感会话。开启归档时会启动会话进程，不会发送消息。",
			grantsDefaultsNote:
				"下方列出的会话优先于全局默认。设为“暂停”且关闭检索即可排除该会话；点开会话可恢复继承全局默认或永久禁录。",
			noGrants: "尚未授权任何会话。",
			noGrantsDefaults: "暂无单独设置的会话，符合条件的会话按上方全局默认生效。",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
			grantExcluded: (archive: string, read: string) => `已排除 · ${archive} · ${read}`,
			readOn: "可检索全部档案",
			readOff: "不可检索",
			archive: "归档",
			off: "暂停",
			new: "仅新消息",
			all: "全部历史",
			offWhat: "停止归档，已归档的内容保留。",
			newWhat: "归档授权之后的消息。",
			allWhat: "归档该会话已有的历史和之后的消息。",
			read: "检索全部档案",
			readWhat: "允许该会话的主代理读取所有设备、所有会话的归档消息。",
			inherit: "恢复继承全局默认",
			inheritTitle: (name: string) => `恢复“${name}”继承全局默认？`,
			inheritArchive:
				"恢复后将按全局默认以可读明文归档并同步该会话的全部历史和后续消息（已有副本和 Git 历史无法抹除），并启动会话工作进程，不会向模型发送消息。",
			inheritAct: "恢复继承",
			add: "添加会话",
			addDefaultsNote:
				"全局默认未开启时也可先排除敏感会话：粘贴会话链接或 ID，保持“暂停”并关闭检索后点击“排除此会话”。排除不会删除已有档案。",
			session: "会话 ID",
			sessionWhat: "会话 UUID，或包含 /w/…/UUID 的链接",
			sessionNamed: (name: string) => `会话：${name}`,
			sessionUnknown: "在本机找不到此会话，请核对 ID。",
			save: "授权",
			exclude: "排除此会话",
			invalid: "请输入会话 UUID 或会话链接。",
			notSession: "此链接指向工作区。请打开会话后复制链接。",
			listed: "此会话已在列表中，请在上方列表修改。",
			confirmTitle: (name: string) => `更改“${name}”的授权？`,
			confirmAll: "该会话已有的全部历史也会以可读明文归档并同步，已有副本和 Git 历史无法抹除。",
			confirmRead:
				"警告：该会话的主代理将可以检索所有设备、所有会话的全部归档消息，检索到的内容会发送给它使用的模型。请仅授权给信任的会话。",
			confirm: "允许",
			forget: "永久禁录此会话…",
			forgetTitle: (name: string) => `永久禁录“${name}”？`,
			forgetText:
				"本机将永久停止归档此会话，开启全局默认也不会再录；同时从查询索引清除并通知其他设备同步清除。已有的 Git 备份历史无法抹除。",
			forgetAct: "永久禁录",
			search: "搜索档案",
			searchNote: "查找包含全部关键词的消息。结果是以纯文本显示的历史消息，不会发送给任何代理。",
			query: "关键词",
			queryHint: "多个词用空格分隔",
			deviceFilter: "设备（可选）",
			deviceFilterWhat: "填写完整的设备名",
			searchAct: "搜索",
			noResults: "没有匹配的消息。",
			limited: (count: number) => `仅显示最新的 ${formatNumber(count)} 条，可增加关键词缩小范围。`,
			user: "用户",
			assistant: "助手",
			source: (role: string, at: number, device: string, session: string) =>
				`${role} · ${formatTime(at, WHEN)} · ${device} · ${session}`,
			unnamed: (id: string) => `会话 ${id}`,
			around: "查看前后消息",
			aroundTitle: "前后消息",
			gone: "索引中已没有这条消息。",
		},
	},
	"settings",
);

type Props = ThingSettingsProps<typeof Archive>;
type Manage = NonNullable<Props["held"]["can"]["manage"]>;
type Query = NonNullable<Props["held"]["can"]["query"]>;
type Message = Static<typeof Results>["messages"][number];
type Access = Omit<Grant, "session">;

const MODES = ["off", "new", "all"] as const;
const MODE_NOTES = { off: "offWhat", new: "newWhat", all: "allWhat" } as const;
const TRANSPORT_LABELS: Record<Transport, "transportHomes" | "transportGithub" | "transportFolder"> = {
	homes: "transportHomes",
	github: "transportGithub",
	folder: "transportFolder",
};
const NO_ACCESS: Access = { archive: "off", read: false };
const POLL_MS = 3000;
const HOMES_POLL_MS = 30_000;
const MINUTE_MS = 60_000;
const LAG_WARN_MS = 2 * MINUTE_MS;
const RESULT_LIMIT = 30;
const AROUND_RADIUS = 3;
/** 与 contract.ts 中 Query 的长度上限一致。 */
const QUERY_MAX = 256;
const DEVICE_MAX = 40;

type LagInfo =
	| { readonly kind: "none" }
	| { readonly kind: "fresh"; readonly unit: "underMinute" | "minute"; readonly value: number }
	| { readonly kind: "delayed"; readonly unit: "minute" | "hour" | "day"; readonly value: number };

function lagOf(lastSync: number, now: number): LagInfo {
	if (lastSync <= 0) return { kind: "none" };
	const elapsed = Math.max(0, now - lastSync);
	if (elapsed < MINUTE_MS) return { kind: "fresh", unit: "underMinute", value: 0 };
	const minutes = Math.floor(elapsed / MINUTE_MS);
	if (elapsed < LAG_WARN_MS) return { kind: "fresh", unit: "minute", value: minutes };
	if (elapsed < 60 * MINUTE_MS) return { kind: "delayed", unit: "minute", value: minutes };
	if (elapsed < 24 * 60 * MINUTE_MS) return { kind: "delayed", unit: "hour", value: Math.floor(elapsed / (60 * MINUTE_MS)) };
	return { kind: "delayed", unit: "day", value: Math.floor(elapsed / (24 * 60 * MINUTE_MS)) };
}

export function ArchiveSettings({ held, readOnly }: Props) {
	const { t } = useMessages(words);
	const { manage, query } = held.can;
	if (manage === undefined) return <RowNote>{t("ownerOnly")}</RowNote>;
	return <Manager manage={manage} query={query} readOnly={readOnly} />;
}

type ManagerProps = { readonly manage: Manage; readonly query: Query | undefined; readonly readOnly: boolean };

function Manager({ manage, query, readOnly }: ManagerProps) {
	const { t } = useMessages(words);
	const [overview, setOverview] = useState<Overview>();
	const [now, setNow] = useState(() => Date.now());
	const [manualPending, setManualPending] = useState(false);
	const reading = useAction(manage);
	const syncing = useAction(manage);
	// 写操作和更新的读取都会推进序号，丢弃早先发出但晚到的状态响应，防止乱序覆盖。
	const version = useRef(0);
	const inFlight = useRef(0);
	const manualFlight = useRef(0);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const wrote = useCallback((next: Overview) => {
		version.current += 1;
		setOverview(next);
		setNow(Date.now());
	}, []);
	const { overlap } = reading;
	const refresh = useCallback(
		async (manual = false) => {
			version.current += 1;
			const token = version.current;
			inFlight.current += 1;
			if (manual) {
				manualFlight.current += 1;
				setManualPending(true);
			}
			try {
				await overlap(async (ctx) => {
					const next = await manage.status({}, ctx);
					if (!alive.current || version.current !== token) return;
					setOverview(next);
					setNow(Date.now());
				});
			} finally {
				inFlight.current -= 1;
				if (manual) {
					manualFlight.current -= 1;
					if (alive.current) setManualPending(manualFlight.current > 0);
				}
			}
		},
		[manage, overlap],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const isHomes = overview?.transport === "homes";
	const fastPolling = overview?.status === "syncing" || overview?.progress.running === true;
	const pollInterval = fastPolling ? POLL_MS : isHomes ? HOMES_POLL_MS : undefined;
	useEffect(() => {
		if (pollInterval === undefined) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
		const clear = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};
		const schedule = () => {
			clear();
			if (cancelled || !visible()) return;
			timer = setTimeout(() => {
				timer = undefined;
				if (cancelled || !visible()) return;
				void poll();
			}, pollInterval);
		};
		const poll = async () => {
			if (inFlight.current === 0) await refresh(false);
			schedule();
		};
		const onVisibility = () => {
			if (!visible()) return clear();
			clear();
			void poll();
		};
		schedule();
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			cancelled = true;
			clear();
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [pollInterval, refresh]);

	const enabled = overview !== undefined && overview.device !== "";
	const selfPresence = overview?.devices?.find((item) => item.device === overview.device);
	const lag = overview === undefined ? { kind: "none" as const } : lagOf(overview.lastSync, now);
	const lagText =
		lag.kind === "none"
			? t("lagNone")
			: lag.unit === "underMinute"
				? t("lagUnderMinute")
				: lag.unit === "minute"
					? t("lagMinutes", lag.value)
					: lag.unit === "hour"
						? t("lagHours", lag.value)
						: t("lagDays", lag.value);
	const homesNote =
		overview?.status === "error"
			? t("homesErrorNote")
			: overview?.status === "syncing"
				? t("homesSyncingNote")
				: selfPresence === undefined
					? t("homesDefaultNote")
					: t(selfPresence.online ? "homesOnlineNote" : "homesOfflineNote");
	const showDevices = overview !== undefined && (isHomes || overview.devices !== undefined);
	return (
		<Stack align="stretch" gap="small">
			{overview === undefined ? (
				reading.error === undefined ? (
					<RowNote>{t("loading")}</RowNote>
				) : null
			) : (
				<>
					<RowList>
						<ValueRow data={{ "data-chronicle-status": overview.status }} label={t("statusLabel")} value={t(overview.status)} />
						{overview.transport === undefined ? null : (
							<ValueRow
								data={{ "data-chronicle-transport": overview.transport }}
								label={t("transportLabel")}
								description={isHomes ? homesNote : undefined}
								value={t(TRANSPORT_LABELS[overview.transport])}
							/>
						)}
						<ValueRow label={t("device")} value={overview.device || t("noDevice")} />
						{isHomes ? (
							<ValueRow
								data={{ "data-chronicle-queue": String(overview.pending) }}
								Icon={overview.pending > 0 && (overview.status === "error" || lag.kind === "delayed") ? WarningIcon : undefined}
								label={t("queue")}
								description={t(overview.pending > 0 ? "queuePendingNote" : "queueEmptyNote")}
								value={overview.pending === 0 ? t("queueEmpty") : t("queueCount", overview.pending)}
							/>
						) : (
							<ValueRow label={t("pending")} value={t("count", overview.pending)} />
						)}
						<ValueRow label={t("filtered")} value={t("count", overview.filtered)} />
						<ValueRow
							data={isHomes ? { "data-chronicle-sync-lag": lag.kind } : undefined}
							Icon={
								isHomes && (lag.kind === "delayed" || (lag.kind === "none" && overview.status === "error"))
									? WarningIcon
									: undefined
							}
							label={t("lastSync")}
							description={isHomes ? lagText : undefined}
							value={overview.lastSync === 0 ? t("never") : t("at", overview.lastSync)}
						/>
					</RowList>
					<ErrorLine text={overview.problem || undefined} />
					{enabled ? null : <RowNote>{t("setup")}</RowNote>}
				</>
			)}
			<Stack direction="row" gap="small" wrap="wrap">
				<Button data-chronicle-refresh="" hierarchy="secondary" pending={manualPending} onClick={() => void refresh(true)}>
					{t("refresh")}
				</Button>
				{enabled && !readOnly ? (
					<Button
						data-chronicle-sync=""
						hierarchy="secondary"
						disabled={overview.status === "syncing"}
						pending={syncing.pending}
						onClick={() => void syncing.run(async (ctx) => wrote(await manage.sync({}, ctx)))}
					>
						{t("sync")}
					</Button>
				) : null}
			</Stack>
			<ErrorLine text={syncing.error ?? reading.error} />
			{showDevices ? <Devices devices={overview.devices ?? []} ownDevice={overview.device} /> : null}
			{enabled ? (
				<GlobalDefaults
					defaults={overview.defaults}
					manage={manage}
					progress={overview.progress}
					readOnly={readOnly}
					wrote={wrote}
				/>
			) : null}
			{enabled ? (
				<Grants defaults={overview.defaults} grants={overview.grants} manage={manage} readOnly={readOnly} wrote={wrote} />
			) : null}
			{enabled && query !== undefined ? (
				<Search key={overview.grants.map((grant) => grant.session).join(",")} device={overview.device} query={query} />
			) : null}
		</Stack>
	);
}

type DevicesProps = {
	readonly devices: readonly DevicePresence[];
	readonly ownDevice: string;
};

function Devices({ devices, ownDevice }: DevicesProps) {
	const { t } = useMessages(words);
	const onlineCount = devices.filter((item) => item.online).length;
	return (
		<>
			<RowHeading>{t("devicesHeading")}</RowHeading>
			{devices.length === 0 ? (
				<RowNote data={{ "data-chronicle-devices": "empty" }}>{t("noDevices")}</RowNote>
			) : (
				<>
					<RowNote>{t("devicesSummary", onlineCount, devices.length)}</RowNote>
					<RowList data={{ "data-chronicle-devices": "" }}>
						{devices.map((item) => (
							<ValueRow
								key={item.device}
								data={{ "data-chronicle-device-item": item.device, "data-online": String(item.online) }}
								label={
									<span className={styles.deviceLabel}>
										<span className={styles.deviceName}>{item.device}</span>
										{item.device === ownDevice ? <span className={styles.selfBadge}>{t("selfTag")}</span> : null}
									</span>
								}
								description={item.lastSeen === 0 ? t("neverSeen") : t("lastSeenAt", item.lastSeen)}
								value={
									<span className={item.online ? styles.statusOnline : styles.statusOffline}>
										<span aria-hidden="true" className={styles.statusDot} />
										{t(item.online ? "online" : "offline")}
									</span>
								}
							/>
						))}
					</RowList>
				</>
			)}
		</>
	);
}

type GlobalDefaultsProps = {
	readonly defaults: Defaults;
	readonly progress: Progress;
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly wrote: (next: Overview) => void;
};

function GlobalDefaults({ defaults, progress, manage, readOnly, wrote }: GlobalDefaultsProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const rescanning = useAction(manage);
	const [asked, setAsked] = useState<Defaults>();
	const change = (next: Defaults) => {
		if ((next.archive && !defaults.archive) || (next.read && !defaults.read)) return setAsked(next);
		void action.run(async (ctx) => wrote(await manage.defaults(next, ctx)));
	};
	const unfinished = progress.failed > 0 || (progress.total > 0 && progress.done < progress.total);
	const showProgress = defaults.archive || progress.running || progress.total > 0 || progress.failed > 0;
	const showRescan = !readOnly && (defaults.archive || unfinished);
	const percent = progress.total > 0 ? Math.min(100, Math.max(0, Math.round((progress.done / progress.total) * 100))) : 0;
	const progressValue =
		progress.running && progress.total === 0
			? t("progressRunning")
			: progress.total > 0
				? t("progressPair", progress.done, progress.total)
				: progress.failed > 0
					? t("progressFailedValue", progress.failed)
					: t("count", 0);
	const progressDescription = progress.running
		? progress.failed > 0
			? t("progressRunningFailed", progress.failed)
			: t("progressRunningNote")
		: progress.failed > 0
			? t("progressFailedNote", progress.failed)
			: unfinished
				? t("progressUnfinishedNote")
				: progress.total > 0
					? t("progressDoneNote")
					: t("progressEmptyNote");
	const enablesArchive = Boolean(asked?.archive && !defaults.archive);
	const enablesRead = Boolean(asked?.read && !defaults.read);
	return (
		<>
			<RowHeading>{t("defaultsHeading")}</RowHeading>
			<RowNote>{t("defaultsNote")}</RowNote>
			<RowList>
				<SwitchRow
					checked={defaults.archive}
					data={{ "data-chronicle-global-archive": "" }}
					disabled={action.pending}
					label={t("globalArchive")}
					description={t("globalArchiveWhat")}
					onChange={readOnly ? undefined : (archive) => change({ ...defaults, archive })}
				/>
				<SwitchRow
					checked={defaults.read}
					data={{ "data-chronicle-global-read": "" }}
					disabled={action.pending}
					Icon={WarningIcon}
					label={t("globalRead")}
					description={t("globalReadWhat")}
					onChange={readOnly ? undefined : (read) => change({ ...defaults, read })}
				/>
				{showProgress ? (
					<ValueRow
						data={{ "data-chronicle-progress": progress.running ? "running" : progress.failed > 0 ? "failed" : "idle" }}
						Icon={progress.failed > 0 ? WarningIcon : undefined}
						label={t("progress")}
						description={progressDescription}
						value={progressValue}
					/>
				) : null}
			</RowList>
			{showProgress && progress.total > 0 ? (
				<div
					aria-label={t("progress")}
					aria-valuemax={progress.total}
					aria-valuemin={0}
					aria-valuenow={Math.min(progress.done, progress.total)}
					className={styles.progressTrack}
					role="progressbar"
				>
					<div
						className={
							!progress.running && progress.failed > 0 ? `${styles.progressFill} ${styles.progressFillFailed}` : styles.progressFill
						}
						style={{ inlineSize: `${percent}%` }}
					/>
				</div>
			) : null}
			{showRescan ? (
				<div className={styles.actions}>
					<Button
						data-chronicle-rescan=""
						disabled={progress.running}
						hierarchy="secondary"
						pending={rescanning.pending}
						onClick={() => void rescanning.run(async (ctx) => wrote(await manage.rescan({}, ctx)))}
					>
						{t(unfinished ? "retryScan" : "rescan")}
					</Button>
				</div>
			) : null}
			<ErrorLine text={rescanning.error ?? action.error} />
			{asked === undefined ? null : (
				<ConfirmSheet
					title={t(enablesRead ? "globalReadTitle" : "globalArchiveTitle")}
					text={
						<>
							{enablesArchive ? <span>{t("globalArchiveConfirm")} </span> : null}
							{enablesRead ? <strong>{t("globalReadConfirm")}</strong> : null}
						</>
					}
					act={t("enable")}
					danger={enablesRead}
					data={{ "data-chronicle-global-confirm": "" }}
					onConfirm={async (ctx) => wrote(await manage.defaults(asked, ctx))}
					onClose={() => setAsked(undefined)}
				/>
			)}
		</>
	);
}

const GRANT_SHEET = "grant";

type GrantsProps = {
	readonly defaults: Defaults;
	readonly grants: readonly Grant[];
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly wrote: (next: Overview) => void;
};

function Grants({ defaults, grants, manage, readOnly, wrote }: GrantsProps) {
	const { t } = useMessages(words);
	const nameOf = useSessionNames(grants.map((grant) => grant.session));
	const sheet = useSheet();
	const [picked, setPicked] = useState<Grant>();
	const hasDefaults = defaults.archive || defaults.read;
	// 禁录或恢复继承后该会话会从列表中消失，此时沿用打开时的授权，直到确认框和面板依次关闭。
	const shown = grants.find((grant) => grant.session === picked?.session) ?? picked;
	return (
		<>
			<RowHeading>{t("grants")}</RowHeading>
			<RowNote>{t(hasDefaults ? "grantsDefaultsNote" : "grantsNote")}</RowNote>
			{grants.length === 0 ? <RowNote>{t(hasDefaults ? "noGrantsDefaults" : "noGrants")}</RowNote> : null}
			<RowList>
				{grants.map((grant) => {
					const excluded = grant.archive === "off" && !grant.read;
					return (
						<ValueRow
							key={grant.session}
							data={{ "data-chronicle-grant": grant.session }}
							label={nameOf(grant.session)}
							description={t(excluded ? "grantExcluded" : "grantLine", t(grant.archive), t(grant.read ? "readOn" : "readOff"))}
							onChoose={
								readOnly
									? undefined
									: () => {
											setPicked(grant);
											sheet.open(GRANT_SHEET);
										}
							}
						/>
					);
				})}
			</RowList>
			{shown !== undefined && sheet.isOpen(GRANT_SHEET) ? (
				<SheetFrame title={nameOf(shown.session)} onClose={sheet.close}>
					<GrantEditor
						defaults={defaults}
						grant={shown}
						manage={manage}
						name={nameOf(shown.session)}
						wrote={wrote}
						onClose={sheet.close}
					/>
				</SheetFrame>
			) : null}
			{readOnly ? null : <AddGrant grants={grants} manage={manage} wrote={wrote} />}
		</>
	);
}

type GrantEditorProps = {
	readonly defaults: Defaults;
	readonly grant: Grant;
	readonly name: string;
	readonly manage: Manage;
	readonly wrote: (next: Overview) => void;
	readonly onClose: () => void;
};

function GrantEditor({ defaults, grant, name, manage, wrote, onClose }: GrantEditorProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const [asked, setAsked] = useState<Grant>();
	const [inheriting, setInheriting] = useState(false);
	const [forgetting, setForgetting] = useState(false);
	const inherited = useRef(false);
	const forgotten = useRef(false);
	const inheritedAccess: Access = { archive: defaults.archive ? "all" : "off", read: defaults.read };
	const change = (access: Access) => {
		const next = { ...grant, ...access };
		if (widens(grant, next)) return setAsked(next);
		void action.run(async (ctx) => wrote(await manage.grant(next, ctx)));
	};
	const askInherit = () => {
		if (action.pending) return;
		if (widens(grant, inheritedAccess)) return setInheriting(true);
		void action
			.run(async (ctx) => wrote(await manage.inherit({ session: grant.session }, ctx)))
			.then((result) => {
				if (result.kind === "done") onClose();
			});
	};
	return (
		<Stack align="stretch" gap="small">
			<RowNote>
				<span className={styles.sessionId}>{grant.session}</span>
			</RowNote>
			<RowList>
				<AccessRows access={grant} pending={action.pending} onChange={change} />
				<ActionRow
					Icon={UndoIcon}
					data={{ "data-chronicle-inherit": "" }}
					disabled={action.pending}
					label={t("inherit")}
					onChoose={askInherit}
				/>
				<ActionRow
					danger
					Icon={DeleteIcon}
					data={{ "data-chronicle-forget": "" }}
					disabled={action.pending}
					label={t("forget")}
					onChoose={() => setForgetting(true)}
				/>
			</RowList>
			<ErrorLine text={action.error} />
			{asked === undefined ? null : (
				<ConfirmAccess from={grant} manage={manage} name={name} next={asked} wrote={wrote} onClose={() => setAsked(undefined)} />
			)}
			{inheriting ? (
				<ConfirmSheet
					title={t("inheritTitle", name)}
					text={
						<>
							{addsHistory(grant, inheritedAccess) ? <span>{t("inheritArchive")} </span> : null}
							{addsRead(grant, inheritedAccess) ? <strong>{t("confirmRead")}</strong> : null}
						</>
					}
					act={t("inheritAct")}
					danger={addsRead(grant, inheritedAccess)}
					data={{ "data-chronicle-inherit-confirm": "" }}
					onConfirm={async (ctx) => {
						const next = await manage.inherit({ session: grant.session }, ctx);
						inherited.current = true;
						wrote(next);
					}}
					onClose={() => {
						setInheriting(false);
						if (inherited.current) onClose();
					}}
				/>
			) : null}
			{forgetting ? (
				<ConfirmSheet
					title={t("forgetTitle", name)}
					text={t("forgetText")}
					act={t("forgetAct")}
					data={{ "data-chronicle-forget-confirm": "" }}
					onConfirm={async (ctx) => {
						const next = await manage.forget({ session: grant.session }, ctx);
						forgotten.current = true;
						wrote(next);
					}}
					onClose={() => {
						setForgetting(false);
						if (forgotten.current) onClose();
					}}
				/>
			) : null}
		</Stack>
	);
}

type AddGrantProps = Omit<GrantsProps, "readOnly" | "defaults">;

function AddGrant({ grants, manage, wrote }: AddGrantProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const [input, setInput] = useState("");
	const [access, setAccess] = useState(NO_ACCESS);
	const [problem, setProblem] = useState<string>();
	const [asked, setAsked] = useState<Grant>();
	const [forgetting, setForgetting] = useState<string>();
	const session = sessionOf(input);
	const names = useTargetNames({ workspaces: session === undefined ? [] : [session as WorkspaceId] });
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	const describe = () => {
		if (session === undefined || names.loading) return t("sessionWhat");
		if (target === undefined) return t("sessionUnknown");
		return isWorkspace ? t("notSession") : t("sessionNamed", target.name || target.workspace);
	};
	const added = (next: Overview) => {
		wrote(next);
		setInput("");
		setAccess(NO_ACCESS);
	};
	const excluding = access.archive === "off" && !access.read;
	const save = () => {
		if (action.pending) return;
		if (session === undefined) return setProblem(t("invalid"));
		if (isWorkspace) return setProblem(t("notSession"));
		if (grants.some((grant) => grant.session === session)) return setProblem(t("listed"));
		setProblem(undefined);
		const next = { session, ...access };
		if (widens(NO_ACCESS, next)) return setAsked(next);
		void action.run(async (ctx) => added(await manage.grant(next, ctx)));
	};
	const askForget = () => {
		if (action.pending) return;
		if (session === undefined) return setProblem(t("invalid"));
		if (isWorkspace) return setProblem(t("notSession"));
		setProblem(undefined);
		setForgetting(session);
	};
	return (
		<>
			<RowHeading>{t("add")}</RowHeading>
			<RowNote>{t("addDefaultsNote")}</RowNote>
			<RowList>
				<InputRow
					data={{ "data-chronicle-session": "" }}
					label={t("session")}
					description={describe()}
					placeholder="UUID"
					value={input}
					onChange={(value) => {
						setInput(value);
						setProblem(undefined);
					}}
					onSubmit={save}
				/>
				<AccessRows access={access} pending={action.pending} onChange={setAccess} />
			</RowList>
			<ErrorLine text={problem ?? action.error} />
			<div className={styles.actions}>
				<Button
					data-chronicle-add-forget=""
					disabled={input.trim() === "" || action.pending}
					hierarchy="tertiary"
					semantic="negative"
					onClick={askForget}
				>
					{t("forgetAct")}
				</Button>
				<Button
					disabled={input.trim() === ""}
					data-chronicle-add-save=""
					hierarchy="secondary"
					pending={action.pending}
					onClick={save}
				>
					{t(excluding ? "exclude" : "save")}
				</Button>
			</div>
			{asked === undefined ? null : (
				<ConfirmAccess
					from={NO_ACCESS}
					manage={manage}
					name={target?.name || asked.session}
					next={asked}
					wrote={added}
					onClose={() => setAsked(undefined)}
				/>
			)}
			{forgetting === undefined ? null : (
				<ConfirmSheet
					title={t("forgetTitle", target?.name || forgetting)}
					text={t("forgetText")}
					act={t("forgetAct")}
					data={{ "data-chronicle-forget-confirm": "" }}
					onConfirm={async (ctx) => added(await manage.forget({ session: forgetting }, ctx))}
					onClose={() => setForgetting(undefined)}
				/>
			)}
		</>
	);
}

type AccessRowsProps = { readonly access: Access; readonly pending: boolean; readonly onChange: (next: Access) => void };

function AccessRows({ access: { archive, read }, pending, onChange }: AccessRowsProps) {
	const { t } = useMessages(words);
	return (
		<>
			<PickRow
				data={{ "data-chronicle-archive": archive }}
				label={t("archive")}
				description={t(MODE_NOTES[archive])}
				options={MODES.map((mode) => ({ value: mode, label: t(mode) }))}
				pending={pending}
				presentation="dropdown"
				value={archive}
				onPick={(next) => {
					if (next !== archive) onChange({ archive: next, read });
				}}
			/>
			<SwitchRow
				checked={read}
				data={{ "data-chronicle-read": "" }}
				disabled={pending}
				Icon={WarningIcon}
				label={t("read")}
				description={t("readWhat")}
				onChange={(next) => onChange({ archive, read: next })}
			/>
		</>
	);
}

type ConfirmAccessProps = {
	readonly from: Access;
	readonly next: Grant;
	readonly name: string;
	readonly manage: Manage;
	readonly wrote: (next: Overview) => void;
	readonly onClose: () => void;
};

/** 归档全部历史或开放检索前的确认，只说明本次扩大的权限。 */
function ConfirmAccess({ from, next, name, manage, wrote, onClose }: ConfirmAccessProps) {
	const { t } = useMessages(words);
	return (
		<ConfirmSheet
			title={t("confirmTitle", name)}
			text={
				<>
					{addsHistory(from, next) ? <span>{t("confirmAll")} </span> : null}
					{addsRead(from, next) ? <strong>{t("confirmRead")}</strong> : null}
				</>
			}
			act={t("confirm")}
			danger={addsRead(from, next)}
			data={{ "data-chronicle-access-confirm": "" }}
			onConfirm={async (ctx) => wrote(await manage.grant(next, ctx))}
			onClose={onClose}
		/>
	);
}

const addsHistory = (from: Access, next: Access) => next.archive === "all" && from.archive !== "all";
const addsRead = (from: Access, next: Access) => next.read && !from.read;
const widens = (from: Access, next: Access) => addsHistory(from, next) || addsRead(from, next);

const AROUND_SHEET = "around";

function Search({ query, device: ownDevice }: { readonly query: Query; readonly device: string }) {
	const { t } = useMessages(words);
	const action = useAction(query);
	const sheet = useSheet();
	const [text, setText] = useState("");
	const [device, setDevice] = useState("");
	const [results, setResults] = useState<readonly Message[]>();
	const [picked, setPicked] = useState<Message>();
	const nameOf = useSessionNames((results ?? []).map((message) => message.session));
	const search = async () => {
		const wanted = text.trim();
		if (wanted === "" || action.pending) return;
		const only = device.trim();
		const found = await action.run((ctx) =>
			query.search({ query: wanted, limit: RESULT_LIMIT, ...(only === "" ? {} : { device: only }) }, ctx),
		);
		if (found.kind === "done") setResults(found.value.messages);
	};
	return (
		<>
			<RowHeading>{t("search")}</RowHeading>
			<RowNote>{t("searchNote")}</RowNote>
			<RowList>
				<InputRow
					data={{ "data-chronicle-query": "" }}
					label={t("query")}
					description={t("queryHint")}
					value={text}
					onChange={(value) => setText(value.slice(0, QUERY_MAX))}
					onSubmit={() => void search()}
				/>
				<InputRow
					data={{ "data-chronicle-device": "" }}
					label={t("deviceFilter")}
					description={t("deviceFilterWhat")}
					placeholder={ownDevice}
					value={device}
					onChange={(value) => setDevice(value.slice(0, DEVICE_MAX))}
					onSubmit={() => void search()}
				/>
			</RowList>
			<Stack align="end">
				<Button disabled={text.trim() === ""} hierarchy="secondary" pending={action.pending} onClick={() => void search()}>
					{t("searchAct")}
				</Button>
			</Stack>
			<ErrorLine text={action.error} />
			{results?.length === 0 ? <RowNote>{t("noResults")}</RowNote> : null}
			{results === undefined || results.length === 0 ? null : (
				<ul className={styles.messages} data-chronicle-results="">
					{results.map((message) => (
						<MessageItem key={keyOf(message)} message={message} session={nameOf(message.session)}>
							<Button
								hierarchy="tertiary"
								onClick={() => {
									setPicked(message);
									sheet.open(AROUND_SHEET);
								}}
							>
								{t("around")}
							</Button>
						</MessageItem>
					))}
				</ul>
			)}
			{results?.length === RESULT_LIMIT ? <RowNote>{t("limited", RESULT_LIMIT)}</RowNote> : null}
			{picked !== undefined && sheet.isOpen(AROUND_SHEET) ? (
				<SheetFrame title={t("aroundTitle")} onClose={sheet.close}>
					<Around key={keyOf(picked)} message={picked} query={query} session={nameOf(picked.session)} />
				</SheetFrame>
			) : null}
		</>
	);
}

type AroundProps = { readonly message: Message; readonly query: Query; readonly session: string };

function Around({ message, query, session: name }: AroundProps) {
	const { t } = useMessages(words);
	const { overlap, error } = useAction(query);
	const [messages, setMessages] = useState<readonly Message[]>();
	const { device, session, conversation, entry } = message;
	useEffect(() => {
		let current = true;
		void overlap((ctx) => query.read({ device, session, conversation, entry, radius: AROUND_RADIUS }, ctx)).then((found) => {
			if (current && found.kind === "done") setMessages(found.value.messages);
		});
		return () => {
			current = false;
		};
	}, [overlap, query, device, session, conversation, entry]);
	if (error !== undefined) return <ErrorLine text={error} />;
	if (messages === undefined) return <RowNote>{t("loading")}</RowNote>;
	if (messages.length === 0) return <RowNote>{t("gone")}</RowNote>;
	return (
		<ul className={styles.messages} data-chronicle-around="">
			{messages.map((each) => (
				<MessageItem key={keyOf(each)} current={each.entry === entry} message={each} session={name} />
			))}
		</ul>
	);
}

type MessageItemProps = {
	readonly message: Message;
	readonly session: string;
	readonly current?: boolean;
	readonly children?: ReactNode;
};

/** 归档消息按纯文本显示，不解析 Markdown、链接或 HTML。 */
function MessageItem({ message, session, current = false, children }: MessageItemProps) {
	const { t } = useMessages(words);
	return (
		<li aria-current={current ? "true" : undefined} className={styles.message}>
			<p className={styles.source}>{t("source", t(message.role), message.at, message.device, session)}</p>
			<p className={styles.text} dir="auto">
				{message.text}
			</p>
			{children}
		</li>
	);
}

/** 按 ID 取会话名。其他设备的会话在本机没有名称，显示 ID 的开头。 */
function useSessionNames(sessions: readonly string[]): (session: string) => string {
	const { t } = useMessages(words);
	const names = useTargetNames({ workspaces: [...new Set(sessions)] as WorkspaceId[] });
	return (session) => names.workspaces.get(session as WorkspaceId)?.name || t("unnamed", session.slice(0, 8));
}

function keyOf({ device, session, conversation, entry }: Message): string {
	return JSON.stringify([device, session, conversation, entry]);
}
