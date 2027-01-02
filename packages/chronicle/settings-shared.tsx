import { type Context, formatNumber, formatTime, type Static, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	RowNote,
	type ThingSettingsProps,
	useMessages,
	useTargetNames,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { InlineConfirm, SyncLine } from "../core/settings-ui.tsx";
import { homesIndicator, lagText } from "../core/sync-status.ts";
import type { Archive, Grant, Overview, Progress, Results } from "./contract.ts";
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

export type Props = ThingSettingsProps<typeof Archive>;
export type Manage = NonNullable<Props["held"]["can"]["manage"]>;
export type Query = NonNullable<Props["held"]["can"]["query"]>;
export type Message = Static<typeof Results>["messages"][number];
export type Access = Omit<Grant, "session">;
export type Tone = "good" | "busy" | "muted" | "warning" | "error";
export type FoldId = "search" | "sessions" | "sync" | "advanced";
/** 发起操作的位置，用于决定结果显示在哪里。除列出的名称外，均为已列出会话的 ID。 */
export const PLACES = ["enable", "scan", "sync", "advanced", "retention", "rescan", "add"] as const;
export type Place = (typeof PLACES)[number] | (string & {});
export const isSession = (at: Place) => !PLACES.some((place) => place === at);
/** 所在的折叠区。首屏上的操作没有折叠区。 */
export const foldOf = (at: Place): FoldId | undefined => {
	if (at === "enable" || at === "scan") return undefined;
	if (at === "sync") return "sync";
	return at === "advanced" || at === "retention" || at === "rescan" ? "advanced" : "sessions";
};
/**
 * 一次操作的结果，同一时间只显示一条。`changed` 为写入前发现设置已改变，`expired` 为等待确认时发现，
 * `forgotten` 为未列出的会话已禁录。
 */
export type Notice = { readonly at: Place } & (
	| { readonly kind: "changed" | "expired" | "forgotten" }
	| { readonly kind: "failed"; readonly error: string }
);
/** 提示确认已失效。不传 `kind` 时清除提示。 */
export type Notify = (at: Place, kind: "expired" | undefined) => void;
export type Edit = {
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
export type Write = (edit: Edit) => void;

export const MODES = ["off", "new", "all"] as const;
export const MODE_NOTES = { off: "offWhat", new: "newWhat", all: "allWhat" } as const;
export const NO_ACCESS: Access = { archive: "off", read: false };

/** 两项都关闭，也没有会话获得授权。只排除过会话时仍算尚未启用。 */
export const isUnused = ({ defaults, grants }: Overview) =>
	!defaults.archive && !defaults.read && grants.every(({ archive, read }) => archive === "off" && !read);
export const isUnfinished = ({ total, done, failed }: Progress) => failed > 0 || (total > 0 && done < total);
export const grantOf = ({ grants }: Overview, session: string) => grants.find((grant) => grant.session === session);
export const sameAccess = (one: Access | undefined, other: Access | undefined) =>
	one?.archive === other?.archive && one?.read === other?.read;

/**
 * 全局权限适用于没有单独设置的会话，单独设置被移除会扩大适用范围。
 * 只有原有设置都没有变化、新增的都是排除时，原确认才仍然有效。
 */
export const keepsLimits = (before: readonly Grant[], after: readonly Grant[]) => {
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
export function useAsk<T>(
	at: Place,
	scope: string,
	notify: Notify,
	grants?: readonly Grant[],
	valid: (value: T) => boolean = () => true,
) {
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
export type Ask<T> = ReturnType<typeof useAsk<T>>;
export type SharedProps = {
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly write: Write;
	/** 正在写入的位置。写入期间所有写操作均不可用。 */
	readonly saving: Place | undefined;
	readonly notice: Notice | undefined;
	readonly notify: Notify;
};

export function NoticeLine({ notice }: { readonly notice: Notice }) {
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
export function Ask({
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
export function Lines({ texts }: { readonly texts: readonly (string | false)[] }) {
	return texts
		.filter((text) => text !== false)
		.map((text) => (
			<span className={styles.line} key={text}>
				{text}
			</span>
		));
}

export type StatusLineProps = {
	readonly overview: Overview | undefined;
	readonly now: number;
	readonly failed: boolean;
	readonly disabled: boolean;
	readonly onRefresh: () => void;
};

export function StatusLine({ overview, now, failed, disabled, onRefresh }: StatusLineProps) {
	const { t } = useMessages(words);
	const stateOf = (): { readonly status: string; readonly tone: Tone; readonly when?: string } => {
		if (overview === undefined)
			return failed ? { status: t("readFailed"), tone: "error" } : { status: t("loading"), tone: "muted" };
		if (failed) return { status: t("readFailed"), tone: "error", when: t("readAt", now) };
		if (overview.status === "disabled") return { status: t("disabled"), tone: "muted" };
		if (overview.device === "") return { status: t("error"), tone: "error" };
		const synced = lagText(t, overview, now);
		const when = overview.pending > 0 ? t("joined", synced, t("waiting", overview.pending)) : synced;
		if (overview.status === "syncing") return { status: t("syncing"), tone: "busy", when };
		const failing = overview.status === "error";
		if (overview.transport !== "homes") return { status: t(overview.status), tone: failing ? "error" : "good", when };
		const { key, tone } = homesIndicator(overview, now);
		return { status: t(key), tone, when };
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

export function ProgressRow({ progress }: { readonly progress: Progress }) {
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

export type DetailsProps = SharedProps & { readonly overview: Overview };
export type FoldProps = { readonly open: boolean; readonly onChange: (open: boolean) => void };
/** 按 ID 取会话名。已归档和其他设备的会话查不到名称，显示 ID 的开头。 */
export function useSessionNames(sessions: readonly string[]) {
	const { t } = useMessages(words);
	const names = useTargetNames({ workspaces: [...new Set(sessions)] as WorkspaceId[] });
	return (session: string) => names.workspaces.get(session as WorkspaceId)?.name || t("unnamed", session.slice(0, 8));
}
