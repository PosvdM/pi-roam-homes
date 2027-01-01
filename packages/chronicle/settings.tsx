import { type Context, formatNumber, formatTime, type Static, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ActionRow,
	CheckIcon,
	ChoiceRow,
	DeleteIcon,
	ErrorLine,
	HistoryIcon,
	InputRow,
	RefreshIcon,
	RowHeading,
	RowList,
	RowNote,
	SearchIcon,
	SwitchRow,
	type ThingSettingsProps,
	UndoIcon,
	useAction,
	useMessages,
	useTargetNames,
	ValueRow,
	VisibilityOffIcon,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import { Fold, InlineConfirm, SyncLine } from "../core/settings-ui.tsx";
import {
	type Archive,
	type Defaults,
	type DevicePresence,
	type Grant,
	type Overview,
	type Progress,
	RETENTION_DAYS,
	type Results,
	type RetentionSettings,
	type SessionLocation,
	type Transport,
} from "./contract.ts";
import { chronicle } from "./plugin.ts";
import styles from "./web.module.css";

const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** 设置界面的文案。命名空间与 contract.ts 的 messages 分开，避免重复注册。 */
export const words = chronicle.messages(
	{
		en: {
			ownerOnly: "Only the owner can manage the archive.",
			loading: "Loading…",
			cancel: "Cancel",
			saving: "Saving…",
			changed: "Settings changed elsewhere, so nothing was saved. Check the current settings and try again.",
			expired: "Settings have changed, so the confirmation was cancelled. Check the current settings.",
			refresh: "Refresh status",
			readFailed: "Couldn't read status",
			readAt: (at: number) => `as of ${formatTime(at, WHEN)}`,
			statusLabel: "Status",
			disabled: "Not set up",
			ready: "Ready",
			syncing: "Syncing",
			error: "Needs attention",
			homesOnline: "Homes online",
			homesUnknown: "Homes · Live status unknown",
			homesAttention: "Homes · Needs attention",
			homesDelayed: "Homes · Sync delayed",
			setup: "Follow configuration.md in the plugin folder to set up syncing, then restart Pi Roam.",
			transportLabel: "Sync mode",
			transportHomes: "Homes service",
			transportGithub: "GitHub (legacy)",
			transportFolder: "Local folder (legacy)",
			device: "This device",
			pending: "Waiting to sync",
			queue: "Offline queue",
			queueEmpty: "Empty",
			queuePendingNote: "Kept on this device; sent automatically once connected.",
			queueEmptyNote: "All changes from this device have been sent.",
			waiting: (count: number) => `${formatNumber(count)} waiting`,
			filtered: "Possible credentials skipped here",
			count: (count: number) => formatNumber(count),
			lastSync: "Last synced",
			never: "Never synced",
			at: (at: number) => formatTime(at, WHEN),
			syncedAt: (at: number) => `synced ${formatTime(at, WHEN)}`,
			syncedNow: "synced just now",
			syncedMinutes: (minutes: number) => `synced ${formatNumber(minutes)} min ago`,
			syncedHours: (hours: number) => `synced ${formatNumber(hours)} hr ago`,
			syncedDays: (days: number) => `synced ${formatNumber(days)} d ago`,
			joined: (first: string, second: string) => `${first} · ${second}`,
			sync: "Sync now",
			syncNote:
				"Syncing now clears existing refusal notices. It doesn't resubmit refused content; use “Retry unfinished” for that.",
			backupNote: "Backups run separately on the Homes host. Their status is not shown here.",
			devicesHeading: "Devices",
			devicesSummary: (online: number, total: number) => `${formatNumber(online)} of ${formatNumber(total)} devices online`,
			noDevices: "No device status yet.",
			selfTag: "This device",
			online: "Online",
			offline: "Offline",
			unknown: "Unknown",
			lastSeenAt: (at: number) => `Last seen: ${formatTime(at, WHEN)}`,
			neverSeen: "No record yet",
			foldSearch: "Search the archive",
			foldSessions: "Session access and exclusions",
			foldSync: "Sync and devices",
			foldAdvanced: "Advanced settings",
			sessionsCount: (count: number) => `${formatNumber(count)} with own settings`,
			accessSummary: (archive: boolean, read: boolean) =>
				`Automatic archiving: ${archive ? "on" : "off"} · Main agent search: ${read ? "on" : "off"}`,
			enable: "Enable Chronicle",
			enableTitle: "Enable Chronicle on this device?",
			enableAct: "Enable",
			enableFirst: "Exclude sensitive sessions first",
			enableArchive:
				"Automatically archives existing conversations on this device and keeps archiving new messages. Archiving history doesn't prompt any model.",
			enableRead:
				"Main agents can search the synced archives of all devices. Results are sent to the model the current session uses.",
			scope:
				"Applies only to private main sessions on this device, including new ones. Sessions that are shared, have active invites, are archived, or are permanently excluded are left out. Individual session settings take priority.",
			enableLater: "You can turn either one off later in Advanced settings.",
			storedHomes:
				"Content is stored as readable plaintext on this device and the Homes service, and in backups if they are set up. Filters can miss sensitive content. Existing copies and Git history cannot be erased.",
			storedLegacy:
				"Content is encrypted and synced to the configured repository or folder; any device with the recovery key can read it. Filters can miss sensitive content. Existing copies and Git history cannot be erased.",
			globalArchive: "Archive automatically",
			globalArchiveWhat: "Archives existing history and new messages.",
			globalRead: "Let main agents search",
			globalReadWhat: "Searches the archives of all devices.",
			globalArchiveTitle: "Turn on automatic archiving?",
			globalReadTitle: "Let main agents search?",
			turnOn: "Turn on",
			scanHeading: "History",
			progress: "Scan progress (sessions)",
			progressRunning: "Scanning…",
			progressFailedValue: (failed: number) => `${formatNumber(failed)} failed`,
			progressPair: (done: number, total: number) => `${formatNumber(done)} / ${formatNumber(total)}`,
			progressRunningNote: "Archiving history or retrying unfinished submissions.",
			progressRunningFailed: (failed: number) => `Scanning sessions; ${formatNumber(failed)} failed so far.`,
			progressFailedNote: (failed: number) =>
				failed === 1
					? "1 session unfinished (including refused submissions)."
					: `${formatNumber(failed)} sessions unfinished (including refused submissions).`,
			progressUnfinishedNote: "Some sessions are unfinished (including refused submissions).",
			progressDoneNote: "Scan finished. See “Sync and devices” for what is still waiting to upload.",
			retryScan: "Retry unfinished",
			rescan: "Rescan",
			grantsNote: "Sessions not listed are not archived and cannot search.",
			grantsDefaultsNote: "Sessions not listed follow Advanced settings.",
			noGrants: "No sessions have their own settings.",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
			excluded: "Excluded",
			readOn: "Can search",
			readOff: "Cannot search",
			archive: "Archiving",
			off: "Paused",
			new: "New messages",
			all: "All history",
			offWhat: "Archives nothing more. What is already archived stays.",
			newWhat: "Archives messages from the moment access is given, without session titles.",
			allWhat: "Archives the session's existing history and new messages.",
			read: "Search the whole archive",
			readWhat: "Lets this session's main agent search the archives of all devices.",
			inherit: "Follow Advanced settings",
			inheritTitle: (name: string) => `Let “${name}” follow Advanced settings?`,
			inheritAct: "Follow",
			add: "Add a session",
			addNote: "Excluding stops archiving and search. Content already archived stays.",
			customize: "Give access instead",
			session: "Session ID",
			sessionWhat: "A session UUID, or a link containing /w/…/UUID",
			sessionNamed: (name: string) => `Session: ${name}`,
			sessionArchived: "This session is on this Pi and archived.",
			sessionUnknown: "This session was not found on this Pi. Check the ID.",
			sessionUnverified: "Can't verify whether this session is on this Pi right now.",
			save: "Give access",
			exclude: "Exclude session",
			invalid: "Enter a session UUID or a session link.",
			notSession: "This link is to a workspace. Open the session and copy its link.",
			listed: "This session is already listed. Change it in the list above.",
			confirmTitle: (name: string) => `Change access for “${name}”?`,
			confirmNew: "New messages in this session will be archived.",
			confirmAll: "This session's existing history and new messages will be archived.",
			confirmRead:
				"This session's main agent will be able to search every archived message of all sessions and devices. What it finds is sent to the model it uses. Allow this only for a session you trust.",
			confirm: "Allow",
			forgetHeading: "Permanent exclusion",
			forgetNote:
				"Applies to the session entered above. Only sessions verified to be on this Pi, including those archived in Pi, can be excluded permanently.",
			forgetElsewhere:
				"The original session isn't on this Pi. To delete an existing archive, open it in Chronicle on the device it came from.",
			forgetOther: "This ID belongs to a workspace, not a session, so it can't be excluded permanently.",
			forgetUnverified:
				"Can't verify whether this session is on this Pi right now, so it can't be excluded permanently. Try again later. If a backup is being restored, wait until it finishes.",
			locate: "Check again",
			forgetSource: (device: string, session: string) => `Source: this device (${device}) · Session ${session}`,
			forget: "Never archive this session",
			forgetTitle: (name: string) => `Never archive “${name}”?`,
			forgetText:
				"This cannot be undone. This device permanently stops archiving the session, removes its messages from the search index, and tells synced devices to clear them. The original session in Pi is not deleted. Existing copies and Git history cannot be erased.",
			forgetAct: "Never archive",
			forgotten: "The session is permanently excluded.",
			retentionHeading: "Permanent archiving",
			retentionDays: "Days without new messages",
			retentionValue: (days: number) => `${formatNumber(days)} ${days === 1 ? "day" : "days"}`,
			retentionWhat: (days: number) =>
				`Currently ${formatNumber(days)}. Sessions Chronicle records from this device become permanent after this many days without new messages, and then stay even if the original is deleted. Sessions archived in Pi don't become permanent automatically; you can keep them from the reading page.`,
			retentionSave: "Save days",
			retentionInvalid: (min: number, max: number) => `Enter a whole number from ${formatNumber(min)} to ${formatNumber(max)}.`,
			retentionTitle: (days: number) => `Shorten the wait to ${formatNumber(days)} ${days === 1 ? "day" : "days"}?`,
			retentionSoon:
				"Sessions from this device that have already been idle that long may become permanent right away. Increasing the days later won't undo that.",
			retentionBackup:
				"Archived content may be written to GitHub as readable text if backups are set up. Git history cannot be erased.",
			retentionAct: "Shorten",
			searchNote: "Finds messages containing every word. Your searches are not sent to any agent.",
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
			aroundHide: "Hide surrounding messages",
			aroundTitle: "Surrounding messages",
			match: "Match",
			gone: "This message is no longer in the index.",
		},
		"zh-Hans": {
			ownerOnly: "仅 owner 可以管理档案。",
			loading: "正在读取…",
			cancel: "取消",
			saving: "正在保存…",
			changed: "设置已在别处更改，本次未保存。请核对当前设置后重试。",
			expired: "设置已改变，原确认已取消。请核对当前设置。",
			refresh: "刷新状态",
			readFailed: "状态读取失败",
			readAt: (at: number) => `以下为 ${formatTime(at, WHEN)} 的状态`,
			statusLabel: "状态",
			disabled: "未初始化",
			ready: "就绪",
			syncing: "正在同步",
			error: "出现问题",
			homesOnline: "Homes 在线",
			homesUnknown: "Homes · 在线状态未知",
			homesAttention: "Homes · 需要处理",
			homesDelayed: "Homes · 同步延迟",
			setup: "请按插件目录中的 configuration.md 完成初始化，然后重启 Pi Roam。",
			transportLabel: "同步方式",
			transportHomes: "Homes 服务",
			transportGithub: "GitHub（旧模式）",
			transportFolder: "本地目录（旧模式）",
			device: "本机设备",
			pending: "待同步",
			queue: "离线队列",
			queueEmpty: "已清空",
			queuePendingNote: "暂存在本机，连接后自动发送。",
			queueEmptyNote: "本机改动已全部发出。",
			waiting: (count: number) => `${formatNumber(count)} 条待上传`,
			filtered: "跳过疑似含凭据的消息（本机）",
			count: (count: number) => formatNumber(count),
			lastSync: "上次同步",
			never: "从未同步",
			at: (at: number) => formatTime(at, WHEN),
			syncedAt: (at: number) => `${formatTime(at, WHEN)} 同步`,
			syncedNow: "刚刚同步",
			syncedMinutes: (minutes: number) => `${formatNumber(minutes)} 分钟前同步`,
			syncedHours: (hours: number) => `${formatNumber(hours)} 小时前同步`,
			syncedDays: (days: number) => `${formatNumber(days)} 天前同步`,
			joined: (first: string, second: string) => `${first} · ${second}`,
			sync: "立即同步",
			syncNote: "立即同步会清除已有的拒收提示，不会重新提交被拒的内容。如需重新提交，请用“重试未完成会话”。",
			backupNote: "备份在 Homes 主机上单独运行，此处不显示备份状态。",
			devicesHeading: "设备状态",
			devicesSummary: (online: number, total: number) => `共 ${formatNumber(total)} 台设备，${formatNumber(online)} 台在线`,
			noDevices: "暂未获取到设备状态。",
			selfTag: "本机",
			online: "在线",
			offline: "离线",
			unknown: "未知",
			lastSeenAt: (at: number) => `最近在线：${formatTime(at, WHEN)}`,
			neverSeen: "暂无在线记录",
			foldSearch: "搜索档案",
			foldSessions: "会话授权与排除",
			foldSync: "同步与设备",
			foldAdvanced: "高级设置",
			sessionsCount: (count: number) => `${formatNumber(count)} 个单独设置`,
			accessSummary: (archive: boolean, read: boolean) => `自动归档：${archive ? "开" : "关"} · 主代理检索：${read ? "开" : "关"}`,
			enable: "启用编年史",
			enableTitle: "在本机启用编年史？",
			enableAct: "启用",
			enableFirst: "先排除敏感会话",
			enableArchive: "自动补录本机已有对话，持续收录新消息。补录不会向模型提问。",
			enableRead: "主代理可以检索各设备已同步的档案。检索结果会发送给当前会话使用的模型。",
			scope: "仅适用于本机私人主会话，包括新会话。共享、有有效邀请、已归档或永久禁录的会话除外。单独设置优先。",
			enableLater: "启用后可在“高级设置”中分别关闭。",
			storedHomes:
				"内容以可读明文保存在本机和 Homes 服务，配置了备份时也会写入备份。过滤可能遗漏敏感信息，已有副本和 Git 历史无法抹除。",
			storedLegacy:
				"内容加密后同步到已配置的仓库或目录，持有恢复密钥的设备都能读取。过滤可能遗漏敏感信息，已有副本和 Git 历史无法抹除。",
			globalArchive: "自动归档",
			globalArchiveWhat: "收录已有历史和新消息。",
			globalRead: "允许主代理检索",
			globalReadWhat: "可检索所有设备的档案。",
			globalArchiveTitle: "开启自动归档？",
			globalReadTitle: "允许主代理检索？",
			turnOn: "开启",
			scanHeading: "历史补录",
			progress: "扫描进度（会话）",
			progressRunning: "正在扫描…",
			progressFailedValue: (failed: number) => `${formatNumber(failed)} 个失败`,
			progressPair: (done: number, total: number) => `${formatNumber(done)} / ${formatNumber(total)}`,
			progressRunningNote: "正在补录历史或重试未完成的提交。",
			progressRunningFailed: (failed: number) => `正在扫描会话，已有 ${formatNumber(failed)} 个失败。`,
			progressFailedNote: (failed: number) => `有 ${formatNumber(failed)} 个会话未完成（含提交被拒的会话）。`,
			progressUnfinishedNote: "仍有未完成的会话（含提交被拒的会话）。",
			progressDoneNote: "本轮扫描已完成。待上传的数量见“同步与设备”。",
			retryScan: "重试未完成会话",
			rescan: "重新扫描",
			grantsNote: "未列出的会话不归档，也不能检索。",
			grantsDefaultsNote: "未列出的会话按“高级设置”处理。",
			noGrants: "没有单独设置的会话。",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
			excluded: "已排除",
			readOn: "可检索",
			readOff: "不可检索",
			archive: "归档",
			off: "暂停",
			new: "仅新消息",
			all: "全部历史",
			offWhat: "停止归档，已归档的内容保留。",
			newWhat: "归档授权之后的消息，不附带会话标题。",
			allWhat: "归档该会话已有的历史和之后的消息。",
			read: "检索全部档案",
			readWhat: "允许该会话的主代理检索所有设备的档案。",
			inherit: "恢复按高级设置处理",
			inheritTitle: (name: string) => `让“${name}”按高级设置处理？`,
			inheritAct: "恢复",
			add: "添加会话",
			addNote: "排除后停止归档和检索，已归档的内容保留。",
			customize: "改为单独授权",
			session: "会话 ID",
			sessionWhat: "会话 UUID，或包含 /w/…/UUID 的链接",
			sessionNamed: (name: string) => `会话：${name}`,
			sessionArchived: "此会话在本机，已在 Pi 中归档。",
			sessionUnknown: "在本机找不到此会话，请核对 ID。",
			sessionUnverified: "暂时无法核实此会话是否在本机。",
			save: "授权",
			exclude: "排除此会话",
			invalid: "请输入会话 UUID 或会话链接。",
			notSession: "此链接指向工作区。请打开会话后复制链接。",
			listed: "此会话已在列表中，请在上方列表修改。",
			confirmTitle: (name: string) => `更改“${name}”的授权？`,
			confirmNew: "将归档该会话之后的新消息。",
			confirmAll: "将归档该会话的全部历史和之后的消息。",
			confirmRead: "该会话的主代理将可以检索所有设备、所有会话的归档消息，查到的内容会发送给它使用的模型。请仅授权给信任的会话。",
			confirm: "允许",
			forgetHeading: "永久禁录",
			forgetNote: "对上方填写的会话生效。只能禁录经核实在本机的会话，包括已在 Pi 中归档的会话。",
			forgetElsewhere: "本机没有此会话的原会话。如需删除已有档案，请在来源设备的“编年史”中打开后删除。",
			forgetOther: "此 ID 属于工作区，不是会话，不能永久禁录。",
			forgetUnverified: "暂时无法核实此会话是否在本机，不能永久禁录。请稍后重新核对，如正在还原备份，请等还原结束。",
			locate: "重新核对",
			forgetSource: (device: string, session: string) => `来源：本机（${device}） · 会话 ${session}`,
			forget: "永久禁录此会话",
			forgetTitle: (name: string) => `永久禁录“${name}”？`,
			forgetText:
				"此操作无法撤销。本机将永久停止归档此会话，从检索中移除它的消息，并通知其他设备清除。不删除 Pi 中的原会话。已有副本和 Git 历史无法抹除。",
			forgetAct: "永久禁录",
			forgotten: "已永久禁录该会话。",
			retentionHeading: "永久收录",
			retentionDays: "无新消息天数",
			retentionValue: (days: number) => `${formatNumber(days)} 天`,
			retentionWhat: (days: number) =>
				`当前为 ${formatNumber(days)} 天。编年史收录的本机会话连续这些天没有新消息后永久收录，此后删除原会话仍保留档案。在 Pi 中归档的会话不会自动永久收录，可在阅读页手动收录。`,
			retentionSave: "保存天数",
			retentionInvalid: (min: number, max: number) => `请输入 ${formatNumber(min)} 至 ${formatNumber(max)} 的整数。`,
			retentionTitle: (days: number) => `缩短为 ${formatNumber(days)} 天？`,
			retentionSoon: "本机来源的会话如已达到这个天数没有新消息，可能立即永久收录。之后调长天数不会撤销。",
			retentionBackup: "如已配置备份，档案内容可能以可读文字写入 GitHub，Git 历史无法抹除。",
			retentionAct: "缩短",
			searchNote: "查找包含全部关键词的消息。你的搜索不会发送给任何代理。",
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
			aroundHide: "收起前后消息",
			aroundTitle: "前后消息",
			match: "命中",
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
type Tone = "good" | "busy" | "muted" | "warning" | "error";
type FoldId = "search" | "sessions" | "sync" | "advanced";
/** 发起操作的位置，用于决定结果显示在哪里。除列出的名称外，均为已列出会话的 ID。 */
const PLACES = ["enable", "scan", "sync", "advanced", "retention", "rescan", "add"] as const;
type Place = (typeof PLACES)[number] | (string & {});
const isSession = (at: Place) => !PLACES.some((place) => place === at);
/** 所在的折叠区。首屏上的操作没有折叠区。 */
const foldOf = (at: Place): FoldId | undefined => {
	if (at === "enable" || at === "scan") return undefined;
	if (at === "sync") return "sync";
	return at === "advanced" || at === "retention" || at === "rescan" ? "advanced" : "sessions";
};
/**
 * 一次操作的结果，同一时间只显示一条。`changed` 为写入前发现设置已改变，`expired` 为等待确认时发现，
 * `forgotten` 为未列出的会话已禁录。
 */
type Notice = { readonly at: Place } & (
	| { readonly kind: "changed" | "expired" | "forgotten" }
	| { readonly kind: "failed"; readonly error: string }
);
/** 提示确认已失效。不传 `kind` 时清除提示。 */
type Notify = (at: Place, kind: "expired" | undefined) => void;
type Edit = {
	readonly at: Place;
	/** 最新设置是否仍与用户看到的一致。省略时不核对，用于不改动授权的操作。 */
	readonly still?: (latest: Overview) => boolean;
	readonly act: (ctx: Context, latest: Overview | undefined) => Promise<Overview>;
	/** 关闭确认。写入成功或设置已改变时调用，失败时保留确认以便重试。 */
	readonly close?: () => void;
	/** 写入成功后与新状态同时生效。发起操作的组件此时可能已收起。 */
	readonly done?: () => void;
	readonly told?: "forgotten";
	/** 操作没有完成时调用，包括写入前读取状态失败。 */
	readonly failed?: () => void;
};
/** 唯一的写入途径。同一时间只进行一次写入，结果由设置页保存，不随发起操作的组件消失。 */
type Write = (edit: Edit) => void;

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
/** 核实会话的最长等待时间，长于服务端的时限。 */
const LOCATE_MS = 8000;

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

/** 两项都关闭，也没有会话获得授权。只排除过会话时仍算尚未启用。 */
const isUnused = ({ defaults, grants }: Overview) =>
	!defaults.archive && !defaults.read && grants.every(({ archive, read }) => archive === "off" && !read);
const isUnfinished = ({ total, done, failed }: Progress) => failed > 0 || (total > 0 && done < total);
/**
 * 设备名单是否可以当作实时状态。名单取自最近一次与服务端的通信，出错或延迟后可能已过时。
 * 本机未显示在线时也无法判断，因为实时连接在首次同步完成后才建立。
 */
const isLive = ({ devices, device, lastSync, status }: Overview, now: number) =>
	status !== "error" && lagOf(lastSync, now).kind === "fresh" && devices?.find((item) => item.device === device)?.online === true;
const grantOf = ({ grants }: Overview, session: string) => grants.find((grant) => grant.session === session);
const sameAccess = (one: Access | undefined, other: Access | undefined) =>
	one?.archive === other?.archive && one?.read === other?.read;

/**
 * 全局权限适用于没有单独设置的会话，单独设置被移除会扩大适用范围。
 * 只有原有设置都没有变化、新增的都是排除时，原确认才仍然有效。
 */
const keepsLimits = (before: readonly Grant[], after: readonly Grant[]) => {
	const known = new Map(before.map((grant) => [grant.session, grant]));
	const kept = after.filter((grant) => known.has(grant.session));
	return (
		kept.length === known.size &&
		after.every((grant) => sameAccess(grant, known.get(grant.session) ?? { archive: "off", read: false }))
	);
};

/**
 * 等待确认的操作。`scope` 改变说明确认内容已过时，撤销后在 `at` 提示。确认全局权限时还须传入 `grants`，
 * 并逐次与上一次显示的设置比较，确认期间新增的排除被移除时也会失效。
 * `valid` 返回 false 时同样失效，之后恢复有效也须重新确认。
 * 须放在设置改变后仍保留的组件中，否则提示会随组件消失。
 */
function useAsk<T>(at: Place, scope: string, notify: Notify, grants?: readonly Grant[], valid: (value: T) => boolean = () => true) {
	const [asked, setAsked] = useState<{ readonly scope: string; readonly value: T; readonly grants: typeof grants }>();
	const expired =
		asked !== undefined && (asked.scope !== scope || !valid(asked.value) || !keepsLimits(asked.grants ?? [], grants ?? []));
	if (asked !== undefined && !expired && asked.grants !== grants) setAsked({ ...asked, grants });
	useEffect(() => {
		if (!expired) return;
		setAsked(undefined);
		notify(at, "expired");
	}, [expired, at, notify]);
	return {
		value: expired ? undefined : asked?.value,
		open: (value: T) => {
			notify(at, undefined);
			setAsked({ scope, value, grants });
		},
		close: () => setAsked(undefined),
	};
}
type Ask<T> = ReturnType<typeof useAsk<T>>;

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
	const [failure, setFailure] = useState<string>();
	const [manualPending, setManualPending] = useState(false);
	const [open, setOpen] = useState<Partial<Record<FoldId, boolean>>>({});
	const [addFocus, setAddFocus] = useState(0);
	const [purges, setPurges] = useState(0);
	const [notice, setNotice] = useState<Notice>();
	const [saving, setSaving] = useState<Place>();
	const reading = useAction(manage);
	const writing = useAction(manage);
	const busy = useRef(false);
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
	const locked = useRef(readOnly);
	useEffect(() => {
		locked.current = readOnly;
		if (readOnly) setNotice(undefined);
	}, [readOnly]);
	const notify = useCallback<Notify>((at, kind) => {
		if (kind === undefined) return setNotice(undefined);
		// 写入的结果比确认失效更重要，已有时保留。
		if (!locked.current) setNotice((before) => (before !== undefined && before.kind !== "forgotten" ? before : { at, kind }));
	}, []);
	const wrote = useCallback((next: Overview) => {
		version.current += 1;
		setOverview(next);
		setNow(Date.now());
		setFailure(undefined);
		setNotice(undefined);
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
				setNotice(undefined);
			}
			try {
				const read = await overlap((ctx) => manage.status({}, ctx));
				if (!alive.current || version.current !== token) return;
				if (read.kind === "failed") return setFailure(read.error);
				setOverview(read.value);
				setNow(Date.now());
				setFailure(undefined);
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
	const write: Write = async ({ at, still, act, close, done, told, failed }) => {
		if (busy.current) return;
		busy.current = true;
		// 计入进行中的读取，写入期间不发起定期刷新。推进序号，丢弃写入前发出的读取。
		inFlight.current += 1;
		version.current += 1;
		const token = version.current;
		setSaving(at);
		setNotice(undefined);
		// 添加会话的输入框在写入后重新出现，不再自动获得焦点。
		if (at === "add") setAddFocus(0);
		let sent = false;
		const result = await writing.run(async (ctx) => {
			const latest = still && (await manage.status({}, ctx));
			// 读取期间页面已关闭或变为只读，不再写入。
			if (!alive.current || locked.current) return;
			if (latest === undefined || still?.(latest)) {
				sent = true;
				const next = await act(ctx, latest);
				close?.();
				done?.();
				wrote(next);
				if (told !== undefined) setNotice({ at, kind: told });
				return;
			}
			close?.();
			// 读取期间另有更新的读取时，这份状态可能更旧，改为重新读取。
			if (version.current === token) wrote(latest);
			else void refresh();
			setNotice({ at, kind: "changed" });
		});
		busy.current = false;
		inFlight.current -= 1;
		if (!alive.current) return;
		setSaving(undefined);
		if (result.kind !== "failed") return;
		failed?.();
		if (!locked.current) setNotice({ at, kind: "failed", error: result.error });
		// 请求可能已经生效但没有收到回应，重新读取实际设置。
		if (sent) void refresh();
	};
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
	const live = overview !== undefined && failure === undefined && isLive(overview, now);
	const syncSummary = ({ pending, devices = [] }: Overview) => {
		if (pending > 0) return t("waiting", pending);
		return live ? t("devicesSummary", devices.filter((item) => item.online).length, devices.length) : undefined;
	};
	const unused = enabled && !readOnly && isUnused(overview);
	// 放在入口之外：启用入口在别处获得授权后消失，提示仍须显示。
	const enabling = useAsk<true>(
		"enable",
		JSON.stringify([unused, overview?.device, overview?.transport]),
		notify,
		overview?.grants,
	);
	// 所在区域已展开时在原处提示，否则显示在该区域的标题行下方。
	const noticeBelow = (id: FoldId) =>
		notice !== undefined && foldOf(notice.at) === id && open[id] !== true ? <NoticeLine notice={notice} /> : null;
	const toggle = (id: FoldId) => (next: boolean) => {
		if (id === "sessions") setAddFocus(0);
		if (!next && notice !== undefined && foldOf(notice.at) === id) setNotice(undefined);
		setOpen((before) => ({ ...before, [id]: next }));
	};
	const shared = { manage, readOnly, write, saving, notice, notify };
	return (
		<div className={styles.groups}>
			<div data-chronicle-status={overview?.status}>
				<StatusLine
					disabled={manualPending || saving !== undefined}
					failed={failure !== undefined}
					now={now}
					overview={overview}
					onRefresh={() => void refresh(true)}
				/>
			</div>
			<ErrorLine text={failure} />
			<ErrorLine text={overview?.problem || undefined} />
			{overview?.status === "disabled" ? <RowNote>{t("setup")}</RowNote> : null}
			{enabled ? (
				<>
					<Attention {...shared} progress={overview.progress} />
					{unused ? (
						<Enable
							{...shared}
							ask={enabling}
							overview={overview}
							onExclude={() => {
								setAddFocus((count) => count + 1);
								setOpen((before) => ({ ...before, sessions: true }));
							}}
						/>
					) : null}
					{notice?.at === "enable" ? <NoticeLine notice={notice} /> : null}
					{query === undefined ? null : (
						<SearchFold
							ownDevice={overview.device}
							query={query}
							stale={JSON.stringify([purges, overview.grants.map((grant) => grant.session)])}
							open={open.search === true}
							onChange={toggle("search")}
						/>
					)}
					<SessionsFold
						{...shared}
						addFocus={addFocus}
						overview={overview}
						open={open.sessions === true}
						onChange={toggle("sessions")}
						onForgot={() => setPurges((count) => count + 1)}
					/>
					{noticeBelow("sessions")}
					<Fold id="sync" title={t("foldSync")} summary={syncSummary(overview)} open={open.sync === true} onChange={toggle("sync")}>
						{open.sync ? <SyncDetails {...shared} live={live} now={now} overview={overview} /> : null}
					</Fold>
					{noticeBelow("sync")}
					<Fold
						id="advanced"
						title={t("foldAdvanced")}
						summary={t("accessSummary", overview.defaults.archive, overview.defaults.read)}
						open={open.advanced === true}
						onChange={toggle("advanced")}
					>
						{open.advanced ? <Advanced {...shared} overview={overview} /> : null}
					</Fold>
					{noticeBelow("advanced")}
				</>
			) : null}
		</div>
	);
}

type SharedProps = {
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly write: Write;
	/** 正在写入的位置。写入期间所有写操作均不可用。 */
	readonly saving: Place | undefined;
	readonly notice: Notice | undefined;
	readonly notify: Notify;
};

function NoticeLine({ notice }: { readonly notice: Notice }) {
	const { t } = useMessages(words);
	if (notice.kind === "forgotten")
		return (
			<output className={styles.line}>
				<RowNote>{t("forgotten")}</RowNote>
			</output>
		);
	return <ErrorLine text={notice.kind === "failed" ? notice.error : t(notice.kind)} />;
}

/** 行内确认。`data` 标明确认的是哪项操作。手机上可能出现在可见区域之外，因此出现时滚动到可见处，不移动焦点。 */
function Ask({
	data,
	...props
}: ComponentProps<typeof InlineConfirm> & { readonly data?: Readonly<Record<`data-${string}`, string>> }) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		// 内容高于可见区域时，`nearest` 对齐顶部，从说明的开头显示。
		box.current?.scrollIntoView({ block: "nearest" });
	}, []);
	return (
		<div ref={box} {...data}>
			<InlineConfirm {...props} />
		</div>
	);
}

/** 各段说明各占一行，用于确认内容。 */
function Lines({ texts }: { readonly texts: readonly (string | false)[] }) {
	return texts
		.filter((text) => text !== false)
		.map((text) => (
			<span className={styles.line} key={text}>
				{text}
			</span>
		));
}

function useLagText(): (overview: Overview, now: number) => string {
	const { t } = useMessages(words);
	return ({ lastSync, transport }, now) => {
		const lag = lagOf(lastSync, now);
		if (lag.kind === "none") return t("never");
		// 旧模式的页面不定期刷新，显示相对时间会逐渐失准。
		if (transport !== "homes") return t("syncedAt", lastSync);
		if (lag.unit === "underMinute") return t("syncedNow");
		if (lag.unit === "minute") return t("syncedMinutes", lag.value);
		return lag.unit === "hour" ? t("syncedHours", lag.value) : t("syncedDays", lag.value);
	};
}

type StatusLineProps = {
	readonly overview: Overview | undefined;
	readonly now: number;
	readonly failed: boolean;
	readonly disabled: boolean;
	readonly onRefresh: () => void;
};

function StatusLine({ overview, now, failed, disabled, onRefresh }: StatusLineProps) {
	const { t } = useMessages(words);
	const lagText = useLagText();
	const stateOf = (): { readonly status: string; readonly tone: Tone; readonly when?: string } => {
		if (overview === undefined)
			return failed ? { status: t("readFailed"), tone: "error" } : { status: t("loading"), tone: "muted" };
		if (failed) return { status: t("readFailed"), tone: "error", when: t("readAt", now) };
		if (overview.status === "disabled") return { status: t("disabled"), tone: "muted" };
		if (overview.device === "") return { status: t("error"), tone: "error" };
		const synced = lagText(overview, now);
		const when = overview.pending > 0 ? t("joined", synced, t("waiting", overview.pending)) : synced;
		if (overview.status === "syncing") return { status: t("syncing"), tone: "busy", when };
		const failing = overview.status === "error";
		if (overview.transport !== "homes") return { status: t(overview.status), tone: failing ? "error" : "good", when };
		if (failing) return { status: t("homesAttention"), tone: "warning", when };
		if (lagOf(overview.lastSync, now).kind === "delayed") return { status: t("homesDelayed"), tone: "warning", when };
		if (isLive(overview, now)) return { status: t("homesOnline"), tone: "good", when };
		return { status: t("homesUnknown"), tone: "muted", when };
	};
	const { status, tone, when = "" } = stateOf();
	return (
		<SyncLine
			device={overview?.device || t("selfTag")}
			status={status}
			when={when}
			tone={tone}
			refreshLabel={t("refresh")}
			onRefresh={onRefresh}
			disabled={disabled}
		/>
	);
}

function ProgressRow({ progress }: { readonly progress: Progress }) {
	const { t } = useMessages(words);
	const { running, total, done, failed } = progress;
	const value =
		running && total === 0 ? t("progressRunning") : total > 0 ? t("progressPair", done, total) : t("progressFailedValue", failed);
	const description = running
		? failed > 0
			? t("progressRunningFailed", failed)
			: t("progressRunningNote")
		: failed > 0
			? t("progressFailedNote", failed)
			: t(isUnfinished(progress) ? "progressUnfinishedNote" : "progressDoneNote");
	return (
		<ValueRow
			data={{ "data-chronicle-progress": running ? "running" : failed > 0 ? "failed" : "idle" }}
			Icon={failed > 0 ? WarningIcon : undefined}
			label={t("progress")}
			description={description}
			value={value}
		/>
	);
}

/** 补录进行中或未完成时显示在首屏，完成后移到高级设置。 */
function Attention({ manage, readOnly, write, saving, notice, progress }: SharedProps & { readonly progress: Progress }) {
	const { t } = useMessages(words);
	const unfinished = !progress.running && isUnfinished(progress);
	return (
		<>
			{progress.running || unfinished ? (
				<RowList>
					<ProgressRow progress={progress} />
					{unfinished && !readOnly ? (
						<ActionRow
							Icon={RefreshIcon}
							data={{ "data-chronicle-rescan": "" }}
							disabled={saving !== undefined}
							label={t("retryScan")}
							onChoose={() => write({ at: "scan", act: (ctx) => manage.rescan({}, ctx) })}
						/>
					) : null}
				</RowList>
			) : null}
			{notice?.at === "scan" ? <NoticeLine notice={notice} /> : null}
		</>
	);
}

type EnableProps = SharedProps & { readonly ask: Ask<true>; readonly overview: Overview; readonly onExclude: () => void };

/** 尚未启用时的入口。确认后同时开启自动归档和检索，不改动已排除的会话。 */
function Enable({ manage, write, saving, ask, overview, onExclude }: EnableProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { device, transport, grants } = overview;
	const confirm = () =>
		write({
			at: "enable",
			still: (latest) =>
				isUnused(latest) && latest.device === device && latest.transport === transport && keepsLimits(grants, latest.grants),
			act: (ctx) => manage.defaults({ archive: true, read: true }, ctx),
			close: ask.close,
		});
	return (
		<>
			<RowList>
				<ActionRow
					Icon={HistoryIcon}
					data={{ "data-homes-enable": "" }}
					disabled={pending}
					label={t("enable")}
					onChoose={() => (ask.value ? ask.close() : ask.open(true))}
				/>
				{ask.value ? (
					<ActionRow
						Icon={VisibilityOffIcon}
						data={{ "data-chronicle-exclude-first": "" }}
						disabled={pending}
						label={t("enableFirst")}
						onChoose={onExclude}
					/>
				) : null}
			</RowList>
			{ask.value ? (
				<Ask
					title={t("enableTitle")}
					text={
						<Lines
							texts={[
								t("enableArchive"),
								t(transport === "homes" ? "storedHomes" : "storedLegacy"),
								t("enableRead"),
								t("scope"),
								t("enableLater"),
							]}
						/>
					}
					confirmFirst
					confirmLabel={t("enableAct")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={confirm}
					onCancel={ask.close}
				/>
			) : null}
		</>
	);
}

type DetailsProps = SharedProps & { readonly overview: Overview };

type SyncDetailsProps = DetailsProps & { readonly now: number; readonly live: boolean };

function SyncDetails({ manage, readOnly, write, saving, notice, overview, now, live }: SyncDetailsProps) {
	const { t } = useMessages(words);
	const lagText = useLagText();
	const isHomes = overview.transport === "homes";
	const lag = lagOf(overview.lastSync, now);
	const late = isHomes && (lag.kind === "delayed" || (lag.kind === "none" && overview.status === "error"));
	return (
		<>
			<RowList>
				<ValueRow label={t("statusLabel")} value={t(overview.status)} />
				{overview.transport === undefined ? null : (
					<ValueRow
						data={{ "data-chronicle-transport": overview.transport }}
						label={t("transportLabel")}
						value={t(TRANSPORT_LABELS[overview.transport])}
					/>
				)}
				<ValueRow label={t("device")} value={overview.device} />
				{isHomes ? (
					<ValueRow
						data={{ "data-chronicle-queue": String(overview.pending) }}
						Icon={overview.pending > 0 && (overview.status === "error" || lag.kind === "delayed") ? WarningIcon : undefined}
						label={t("queue")}
						description={t(overview.pending > 0 ? "queuePendingNote" : "queueEmptyNote")}
						value={overview.pending === 0 ? t("queueEmpty") : t("waiting", overview.pending)}
					/>
				) : (
					<ValueRow label={t("pending")} value={t("count", overview.pending)} />
				)}
				<ValueRow
					data={isHomes ? { "data-chronicle-sync-lag": lag.kind } : undefined}
					Icon={late ? WarningIcon : undefined}
					label={t("lastSync")}
					description={isHomes && overview.lastSync > 0 ? lagText(overview, now) : undefined}
					value={overview.lastSync > 0 ? t("at", overview.lastSync) : t("never")}
				/>
				<ValueRow label={t("filtered")} value={t("count", overview.filtered)} />
				{readOnly ? null : (
					<ActionRow
						Icon={RefreshIcon}
						data={{ "data-chronicle-sync": "" }}
						disabled={overview.status === "syncing" || saving !== undefined}
						label={t("sync")}
						onChoose={() => write({ at: "sync", act: (ctx) => manage.sync({}, ctx) })}
					/>
				)}
			</RowList>
			{notice?.at === "sync" ? <NoticeLine notice={notice} /> : null}
			{isHomes && !readOnly ? <RowNote>{t("syncNote")}</RowNote> : null}
			{isHomes ? <RowNote>{t("backupNote")}</RowNote> : null}
			{isHomes || overview.devices !== undefined ? <Devices live={live} overview={overview} /> : null}
		</>
	);
}

function Devices({ overview, live }: { readonly overview: Overview; readonly live: boolean }) {
	const { t } = useMessages(words);
	const { devices = [], device: own } = overview;
	const seenOf = (item: DevicePresence) => (item.lastSeen === 0 ? t("neverSeen") : t("lastSeenAt", item.lastSeen));
	return (
		<>
			<RowHeading>{t("devicesHeading")}</RowHeading>
			{devices.length === 0 ? (
				<RowNote data={{ "data-chronicle-devices": "empty" }}>{t("noDevices")}</RowNote>
			) : (
				<>
					{live ? <RowNote>{t("devicesSummary", devices.filter((item) => item.online).length, devices.length)}</RowNote> : null}
					<RowList data={{ "data-chronicle-devices": "" }}>
						{devices.map((item) => (
							<ValueRow
								key={item.device}
								data={{ "data-chronicle-device-item": item.device, "data-online": String(item.online) }}
								label={<span className={styles.wrap}>{item.device}</span>}
								description={item.device === own ? t("joined", t("selfTag"), seenOf(item)) : seenOf(item)}
								value={t(live ? (item.online ? "online" : "offline") : "unknown")}
							/>
						))}
					</RowList>
				</>
			)}
		</>
	);
}

function Advanced({ manage, readOnly, write, saving, notice, notify, overview }: DetailsProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { defaults, device, grants, progress, transport } = overview;
	const ask = useAsk<keyof Defaults>(
		"advanced",
		JSON.stringify([defaults.archive, defaults.read, device, transport, readOnly]),
		notify,
		grants,
	);
	// 写入时以最新状态为准，不改动另一项。
	const set = (field: keyof Defaults, on: boolean) =>
		write({
			at: "advanced",
			still: (latest) =>
				latest.device === device &&
				latest.transport === transport &&
				latest.defaults.archive === defaults.archive &&
				latest.defaults.read === defaults.read &&
				// 关闭只会缩小权限，不受单独设置影响。
				(!on || keepsLimits(grants, latest.grants)),
			act: (ctx, latest) => manage.defaults({ ...(latest?.defaults ?? defaults), [field]: on }, ctx),
			close: ask.close,
		});
	const pick = (field: keyof Defaults) =>
		readOnly
			? undefined
			: (on: boolean) => {
					if (on) return ask.open(field);
					ask.close();
					set(field, false);
				};
	const unfinished = isUnfinished(progress);
	const settled = !progress.running && !unfinished && progress.total > 0;
	return (
		<>
			<RowNote>{t("scope")}</RowNote>
			<RowList>
				<SwitchRow
					checked={defaults.archive}
					data={{ "data-chronicle-global-archive": "" }}
					disabled={pending}
					label={t("globalArchive")}
					description={t("globalArchiveWhat")}
					onChange={pick("archive")}
				/>
				<SwitchRow
					checked={defaults.read}
					data={{ "data-chronicle-global-read": "" }}
					disabled={pending}
					label={t("globalRead")}
					description={t("globalReadWhat")}
					onChange={pick("read")}
				/>
			</RowList>
			{ask.value === undefined ? null : (
				<Ask
					key={ask.value}
					data={{ "data-chronicle-global-confirm": ask.value }}
					title={t(ask.value === "archive" ? "globalArchiveTitle" : "globalReadTitle")}
					text={
						<Lines
							texts={
								ask.value === "archive"
									? [t("enableArchive"), t(transport === "homes" ? "storedHomes" : "storedLegacy")]
									: [t("enableRead")]
							}
						/>
					}
					confirmLabel={t("turnOn")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={() => ask.value && set(ask.value, true)}
					onCancel={ask.close}
				/>
			)}
			{notice?.at === "advanced" ? <NoticeLine notice={notice} /> : null}
			<Retention
				manage={manage}
				notice={notice}
				notify={notify}
				overview={overview}
				readOnly={readOnly}
				saving={saving}
				write={write}
			/>
			{settled || defaults.archive ? (
				<>
					<RowHeading>{t("scanHeading")}</RowHeading>
					<RowList>
						{settled ? <ProgressRow progress={progress} /> : null}
						{defaults.archive && !readOnly ? (
							<ActionRow
								Icon={RefreshIcon}
								data={{ "data-chronicle-rescan-all": "" }}
								disabled={progress.running || unfinished || pending}
								label={t("rescan")}
								onChoose={() => write({ at: "rescan", act: (ctx) => manage.rescan({}, ctx) })}
							/>
						) : null}
					</RowList>
					{notice?.at === "rescan" ? <NoticeLine notice={notice} /> : null}
				</>
			) : null}
		</>
	);
}

/** 永久收录前的等待天数，只影响本机来源的会话。缩短会使部分会话提前永久收录，须确认。 */
function Retention({ manage, readOnly, write, saving, notice, notify, overview }: DetailsProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { device, transport } = overview;
	const { overlap } = useAction(manage);
	const [settings, setSettings] = useState<RetentionSettings>();
	const [failure, setFailure] = useState<string>();
	const [draft, setDraft] = useState<string>();
	const [invalid, setInvalid] = useState(false);
	// 只采用最近一次读取的结果，写入后丢弃之前发出的读取。
	const version = useRef(0);
	const load = useCallback(async () => {
		version.current += 1;
		const token = version.current;
		const read = await overlap((ctx) => manage.retention({}, ctx));
		if (version.current !== token) return;
		setFailure(read.kind === "failed" ? read.error : undefined);
		if (read.kind === "done") setSettings(read.value);
	}, [manage, overlap]);
	// 状态每次刷新时一并重新读取天数。
	useEffect(() => {
		void load();
		return () => {
			version.current += 1;
		};
	}, [load, overview]);
	const ask = useAsk<number>("retention", JSON.stringify([settings, device, transport, readOnly]), notify);
	const set = (days: number) => {
		if (settings === undefined) return;
		const { revision } = settings;
		write({
			at: "retention",
			still: (latest) => latest.device === device && latest.transport === transport,
			act: async (ctx, latest) => {
				try {
					const next = await manage.setRetention({ days, revision }, ctx);
					version.current += 1;
					setSettings(next);
					setDraft((now) => (now === draft ? undefined : now));
				} catch (error) {
					// 天数可能已在别处更改，或请求已生效但没有收到回应。
					void load();
					throw error;
				}
				return latest ?? overview;
			},
			close: ask.close,
		});
	};
	const edit = (value: string) => {
		ask.close();
		if (notice?.at === "retention") notify("retention", undefined);
		setInvalid(false);
		setDraft(value);
	};
	const text = (draft ?? "").trim();
	const changed = settings !== undefined && draft !== undefined && text !== String(settings.days);
	const save = () => {
		if (pending || !changed) return;
		const days = /^\d+$/.test(text) ? Number(text) : 0;
		if (days < RETENTION_DAYS.min || days > RETENTION_DAYS.max) return setInvalid(true);
		if (days < settings.days) return ask.open(days);
		set(days);
	};
	return (
		<>
			<RowHeading>{t("retentionHeading")}</RowHeading>
			{settings === undefined ? (
				failure === undefined ? (
					<RowNote>{t("loading")}</RowNote>
				) : null
			) : (
				<RowList>
					{readOnly ? (
						<ValueRow
							data={{ "data-chronicle-retention-days": String(settings.days) }}
							label={t("retentionDays")}
							description={t("retentionWhat", settings.days)}
							value={t("retentionValue", settings.days)}
						/>
					) : (
						<InputRow
							data={{ "data-chronicle-retention-days": String(settings.days) }}
							label={t("retentionDays")}
							description={t("retentionWhat", settings.days)}
							value={draft ?? String(settings.days)}
							onChange={edit}
							onSubmit={save}
						/>
					)}
					{changed && !readOnly ? (
						<ActionRow
							Icon={CheckIcon}
							data={{ "data-chronicle-retention-save": "" }}
							disabled={pending}
							label={t("retentionSave")}
							onChoose={save}
						/>
					) : null}
				</RowList>
			)}
			<ErrorLine text={failure} />
			<ErrorLine text={invalid ? t("retentionInvalid", RETENTION_DAYS.min, RETENTION_DAYS.max) : undefined} />
			{ask.value === undefined ? null : (
				<Ask
					key={ask.value}
					data={{ "data-chronicle-retention-confirm": "" }}
					title={t("retentionTitle", ask.value)}
					text={<Lines texts={[t("retentionSoon"), t("retentionBackup")]} />}
					confirmLabel={t("retentionAct")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={() => ask.value !== undefined && set(ask.value)}
					onCancel={ask.close}
				/>
			)}
			{notice?.at === "retention" ? <NoticeLine notice={notice} /> : null}
		</>
	);
}

type FoldProps = { readonly open: boolean; readonly onChange: (open: boolean) => void };
type Draft = { readonly input: string; readonly access: Access; readonly customized: boolean };

const NO_DRAFT: Draft = { input: "", access: NO_ACCESS, customized: false };

type SessionsFoldProps = SharedProps &
	FoldProps & { readonly overview: Overview; readonly addFocus: number; readonly onForgot: () => void };

/** 草稿保存在折叠区之外，收起后再展开仍可继续填写。 */
function SessionsFold({ open, onChange, addFocus, onForgot, ...shared }: SessionsFoldProps) {
	const { t } = useMessages(words);
	const [draft, setDraft] = useState(NO_DRAFT);
	const { grants } = shared.overview;
	return (
		<Fold
			id="sessions"
			title={t("foldSessions")}
			summary={grants.length > 0 ? t("sessionsCount", grants.length) : undefined}
			open={open}
			onChange={onChange}
		>
			{open ? (
				<>
					<Grants {...shared} onForgot={onForgot} />
					{shared.readOnly ? null : <AddGrant {...shared} draft={draft} focus={addFocus} onDraft={setDraft} onForgot={onForgot} />}
				</>
			) : null}
		</Fold>
	);
}

type GrantsProps = DetailsProps & { readonly onForgot: () => void };

function Grants({ overview, ...shared }: GrantsProps) {
	const { t } = useMessages(words);
	const { defaults, device, transport, grants } = overview;
	const { readOnly, notice, notify } = shared;
	const nameOf = useSessionNames(grants.map((grant) => grant.session));
	const [picked, setPicked] = useState<string>();
	const current = picked === undefined ? undefined : grantOf(overview, picked);
	// 只核实已展开的会话，不逐条查询整个列表。
	const place = usePlace(shared.manage, readOnly ? undefined : current?.session, overview);
	// 放在列表中：会话在别处移出列表后，编辑区消失，提示仍须显示。
	const ask = useAsk<GrantAsk>(
		picked ?? "",
		JSON.stringify([current, defaults.archive, defaults.read, device, transport, readOnly]),
		notify,
		undefined,
		({ kind }) => kind !== "forget" || isHere(place.state),
	);
	const pick = (session: string | undefined) => {
		ask.close();
		if (picked !== undefined && notice?.at === picked) notify(picked, undefined);
		setPicked(session);
	};
	const noticeAt = notice !== undefined && isSession(notice.at) ? notice.at : undefined;
	const gone = noticeAt !== undefined && grantOf(overview, noticeAt) === undefined;
	return (
		<>
			<RowNote>{t(defaults.archive || defaults.read ? "grantsDefaultsNote" : "grantsNote")}</RowNote>
			{grants.length === 0 ? <RowNote>{t("noGrants")}</RowNote> : null}
			{notice !== undefined && gone ? <NoticeLine notice={notice} /> : null}
			<div className={styles.grants}>
				{grants.map((grant) => {
					const open = picked === grant.session;
					const excluded = grant.archive === "off" && !grant.read;
					const summary = excluded ? t("excluded") : t("grantLine", t(grant.archive), t(grant.read ? "readOn" : "readOff"));
					return (
						<div key={grant.session} data-chronicle-grant={grant.session}>
							{readOnly ? (
								<RowList>
									<ValueRow label={nameOf(grant.session)} value={summary} />
								</RowList>
							) : (
								<Fold
									id={`session-${grant.session}`}
									title={nameOf(grant.session)}
									summary={summary}
									open={open}
									onChange={(next) => pick(next ? grant.session : undefined)}
								>
									{open ? (
										<GrantEditor
											{...shared}
											ask={ask}
											grant={grant}
											name={nameOf(grant.session)}
											overview={overview}
											place={place}
										/>
									) : null}
								</Fold>
							)}
							{notice?.at === grant.session && !open ? (
								<div className={styles.notice}>
									<NoticeLine notice={notice} />
								</div>
							) : null}
						</div>
					);
				})}
			</div>
		</>
	);
}

type GrantEditorProps = GrantsProps & {
	readonly ask: Ask<GrantAsk>;
	readonly grant: Grant;
	readonly name: string;
	readonly place: LocalPlace;
};
type GrantAsk = { readonly kind: "access"; readonly next: Access } | { readonly kind: "inherit" } | { readonly kind: "forget" };

function GrantEditor({ manage, write, saving, notice, onForgot, ask, overview, grant, name, place }: GrantEditorProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { defaults, device, transport } = overview;
	const { session } = grant;
	const asked = ask.value;
	const inherited: Access = { archive: defaults.archive ? "all" : "off", read: defaults.read };
	const run = (act: Edit["act"], more?: Pick<Edit, "done" | "failed">) =>
		write({
			at: session,
			still: (latest) =>
				latest.device === device &&
				latest.transport === transport &&
				latest.defaults.archive === defaults.archive &&
				latest.defaults.read === defaults.read &&
				sameAccess(grantOf(latest, session), grant),
			act,
			close: ask.close,
			...more,
		});
	const give = (next: Access) => run((ctx) => manage.grant({ session, ...next }, ctx));
	const inherit = () => run((ctx) => manage.inherit({ session }, ctx));
	// 失败说明核实结果可能已过时，重新核实。
	const forget = () => run((ctx) => manage.forget({ session }, ctx), { done: onForgot, failed: place.recheck });
	return (
		<>
			<RowNote>
				<span className={styles.wrap}>{session}</span>
			</RowNote>
			<div className={styles.groups}>
				<AccessRows
					access={grant}
					disabled={pending}
					onChange={(next) => {
						if (widens(grant, next)) return ask.open({ kind: "access", next });
						ask.close();
						give(next);
					}}
				/>
				{asked?.kind === "access" ? (
					<AccessConfirm
						key={JSON.stringify(asked.next)}
						disabled={pending}
						from={grant}
						name={name}
						next={asked.next}
						transport={transport}
						onCancel={ask.close}
						onConfirm={() => give(asked.next)}
					/>
				) : null}
				<RowList>
					<ActionRow
						Icon={UndoIcon}
						data={{ "data-chronicle-inherit": "" }}
						disabled={pending}
						label={t("inherit")}
						onChoose={() => (widens(grant, inherited) ? ask.open({ kind: "inherit" }) : inherit())}
					/>
				</RowList>
				{asked?.kind === "inherit" ? (
					<Ask
						data={{ "data-chronicle-inherit-confirm": "" }}
						title={t("inheritTitle", name)}
						text={<AccessLines from={grant} next={inherited} transport={transport} />}
						confirmLabel={t("inheritAct")}
						cancelLabel={t("cancel")}
						disabled={pending}
						onConfirm={inherit}
						onCancel={ask.close}
					/>
				) : null}
			</div>
			{notice?.at === session ? <NoticeLine notice={notice} /> : null}
			<RowHeading>{t("forgetHeading")}</RowHeading>
			{/* 列表中的 ID 可能由用户填写，不能核实在本机的会话无法确认来源，不提供禁录。 */}
			{isBlocked(place.state) ? (
				<PlaceNote disabled={pending} place={place} state={place.state} />
			) : (
				<RowList>
					<ActionRow
						danger
						Icon={DeleteIcon}
						data={{ "data-chronicle-forget": "" }}
						disabled={pending || place.state === undefined}
						label={t("forget")}
						onChoose={() => ask.open({ kind: "forget" })}
					/>
				</RowList>
			)}
			{asked?.kind === "forget" ? (
				<ForgetConfirm device={device} disabled={pending} name={name} session={session} onCancel={ask.close} onConfirm={forget} />
			) : null}
		</>
	);
}

type AddGrantProps = GrantsProps & {
	readonly draft: Draft;
	readonly focus: number;
	readonly onDraft: (next: Draft) => void;
};

function AddGrant({ manage, readOnly, write, saving, notice, notify, onForgot, overview, draft, focus, onDraft }: AddGrantProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const [problem, setProblem] = useState<string>();
	const { input, access, customized } = draft;
	const { device, transport } = overview;
	const session = sessionOf(input);
	// 永久禁录不可撤销，只用于经核实在本机的会话，以免误把其他设备的会话 ID 当作本机会话。
	const place = usePlace(manage, session, overview);
	const here = isHere(place.state);
	const isWorkspace = place.state === "other";
	const listed = session === undefined ? undefined : grantOf(overview, session);
	const ask = useAsk<"access" | "forget">(
		"add",
		JSON.stringify([listed, device, transport, readOnly]),
		notify,
		undefined,
		(value) => (value === "forget" ? here : !isWorkspace),
	);
	const asked = ask.value;
	const name = place.name || session || "";
	const describe = () => {
		if (session === undefined || place.state === undefined) return t("sessionWhat");
		return place.state === "active" ? t("sessionNamed", name) : t(PLACE_NOTES[place.state]);
	};
	const edit = (next: Partial<Draft>) => {
		ask.close();
		if (notice?.at === "add") notify("add", undefined);
		onDraft({ ...draft, ...next });
		setProblem(undefined);
	};
	const run = (act: (session: string, ctx: Context) => Promise<Overview>, told?: "forgotten") => {
		if (session === undefined || isWorkspace) return;
		write({
			at: "add",
			still: (latest) => latest.device === device && latest.transport === transport && sameAccess(grantOf(latest, session), listed),
			act: (ctx) => act(session, ctx),
			close: ask.close,
			done: () => {
				onDraft(NO_DRAFT);
				if (told === "forgotten") onForgot();
			},
			told,
			// 禁录失败说明核实结果可能已过时，重新核实。
			failed: told === "forgotten" ? place.recheck : undefined,
		});
	};
	const give = () => run((session, ctx) => manage.grant({ session, ...access }, ctx));
	const forget = () => run((session, ctx) => manage.forget({ session }, ctx), "forgotten");
	const check = () => {
		const found = session === undefined ? t("invalid") : isWorkspace ? t("notSession") : undefined;
		setProblem(found);
		return found === undefined;
	};
	const save = () => {
		if (pending || !check()) return;
		if (listed !== undefined) return setProblem(t("listed"));
		if (widens(NO_ACCESS, access)) return ask.open("access");
		give();
	};
	const empty = input.trim() === "";
	const excluding = access.archive === "off" && !access.read;
	return (
		<>
			<RowHeading>{t("add")}</RowHeading>
			<div className={styles.groups}>
				<RowList>
					{saving === "add" ? (
						// 写入期间显示已提交的会话，以免新输入被清空或与结果混淆。
						<ValueRow
							data={{ "data-chronicle-saving": "" }}
							label={t("session")}
							description={<span className={styles.wrap}>{session}</span>}
							value={t("saving")}
						/>
					) : (
						<InputRow
							key={focus}
							autoFocus={focus > 0}
							data={{ "data-chronicle-session": "" }}
							label={t("session")}
							description={describe()}
							placeholder="UUID"
							value={input}
							onChange={(value) => edit({ input: value })}
							onSubmit={save}
						/>
					)}
				</RowList>
				<Fold
					id="customize"
					title={t("customize")}
					summary={excluding ? undefined : t("grantLine", t(access.archive), t(access.read ? "readOn" : "readOff"))}
					open={customized}
					onChange={(next) => onDraft({ ...draft, customized: next })}
				>
					{customized ? <AccessRows access={access} disabled={pending} onChange={(next) => edit({ access: next })} /> : null}
				</Fold>
				<RowList>
					<ActionRow
						Icon={excluding ? VisibilityOffIcon : CheckIcon}
						data={{ "data-chronicle-add-save": "" }}
						disabled={empty || pending}
						label={t(excluding ? "exclude" : "save")}
						onChoose={save}
					/>
				</RowList>
			</div>
			{excluding ? <RowNote>{t("addNote")}</RowNote> : null}
			{asked === "access" ? (
				<AccessConfirm
					disabled={pending}
					from={NO_ACCESS}
					name={name}
					next={access}
					transport={transport}
					onCancel={ask.close}
					onConfirm={give}
				/>
			) : null}
			<ErrorLine text={problem} />
			{problem === undefined && notice?.at === "add" ? <NoticeLine notice={notice} /> : null}
			<RowHeading>{t("forgetHeading")}</RowHeading>
			{isBlocked(place.state) ? (
				<PlaceNote disabled={pending} place={place} state={place.state} />
			) : (
				<RowNote>{t("forgetNote")}</RowNote>
			)}
			<RowList>
				<ActionRow
					danger
					Icon={DeleteIcon}
					data={{ "data-chronicle-add-forget": "" }}
					disabled={!here || pending}
					label={t("forget")}
					onChoose={() => ask.open("forget")}
				/>
			</RowList>
			{asked === "forget" && session !== undefined ? (
				<ForgetConfirm device={device} disabled={pending} name={name} session={session} onCancel={ask.close} onConfirm={forget} />
			) : null}
		</>
	);
}

type PlaceNoteProps = { readonly place: LocalPlace; readonly state: Blocked; readonly disabled: boolean };

/** 说明会话为何不能永久禁录。暂时无法核实时可以重新核对。 */
function PlaceNote({ place, state, disabled }: PlaceNoteProps) {
	const { t } = useMessages(words);
	return (
		<>
			<RowNote data={{ "data-chronicle-located": state }}>{t(BLOCKED_NOTES[state])}</RowNote>
			{state === "unknown" ? (
				<RowList>
					<ActionRow
						Icon={RefreshIcon}
						data={{ "data-chronicle-locate": "" }}
						disabled={disabled}
						label={t("locate")}
						onChoose={place.recheck}
					/>
				</RowList>
			) : null}
		</>
	);
}

type AccessRowsProps = { readonly access: Access; readonly disabled: boolean; readonly onChange: (next: Access) => void };

function AccessRows({ access: { archive, read }, disabled, onChange }: AccessRowsProps) {
	const { t } = useMessages(words);
	return (
		<div data-chronicle-archive={archive}>
			<RowHeading>{t("archive")}</RowHeading>
			<RowList>
				{MODES.map((mode) => (
					<ChoiceRow
						key={mode}
						current={mode === archive}
						data={{ "data-chronicle-mode": mode }}
						disabled={disabled}
						Icon={undefined}
						name={t(mode)}
						description={t(MODE_NOTES[mode])}
						end={mode === archive ? <CheckIcon /> : undefined}
						onChoose={() => {
							if (mode !== archive) onChange({ archive: mode, read });
						}}
					/>
				))}
				<SwitchRow
					checked={read}
					data={{ "data-chronicle-read": "" }}
					disabled={disabled}
					label={t("read")}
					description={t("readWhat")}
					onChange={(next) => onChange({ archive, read: next })}
				/>
			</RowList>
		</div>
	);
}

const addsArchive = (from: Access, next: Access) => MODES.indexOf(next.archive) > MODES.indexOf(from.archive);
const addsRead = (from: Access, next: Access) => next.read && !from.read;
const widens = (from: Access, next: Access) => addsArchive(from, next) || addsRead(from, next);

type AccessLinesProps = { readonly from: Access; readonly next: Access; readonly transport: Transport | undefined };

/** 只说明本次扩大的权限。 */
function AccessLines({ from, next, transport }: AccessLinesProps) {
	const { t } = useMessages(words);
	const archives = addsArchive(from, next);
	return (
		<Lines
			texts={[
				archives && t(next.archive === "all" ? "confirmAll" : "confirmNew"),
				archives && t(transport === "homes" ? "storedHomes" : "storedLegacy"),
				addsRead(from, next) && t("confirmRead"),
			]}
		/>
	);
}

type ConfirmProps = {
	readonly name: string;
	readonly disabled: boolean;
	readonly onConfirm: () => void;
	readonly onCancel: () => void;
};

function AccessConfirm({ name, disabled, onConfirm, onCancel, ...access }: ConfirmProps & AccessLinesProps) {
	const { t } = useMessages(words);
	return (
		<Ask
			data={{ "data-chronicle-access-confirm": "" }}
			title={t("confirmTitle", name)}
			text={<AccessLines {...access} />}
			confirmLabel={t("confirm")}
			cancelLabel={t("cancel")}
			disabled={disabled}
			onConfirm={onConfirm}
			onCancel={onCancel}
		/>
	);
}

function ForgetConfirm({
	name,
	device,
	session,
	disabled,
	onConfirm,
	onCancel,
}: ConfirmProps & { readonly device: string; readonly session: string }) {
	const { t } = useMessages(words);
	return (
		<Ask
			data={{ "data-chronicle-forget-confirm": "" }}
			danger
			title={t("forgetTitle", name)}
			text={<Lines texts={[t("forgetSource", device, session), t("forgetText")]} />}
			confirmLabel={t("forgetAct")}
			cancelLabel={t("cancel")}
			disabled={disabled}
			onConfirm={onConfirm}
			onCancel={onCancel}
		/>
	);
}

type SearchFoldProps = FoldProps & {
	readonly query: Query;
	readonly ownDevice: string;
	/** 改变时清除结果，避免继续显示刚禁录的会话。 */
	readonly stale: string;
};

/** 关键词和结果保存在折叠区之外，收起后不渲染。 */
function SearchFold({ query, ownDevice, stale, open, onChange }: SearchFoldProps) {
	const { t } = useMessages(words);
	const action = useAction(query);
	const [text, setText] = useState("");
	const [device, setDevice] = useState("");
	const [found, setFound] = useState<{ readonly stale: string; readonly messages: readonly Message[] }>();
	const results = found?.stale === stale ? found.messages : undefined;
	const search = async () => {
		const wanted = text.trim();
		if (wanted === "" || action.pending) return;
		const only = device.trim();
		const answer = await action.run((ctx) =>
			query.search({ query: wanted, limit: RESULT_LIMIT, ...(only === "" ? {} : { device: only }) }, ctx),
		);
		if (answer.kind === "done") setFound({ stale, messages: answer.value.messages });
	};
	return (
		<Fold id="search" title={t("foldSearch")} open={open} onChange={onChange}>
			{open ? (
				<>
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
						<ActionRow
							Icon={SearchIcon}
							data={{ "data-chronicle-search": "" }}
							disabled={text.trim() === "" || action.pending}
							label={t("searchAct")}
							onChoose={() => void search()}
						/>
					</RowList>
					<ErrorLine text={action.error} />
					{results?.length === 0 ? <RowNote>{t("noResults")}</RowNote> : null}
					{results === undefined || results.length === 0 ? null : <ResultList query={query} results={results} />}
					{results?.length === RESULT_LIMIT ? <RowNote>{t("limited", RESULT_LIMIT)}</RowNote> : null}
				</>
			) : null}
		</Fold>
	);
}

function ResultList({ query, results }: { readonly query: Query; readonly results: readonly Message[] }) {
	const { t } = useMessages(words);
	const nameOf = useSessionNames(results.map((message) => message.session));
	const [picked, setPicked] = useState<string>();
	return (
		<ul className={styles.messages} data-chronicle-results="">
			{results.map((message) => {
				const key = keyOf(message);
				const open = picked === key;
				return (
					<MessageItem key={key} message={message} session={nameOf(message.session)}>
						<RowList>
							<ActionRow
								data={{ "data-chronicle-around-toggle": "" }}
								label={t(open ? "aroundHide" : "around")}
								onChoose={() => setPicked(open ? undefined : key)}
							/>
						</RowList>
						{open ? <Around message={message} query={query} session={nameOf(message.session)} /> : null}
					</MessageItem>
				);
			})}
		</ul>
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
		<>
			<RowHeading>{t("aroundTitle")}</RowHeading>
			<ul className={styles.messages} data-chronicle-around="">
				{messages.map((each) => (
					<MessageItem key={keyOf(each)} current={each.entry === entry} message={each} session={name} />
				))}
			</ul>
		</>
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
	const source = t("source", t(message.role), message.at, message.device, session);
	return (
		<li aria-current={current ? "true" : undefined}>
			<RowNote>
				<span className={styles.wrap}>{current ? t("joined", t("match"), source) : source}</span>
			</RowNote>
			<p className={styles.text} dir="auto">
				{message.text}
			</p>
			{children}
		</li>
	);
}

/** 按 ID 取会话名。已归档和其他设备的会话查不到名称，显示 ID 的开头。 */
function useSessionNames(sessions: readonly string[]) {
	const { t } = useMessages(words);
	const names = useTargetNames({ workspaces: [...new Set(sessions)] as WorkspaceId[] });
	return (session: string) => names.workspaces.get(session as WorkspaceId)?.name || t("unnamed", session.slice(0, 8));
}

type Located = SessionLocation["state"];
type Blocked = Exclude<Located, "active" | "archived">;
const PLACE_NOTES = {
	archived: "sessionArchived",
	other: "notSession",
	missing: "sessionUnknown",
	unknown: "sessionUnverified",
} as const;
const BLOCKED_NOTES = { other: "forgetOther", missing: "forgetElsewhere", unknown: "forgetUnverified" } as const;
const isHere = (state: Located | undefined) => state === "active" || state === "archived";
const isBlocked = (state: Located | undefined): state is Blocked => state !== undefined && !isHere(state);

/**
 * 核实一个会话是否在本机，得到结果前 `state` 为 `undefined`。名称列表不含已归档的会话，查不到时再向服务端核实一次。
 * 结果只决定是否显示操作，禁录时服务端独立核实。更换会话、设备或传输方式后不沿用，核实失败或超时为 `unknown`。
 */
function usePlace(manage: Manage, session: string | undefined, { device, transport }: Overview) {
	const { overlap } = useAction(manage);
	const names = useTargetNames({ workspaces: session === undefined ? [] : [session as WorkspaceId] });
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const [round, setRound] = useState(0);
	const [found, setFound] = useState<{ readonly key: string; readonly state: Located }>();
	const asking = target === undefined && !names.loading ? session : undefined;
	const key = JSON.stringify([asking, device, transport, round]);
	useEffect(() => {
		if (asking === undefined) return;
		let current = true;
		const signal = AbortSignal.timeout(LOCATE_MS);
		void overlap((ctx) => manage.locate({ session: asking }, withAbortSignal(signal, ctx))).then((answer) => {
			if (current) setFound({ key, state: answer.kind === "done" ? answer.value.state : "unknown" });
		});
		return () => {
			current = false;
			setFound(undefined);
		};
	}, [asking, key, manage, overlap]);
	const recheck = () => setRound((count) => count + 1);
	const known = target && (target.kind === SessionWorkspace.name ? "active" : "other");
	const state: Located | undefined = known ?? (asking !== undefined && found?.key === key ? found.state : undefined);
	return { state, name: target?.name, recheck };
}
type LocalPlace = ReturnType<typeof usePlace>;

function keyOf({ device, session, conversation, entry }: Message): string {
	return JSON.stringify([device, session, conversation, entry]);
}
