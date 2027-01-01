import { Button, Collapsible, Stack } from "@earendil-works/elanor-react";
import { type Context, formatNumber, formatTime, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ActionRow,
	ErrorLine,
	ExpandMoreIcon,
	InboxIcon,
	InputRow,
	RefreshIcon,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
	useTargetNames,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import { Fold, SyncLine } from "../core/settings-ui.tsx";
import type { DevicePresence, Inbox, Letter, Overview, Route, Step, Topic, Transport } from "./contract.ts";
import { courier } from "./plugin.ts";
import { Ask, TaskSettings, taskWords } from "./task-settings.tsx";
import styles from "./web.module.css";

const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** 设置界面的文案。命名空间与 contract.ts 的 messages 分开，避免重复注册。 */
const settingsWords = courier.messages(
	{
		en: {
			ownerOnly: "Only the owner can manage the mailbox.",
			loading: "Loading…",
			thisDevice: "This device",
			disabled: "Not set up",
			setup: "Follow the plugin's README to set up syncing, then restart Pi Roam.",
			readFailed: "Couldn't read status",
			closed: "Mailbox didn't open",
			syncing: "Syncing",
			attention: "Needs attention",
			ready: "Ready",
			homesOnline: "Homes online",
			homesUnknown: "Homes · Live status unknown",
			homesAttention: "Homes · Needs attention",
			homesDelayed: "Homes · Sync delayed",
			backlog: (count: number) => `${formatNumber(count)} waiting to send`,
			syncedAt: (at: number) => `Synced ${formatTime(at, WHEN)}`,
			syncedNow: "Synced just now",
			syncedMinutes: (count: number) => `Synced ${formatNumber(count)} min ago`,
			syncedHours: (count: number) => `Synced ${formatNumber(count)} hr ago`,
			syncedDays: (count: number) => `Synced ${formatNumber(count)} d ago`,
			refresh: "Refresh status",
			cancel: "Cancel",
			expired: "Settings have changed, so the confirmation was cancelled. Check the current settings.",
			changed: "Settings changed elsewhere, so nothing was saved. Check the current settings and try again.",

			start: "Enable Courier",
			startTitle: "Enable Courier on this device?",
			startAccess:
				"Every private main session on this Pi can write to your other devices and read and send the mail of its own task. Mail it reads is sent to its model.",
			startSessions: "A new task from another device creates a private session here.",
			startWake: "New mail wakes the task's session, which can run its model and use quota.",
			startOld:
				"Existing mail on this device will not wake sessions; older mail that hasn't synced yet still can. Tasks received before enabling need a session assigned under Task topics.",
			startVersion:
				"Every device needs version 0.2.0 or later and has to enable Courier itself. This Pi must have one member only.",
			startAct: "Enable",

			lettersHeading: "Recent mail",
			lettersCount: (count: number) => `Newest ${formatNumber(count)}`,
			lettersEmpty: "No mail yet.",
			lettersNone: "None",
			lettersFailed: "Couldn't read mail",
			lettersNote: (limit: number) =>
				`Shows the newest ${formatNumber(limit)} at most. Ask a session to send mail or handle handoffs.`,
			legacyGroup: "Mail without a topic",
			letterCount: (count: number) => `${formatNumber(count)} shown`,
			letterIdLabel: "Letter ID",

			topicsHeading: "Task topics",
			topicsCount: (count: number) => formatNumber(count),
			topicsUnbound: (count: number) => `${formatNumber(count)} without a session`,
			topicsOff: "Per-task sessions off",
			topicsLater: "Available with per-task sessions",
			topicsLaterNote: "Once per-task sessions are on, tasks sent or received appear here.",
			topicsInactiveNote: "Per-task sessions are off. Turn them on under Advanced to assign or change sessions.",
			topicsEmptyNote: "No topics yet. They appear here once per-task mail is sent or received.",
			topicsActiveNote: "Each topic uses one session on this device.",
			unbound: "No session",
			topicIdLabel: "Topic ID",
			sessionIdLabel: "Session ID",
			rebindInputLabel: "Change session",
			bindInputLabel: "Assign session",
			topicSessionPlaceholder: "Session UUID or link",
			topicConflict: (name: string) => `Already bound to topic “${name}”.`,
			topicAlreadyBound: "This topic already uses that session.",
			topicConflictError: (name: string) => `This session is already bound to topic “${name}” and cannot be bound to another.`,
			rebindAct: "Change session",
			bindAct: "Assign session",
			rebindTitle: (name: string) => `Change to “${name}”?`,
			bindTitle: (name: string) => `Assign “${name}”?`,
			bindWarning: (topic: string) =>
				`This session can read all mail of “${topic}” on this device, including past letters, and send mail and handle handoffs for it.`,
			bindBody: "Mail it reads is sent to its model. Only a session you alone use can be chosen; existing mail will not wake it.",
			bindReplace: "The current session loses access to this topic.",

			syncHeading: "Sync and devices",
			devicesOnline: (online: number, total: number) => `${formatNumber(online)} of ${formatNumber(total)} devices online`,
			transportLabel: "Sync mode",
			transportHomes: "Homes service",
			transportGithub: "GitHub (legacy)",
			transportFolder: "Local folder (legacy)",
			device: "Device name",
			peers: "Trusted devices",
			none: "None",
			peerCount: (count: number) => formatNumber(count),
			listSep: ", ",
			pending: "Waiting to sync",
			queue: "Waiting to send",
			count: (count: number) => formatNumber(count),
			queuePendingNote: "Kept on this device and sent automatically.",
			lastSync: "Last synced",
			never: "Never",
			at: (at: number) => formatTime(at, WHEN),
			noDevices: "No device status yet.",
			devicesHeading: "Devices",
			online: "Online",
			offline: "Offline",
			unknown: "Unknown",
			lastSeenAt: (at: number) => `Last seen: ${formatTime(at, WHEN)}`,
			neverSeen: "Never seen",
			sync: "Sync now",
			syncNote: "Syncing by hand also clears notices about rejected items.",

			advancedHeading: "Advanced",
			accessTopics: "Per-task sessions",
			accessFixed: "One fixed session",
			accessNone: "No session authorized",
			notifyOn: "alerts on",
			notifyOff: "alerts off",
			topicsLabel: "Per-task sessions",
			topicsWhat:
				"Each task uses its own session and reads only its own mail. When off, one fixed session handles mail without a topic.",
			notifyLabel: "New-mail alerts",
			notifyTopicsWhat: "Wakes the task's session to check mail. Can run its model and use quota.",
			notifyTasksStop:
				"Turning it off stops cross-device tasks and withdraws their permissions. Each device has to be allowed again afterwards.",
			notifyFixedWhat: "Wakes the authorized session to check mail. Can run its model and use quota.",
			fixedHeading: "Fixed session",
			fixedNote: "Only this session's main agent can read and send mail. Clear and save to stop.",
			sessionLabel: "Session",
			sessionUnset: "Not authorized",
			sessionDraft: "New session (not saved)",
			sessionDraftEmpty: "Empty",
			sessionClearing: "Not saved yet. Saving stops the fixed session.",
			sessionActive: "Session in effect",
			sessionHint: "Session UUID or /w/…/UUID link",
			sessionUnknown: "This session was not found on this Pi. Check the ID.",
			sessionIsWorkspace: "This link points to a workspace. Use a session link instead.",
			sessionNamed: (name: string) => `Session: ${name}`,
			invalidSession: "Enter a session UUID or a session link.",
			save: "Save",
			authorizeTitle: (name: string) => `Authorize “${name}”?`,
			authorizeWarning:
				"This session's main agent can read and send all mail without a topic and handle its handoffs, past letters included.",
			authorizeBody: "Mail it reads is sent to its model. Existing mail will not wake it.",
			authorizeReplace: "The session authorized now loses access.",
			authorizeNotify: "New-mail alerts stay on and will wake this session.",
			authorizeAct: "Authorize",
			clearTitle: "Stop using the fixed session?",
			clearBody: "No session can read or send mail after this, and new-mail alerts turn off. Mail is kept.",
			clearAct: "Stop",
			topicsOnTitle: "Turn on per-task sessions?",
			topicsOnWarning:
				"Every private main session on this Pi can start tasks and use the mail of its own task. New tasks from other devices create private sessions here.",
			topicsOnBody:
				"Mail a session reads is sent to its model. New-mail alerts are off after this; turn them on separately. Every device needs version 0.2.0 or later.",
			topicsOnReplace:
				"The fixed session loses access, and mail without a topic isn't passed to task sessions. To go back, turn this off and authorize the session again.",
			topicsOffTitle: "Turn off per-task sessions?",
			topicsOffBody:
				"Task sessions can no longer read or send mail, and new-mail alerts turn off. Mail and assigned sessions are kept. A fixed session has to be authorized separately.",
			topicsOffTasks:
				"Cross-device tasks stop, and permission to send and receive them is withdrawn on this device. To use them again, allow each device under Advanced.",
			topicsOffAct: "Turn off",
			notifyOnTitle: "Turn on new-mail alerts?",
			notifyOnWarning: "New mail and handoff updates wake the session, which can run its model and use quota.",
			notifyOnBody:
				"Alerts don't include message text. Existing mail on this device will not wake sessions; older mail that hasn't synced yet still can.",
			turnOn: "Turn on",

			unnamedSession: (id: string) => `Session ${id}`,
			kindMessage: "Message",
			kindHelp: "Help",
			kindHandoff: "Handoff",
			stateSent: "Pending receipt",
			stateReceived: "Received",
			stateReplied: "Replied",
			stateDeclined: "Declined",
			stateReady: "Ready",
			stateReleased: "Released, waiting to take",
			stateTaken: "Taken",
			stateReturned: "Returned",
			stateCancelled: "Cancelled",
			actionReceived: "Received",
			actionReply: "Reply",
			actionDecline: "Decline",
			actionReady: "Ready",
			actionRelease: "Release",
			actionTake: "Take",
			actionReturn: "Return",
			actionCancel: "Cancel",
			checkAuthorization: "Authorization",
			checkProgress: "Progress",
			checkRevision: "Revision",
			checkChanges: "Changes",
			checkFiles: "Files",
		},
		"zh-Hans": {
			ownerOnly: "仅所有者可以管理信箱。",
			loading: "正在读取…",
			thisDevice: "本机",
			disabled: "未初始化",
			setup: "请按插件 README 完成同步设置，然后重启 Pi Roam。",
			readFailed: "状态读取失败",
			closed: "信箱未能打开",
			syncing: "正在同步",
			attention: "需要处理",
			ready: "就绪",
			homesOnline: "Homes 在线",
			homesUnknown: "Homes · 在线状态未知",
			homesAttention: "Homes · 需要处理",
			homesDelayed: "Homes · 同步延迟",
			backlog: (count: number) => `${formatNumber(count)} 条待发送`,
			syncedAt: (at: number) => `${formatTime(at, WHEN)} 同步`,
			syncedNow: "刚刚同步",
			syncedMinutes: (count: number) => `${formatNumber(count)} 分钟前同步`,
			syncedHours: (count: number) => `${formatNumber(count)} 小时前同步`,
			syncedDays: (count: number) => `${formatNumber(count)} 天前同步`,
			refresh: "刷新状态",
			cancel: "取消",
			expired: "设置已改变，原确认已取消。请核对当前设置。",
			changed: "设置已在别处更改，本次未保存。请核对当前设置后重试。",

			start: "启用信使",
			startTitle: "在本机启用信使？",
			startAccess: "此 Pi 上的全部私人主会话都可以主动给其他设备发信，并读写各自任务的信件。读取的信件会发送给会话使用的模型。",
			startSessions: "收到其他设备的新任务时，在本机新建一个私人会话。",
			startWake: "新来信会唤醒任务对应的会话，可能调用模型并消耗额度。",
			startOld: "本机已有的旧信不会唤醒会话，尚未同步到本机的旧信仍可能唤醒。启用前收到的任务，需在“任务主题”中指定会话。",
			startVersion: "各设备都需要 0.2.0 或更高版本，并分别启用信使。此 Pi 只能有一位成员。",
			startAct: "确认启用",

			lettersHeading: "最近信件",
			lettersCount: (count: number) => `最新 ${formatNumber(count)} 封`,
			lettersEmpty: "暂无信件。",
			lettersNone: "暂无",
			lettersFailed: "信件读取失败",
			lettersNote: (limit: number) => `最多显示最新 ${formatNumber(limit)} 封。发信和处理交接请在会话中进行。`,
			legacyGroup: "无主题的信件",
			letterCount: (count: number) => `显示 ${formatNumber(count)} 封`,
			letterIdLabel: "信件 ID",

			topicsHeading: "任务主题",
			topicsCount: (count: number) => `${formatNumber(count)} 个`,
			topicsUnbound: (count: number) => `${formatNumber(count)} 个未指定会话`,
			topicsOff: "按任务分信已关闭",
			topicsLater: "开启按任务分信后可用",
			topicsLaterNote: "开启按任务分信后，收发的任务会显示在这里。",
			topicsInactiveNote: "按任务分信已关闭。在“高级设置”中开启后，可以指定或更换会话。",
			topicsEmptyNote: "暂无主题。收发任务信件后会显示在这里。",
			topicsActiveNote: "每个主题使用一个本机会话。",
			unbound: "未指定会话",
			topicIdLabel: "主题 ID",
			sessionIdLabel: "会话 ID",
			rebindInputLabel: "更换会话",
			bindInputLabel: "指定会话",
			topicSessionPlaceholder: "会话 UUID 或链接",
			topicConflict: (name: string) => `此会话已绑定到主题“${name}”`,
			topicAlreadyBound: "该主题已在使用此会话。",
			topicConflictError: (name: string) => `此会话已绑定到主题“${name}”，不能绑定不同主题。`,
			rebindAct: "更换会话",
			bindAct: "指定会话",
			rebindTitle: (name: string) => `更换为“${name}”？`,
			bindTitle: (name: string) => `指定“${name}”？`,
			bindWarning: (topic: string) => `此会话可以读取“${topic}”在本机的全部往来（包括以前的信件），并发信和处理交接。`,
			bindBody: "读取的信件会发送给它使用的模型。只能选择仅自己使用的会话；本机已有的旧信不会唤醒它。",
			bindReplace: "当前会话将失去本主题的权限。",

			syncHeading: "同步与设备",
			devicesOnline: (online: number, total: number) => `${formatNumber(total)} 台设备，${formatNumber(online)} 台在线`,
			transportLabel: "同步方式",
			transportHomes: "Homes 服务",
			transportGithub: "GitHub（旧模式）",
			transportFolder: "本地目录（旧模式）",
			device: "设备名",
			peers: "受信设备",
			none: "无",
			peerCount: (count: number) => `${formatNumber(count)} 台`,
			listSep: "、",
			pending: "待同步",
			queue: "待发送",
			count: (count: number) => `${formatNumber(count)} 条`,
			queuePendingNote: "已保存在本机，会自动发送。",
			lastSync: "上次同步",
			never: "从未同步",
			at: (at: number) => formatTime(at, WHEN),
			noDevices: "暂未获取到设备状态。",
			devicesHeading: "设备状态",
			online: "在线",
			offline: "离线",
			unknown: "未知",
			lastSeenAt: (at: number) => `最近在线：${formatTime(at, WHEN)}`,
			neverSeen: "暂无在线记录",
			sync: "立即同步",
			syncNote: "手动同步会同时清除已有的拒收提示。",

			advancedHeading: "高级设置",
			accessTopics: "按任务分信",
			accessFixed: "固定会话",
			accessNone: "未授权会话",
			notifyOn: "提醒已开启",
			notifyOff: "提醒已关闭",
			topicsLabel: "按任务分信",
			topicsWhat: "每个任务使用各自的会话，只能读写本任务的信件。关闭时由一个固定会话收发无主题的信件。",
			notifyLabel: "新来信提醒",
			notifyTopicsWhat: "唤醒任务对应的会话查信，可能调用模型并消耗额度。",
			notifyTasksStop: "关闭后跨设备任务会停止，授权会撤销。重新开启后须再次授权各设备。",
			notifyFixedWhat: "唤醒授权会话查信，可能调用模型并消耗额度。",
			fixedHeading: "固定会话",
			fixedNote: "仅此会话的主代理可以收发信件。清空并保存即停用。",
			sessionLabel: "会话",
			sessionUnset: "未授权",
			sessionDraft: "新会话（未保存）",
			sessionDraftEmpty: "已清空",
			sessionClearing: "尚未保存。保存后停用固定会话。",
			sessionActive: "当前生效的会话",
			sessionHint: "会话 UUID 或 /w/…/UUID 链接",
			sessionUnknown: "在本机找不到此会话，请核对 ID。",
			sessionIsWorkspace: "此链接指向工作区，请改用会话链接。",
			sessionNamed: (name: string) => `会话：${name}`,
			invalidSession: "请输入会话 UUID 或会话链接。",
			save: "保存",
			authorizeTitle: (name: string) => `授权“${name}”？`,
			authorizeWarning: "此会话的主代理可以读写全部无主题的信件（包括以前的信件），并处理相关交接。",
			authorizeBody: "读取的信件会发送给它使用的模型。本机已有的旧信不会唤醒它。",
			authorizeReplace: "当前授权的会话将失去权限。",
			authorizeNotify: "新来信提醒保持开启，会唤醒此会话。",
			authorizeAct: "授权",
			clearTitle: "停用固定会话？",
			clearBody: "停用后没有会话可以收发信件，新来信提醒也会关闭。信件会保留。",
			clearAct: "停用",
			topicsOnTitle: "开启按任务分信？",
			topicsOnWarning: "此 Pi 上的全部私人主会话都可以发起任务，并读写各自任务的信件。收到其他设备的新任务时，在本机新建私人会话。",
			topicsOnBody: "读取的信件会发送给会话使用的模型。开启后新来信提醒处于关闭状态，可另行开启。各设备都需要 0.2.0 或更高版本。",
			topicsOnReplace: "当前的固定会话将失去权限，无主题的信件不会转给任务会话。如需恢复，请关闭按任务分信并重新授权该会话。",
			topicsOffTitle: "关闭按任务分信？",
			topicsOffBody: "任务会话将不能收发信件，新来信提醒也会关闭。信件和已指定的会话会保留。如需使用固定会话，须另行授权。",
			topicsOffTasks: "跨设备任务会停止，本机的派发和接收授权会撤销。如需恢复，须在“高级设置”中重新授权各设备。",
			topicsOffAct: "关闭",
			notifyOnTitle: "开启新来信提醒？",
			notifyOnWarning: "新来信和交接进展会唤醒对应会话，可能调用模型并消耗额度。",
			notifyOnBody: "提醒不含信件正文。本机已有的旧信不会唤醒会话，尚未同步到本机的旧信仍可能唤醒。",
			turnOn: "开启",

			unnamedSession: (id: string) => `会话 ${id}`,
			kindMessage: "传话",
			kindHelp: "求助",
			kindHandoff: "交接",
			stateSent: "待回执",
			stateReceived: "已收到",
			stateReplied: "已回复",
			stateDeclined: "已拒绝",
			stateReady: "已就绪",
			stateReleased: "已放行，等待接管",
			stateTaken: "已接手",
			stateReturned: "已退回",
			stateCancelled: "已取消",
			actionReceived: "收到",
			actionReply: "回复",
			actionDecline: "拒绝",
			actionReady: "就绪",
			actionRelease: "移交",
			actionTake: "接手",
			actionReturn: "退回",
			actionCancel: "取消",
			checkAuthorization: "授权",
			checkProgress: "进度",
			checkRevision: "版本",
			checkChanges: "改动",
			checkFiles: "文件",
		},
	},
	"settings",
);
/** web.tsx 只注册这一份译文，因此并入任务设置的文案。 */
export const words = { translations: [...settingsWords.translations, ...taskWords.translations] };

const TRANSPORT_LABELS: Record<Transport, "transportHomes" | "transportGithub" | "transportFolder"> = {
	homes: "transportHomes",
	github: "transportGithub",
	folder: "transportFolder",
};
const KIND_KEYS: Record<Letter["kind"], "kindMessage" | "kindHelp" | "kindHandoff"> = {
	message: "kindMessage",
	help: "kindHelp",
	handoff: "kindHandoff",
};
const STATE_KEYS: Record<
	Letter["state"],
	| "stateSent"
	| "stateReceived"
	| "stateReplied"
	| "stateDeclined"
	| "stateReady"
	| "stateReleased"
	| "stateTaken"
	| "stateReturned"
	| "stateCancelled"
> = {
	sent: "stateSent",
	received: "stateReceived",
	replied: "stateReplied",
	declined: "stateDeclined",
	ready: "stateReady",
	released: "stateReleased",
	taken: "stateTaken",
	returned: "stateReturned",
	cancelled: "stateCancelled",
};
const ACTION_KEYS: Record<
	Step["action"],
	| "actionReceived"
	| "actionReply"
	| "actionDecline"
	| "actionReady"
	| "actionRelease"
	| "actionTake"
	| "actionReturn"
	| "actionCancel"
> = {
	received: "actionReceived",
	reply: "actionReply",
	decline: "actionDecline",
	ready: "actionReady",
	release: "actionRelease",
	take: "actionTake",
	return: "actionReturn",
	cancel: "actionCancel",
};
const CHECKS = [
	["authorization", "checkAuthorization"],
	["progress", "checkProgress"],
	["revision", "checkRevision"],
	["changes", "checkChanges"],
	["files", "checkFiles"],
] as const;

const POLL_MS = 3000;
const HOMES_POLL_MS = 30_000;
const MINUTE_MS = 60_000;
const LAG_WARN_MS = 2 * MINUTE_MS;
const LETTER_LIMIT = 10;
const PREVIEW_LENGTH = 160;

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

type Props = ThingSettingsProps<typeof Inbox>;
type Manage = NonNullable<Props["held"]["can"]["manage"]>;
type Use = Props["held"]["can"]["use"];

export function InboxSettings({ held, readOnly }: Props) {
	const { t } = useMessages(settingsWords);
	const { manage, use } = held.can;
	if (manage === undefined) return <RowNote>{t("ownerOnly")}</RowNote>;
	return <Manager manage={manage} use={use} readOnly={readOnly} />;
}

/** 未初始化或信箱打开失败时没有设备名，此时除读取状态外的调用都会被拒绝。 */
const isOpen = (overview: Overview) => overview.device !== "";

/** 没有任何会话获得过授权。已有固定会话或主题绑定时，改动须在“高级设置”中逐项确认。 */
const isUnused = ({ route, topics }: Overview) =>
	route.topics !== true && route.session === "" && topics.every((topic) => topic.session === "");

/**
 * 设备名单是否可以当作实时状态。名单取自最近一次与服务端的通信，出错或延迟后可能已过时。
 * 本机未显示在线时也无法判断，因为实时连接在首次同步完成后才建立。
 */
const isLive = ({ devices, device, lastSync, status }: Overview, now: number) =>
	status !== "error" && lagOf(lastSync, now).kind === "fresh" && devices?.find((item) => item.device === device)?.online === true;

/** 首次启用确认所依据的设置。已有会话获得授权时为 `undefined`。 */
const startBasis = (overview: Overview) =>
	isUnused(overview) ? JSON.stringify([overview.device, overview.transport ?? ""]) : undefined;
/** 授权确认所依据的设置。 */
const routeBasis = ({ device, transport, route }: Overview) =>
	JSON.stringify([device, transport ?? "", route.topics === true, route.session, route.notify]);
/** 主题绑定确认所依据的设置。 */
const topicBasis = ({ device, transport, route, topics }: Overview, id: string) => {
	const topic = topics.find((item) => item.id === id);
	return JSON.stringify([device, transport ?? "", route.topics === true, topic?.session ?? null, topic?.title ?? null]);
};

type Change = {
	/** 最新设置是否仍与用户确认的内容一致。 */
	readonly still: (latest: Overview) => boolean;
	readonly act: (ctx: Context) => Promise<Overview>;
	/** 与新状态同时生效，清除确认和草稿。 */
	readonly done: () => void;
	/** 设置已改变，撤销确认。 */
	readonly cancel: () => void;
};
/**
 * 唯一的授权写入途径。写入前重新读取状态，与确认时不一致就只更新页面，读取失败也不写入。
 * 同一时间只进行一次写入。返回要显示的失败原因。
 */
type Write = (change: Change) => Promise<string | undefined>;
type Writer = { readonly write: Write; readonly pending: boolean };

type ManagerProps = { readonly manage: Manage; readonly use: Use; readonly readOnly: boolean };

function Manager({ manage, use, readOnly }: ManagerProps) {
	const { t } = useMessages(settingsWords);
	const [overview, setOverview] = useState<Overview>();
	const [letters, setLetters] = useState<readonly Letter[]>();
	const [now, setNow] = useState(() => Date.now());
	const [manualPending, setManualPending] = useState(false);
	const [statusError, setStatusError] = useState<string>();
	const [lettersError, setLettersError] = useState<string>();
	const [starting, setStarting] = useState<string>();
	const [startError, setStartError] = useState<string>();
	const reading = useAction(manage);
	const writing = useAction(manage);
	const busy = useRef(false);
	const locked = useRef(readOnly);
	useEffect(() => {
		locked.current = readOnly;
	}, [readOnly]);
	// 写操作和更新的读取都会推进序号，丢弃早先发出但晚到的状态与信件响应，防止乱序覆盖。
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
		setStatusError(undefined);
		setStartError(undefined);
		setNow(Date.now());
	}, []);
	const { overlap } = reading;
	const refresh = useCallback(
		async (manual = false) => {
			version.current += 1;
			const token = version.current;
			const outdated = () => !alive.current || version.current !== token;
			inFlight.current += 1;
			if (manual) {
				manualFlight.current += 1;
				setManualPending(true);
				setStartError(undefined);
			}
			try {
				const status = await overlap((ctx) => manage.status({}, ctx));
				if (outdated()) return;
				if (status.kind === "failed") return setStatusError(status.error);
				setStatusError(undefined);
				setOverview(status.value);
				setNow(Date.now());
				if (!isOpen(status.value) || use === undefined) return;
				const mail = await overlap((ctx) => use.list({ limit: LETTER_LIMIT }, ctx));
				if (outdated()) return;
				if (mail.kind === "failed") return setLettersError(mail.error);
				setLettersError(undefined);
				setLetters(mail.value.letters);
			} finally {
				inFlight.current -= 1;
				if (manual) {
					manualFlight.current -= 1;
					if (alive.current) setManualPending(manualFlight.current > 0);
				}
			}
		},
		[manage, use, overlap],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const write: Write = async ({ still, act, done, cancel }) => {
		if (busy.current) return undefined;
		busy.current = true;
		// 计入进行中的读取，写入期间不发起定期刷新。
		inFlight.current += 1;
		try {
			const result = await writing.run(async (ctx) => {
				const token = version.current;
				const latest = await manage.status({}, ctx);
				// 读取期间页面已关闭或变为只读，不再写入。
				if (!alive.current || locked.current) return true;
				if (!still(latest)) {
					cancel();
					// 读取期间另有更新的读取时，这份状态可能更旧，改为重新读取。
					if (version.current === token) wrote(latest);
					else void refresh();
					return false;
				}
				const next = await act(ctx);
				done();
				wrote(next);
				return true;
			});
			if (result.kind === "done") return result.value ? undefined : t("changed");
			if (result.kind === "busy") return undefined;
			// 请求可能已经生效但没有收到回应，重新读取实际设置。
			if (alive.current) void refresh();
			return result.error;
		} finally {
			busy.current = false;
			inFlight.current -= 1;
		}
	};
	const writer: Writer = { write, pending: writing.pending };
	const isHomes = overview?.transport === "homes";
	const fastPolling = overview?.status === "syncing";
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
	const opened = overview !== undefined && isOpen(overview) ? overview : undefined;
	const startable = opened === undefined || readOnly ? undefined : startBasis(opened);
	if (starting !== undefined && starting !== startable) {
		setStarting(undefined);
		if (opened !== undefined && !readOnly) setStartError(t("expired"));
	}
	const headline = useHeadline(overview, now, statusError !== undefined);
	return (
		<Stack align="stretch" gap="small">
			<div data-courier-status={overview?.status}>
				<SyncLine
					device={overview?.device || t("thisDevice")}
					status={headline.status}
					when={headline.when}
					tone={headline.tone}
					refreshLabel={t("refresh")}
					onRefresh={() => void refresh(true)}
					disabled={manualPending}
				/>
			</div>
			<ErrorLine text={statusError} />
			<ErrorLine text={overview?.problem || undefined} />
			{overview?.status === "disabled" ? <RowNote>{t("setup")}</RowNote> : null}
			{opened === undefined ? null : (
				<div className={styles.folds}>
					{startable === undefined ? null : (
						<Start
							asking={starting !== undefined}
							manage={manage}
							onAsk={(next) => {
								setStarting(next ? startable : undefined);
								setStartError(undefined);
							}}
							onFailed={setStartError}
							still={(latest) => startBasis(latest) === startable}
							writer={writer}
						/>
					)}
					<ErrorLine text={startError} />
					{use === undefined ? null : <Letters error={lettersError} letters={letters} topics={opened.topics} />}
					<Topics manage={manage} overview={opened} readOnly={readOnly} writer={writer} />
					<Sync
						live={statusError === undefined && isLive(opened, now)}
						manage={manage}
						now={now}
						overview={opened}
						readOnly={readOnly}
						refresh={refresh}
						writing={writing.pending}
					/>
					<Access manage={manage} overview={opened} readOnly={readOnly} writer={writer} />
				</div>
			)}
		</Stack>
	);
}

type Headline = Pick<ComponentProps<typeof SyncLine>, "status" | "when" | "tone">;

/** 顶部状态行的内容。`status: "error"` 也可能来自提醒失败或内容被拒，因此不写成断网，原因由 `problem` 说明。 */
function useHeadline(overview: Overview | undefined, now: number, failed: boolean): Headline {
	const { t } = useMessages(settingsWords);
	if (failed) return { tone: "error", status: t("readFailed"), when: "" };
	if (overview === undefined) return { tone: "muted", status: t("loading"), when: "" };
	if (overview.status === "disabled") return { tone: "muted", status: t("disabled"), when: "" };
	if (!isOpen(overview)) return { tone: "error", status: t("closed"), when: "" };
	const isHomes = overview.transport === "homes";
	const lag = lagOf(overview.lastSync, now);
	const synced = () => {
		if (lag.kind === "none") return t("never");
		// 旧模式的页面不定期刷新，显示相对时间会逐渐失准。
		if (!isHomes) return t("syncedAt", overview.lastSync);
		if (lag.unit === "underMinute") return t("syncedNow");
		return t(lag.unit === "minute" ? "syncedMinutes" : lag.unit === "hour" ? "syncedHours" : "syncedDays", lag.value);
	};
	const when = overview.pending === 0 ? synced() : `${synced()} · ${t("backlog", overview.pending)}`;
	if (overview.status === "syncing") return { tone: "busy", status: t("syncing"), when };
	const failing = overview.status === "error";
	if (!isHomes) return failing ? { tone: "error", status: t("attention"), when } : { tone: "good", status: t("ready"), when };
	if (failing) return { tone: "warning", status: t("homesAttention"), when };
	if (lag.kind === "delayed") return { tone: "warning", status: t("homesDelayed"), when };
	return isLive(overview, now)
		? { tone: "good", status: t("homesOnline"), when }
		: { tone: "muted", status: t("homesUnknown"), when };
}

type StartProps = {
	readonly manage: Manage;
	readonly writer: Writer;
	readonly asking: boolean;
	readonly onAsk: (next: boolean) => void;
	readonly still: Change["still"];
	/** 启用后或设置改变后此入口会消失，失败原因由上级显示。 */
	readonly onFailed: (error: string | undefined) => void;
};

function Start({ manage, writer, asking, onAsk, still, onFailed }: StartProps) {
	const { t } = useMessages(settingsWords);
	const close = () => onAsk(false);
	const enable = async () => {
		onFailed(undefined);
		const error = await writer.write({
			still,
			act: (ctx) => manage.route({ topics: true, session: "", notify: true }, ctx),
			done: close,
			cancel: close,
		});
		if (error !== undefined) onFailed(error);
	};
	return (
		<>
			<RowList>
				<ActionRow
					Icon={InboxIcon}
					data={{ "data-homes-enable": "" }}
					disabled={writer.pending}
					label={t("start")}
					onChoose={() => onAsk(!asking)}
				/>
			</RowList>
			{asking ? (
				<Ask
					data={{ "data-courier-start-confirm": "" }}
					title={t("startTitle")}
					text={(["startAccess", "startSessions", "startWake", "startOld", "startVersion"] as const).map((key) => (
						<span className={styles.point} key={key}>
							{t(key)}
						</span>
					))}
					confirmFirst
					confirmLabel={t("startAct")}
					cancelLabel={t("cancel")}
					disabled={writer.pending}
					onConfirm={() => void enable()}
					onCancel={close}
				/>
			) : null}
		</>
	);
}

type SyncProps = {
	readonly overview: Overview;
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly refresh: () => Promise<void>;
	readonly now: number;
	/** 是否正在写入授权设置。 */
	readonly writing: boolean;
	/** 设备名单是否可以当作实时状态。 */
	readonly live: boolean;
};

function Sync({ overview, manage, readOnly, refresh, writing, now, live }: SyncProps) {
	const { t } = useMessages(settingsWords);
	const syncing = useAction(manage);
	const [open, setOpen] = useState(false);
	const { devices, peers, pending, transport } = overview;
	const isHomes = transport === "homes";
	const lag = lagOf(overview.lastSync, now);
	const sync = async () => {
		// 同步的响应可能早于同时提交的设置，因此不直接显示，改为重新读取状态。
		const done = await syncing.run((ctx) => manage.sync({}, ctx));
		if (done.kind === "done") await refresh();
	};
	return (
		<Fold
			id="sync"
			title={t("syncHeading")}
			summary={
				devices !== undefined && live ? t("devicesOnline", devices.filter((item) => item.online).length, devices.length) : undefined
			}
			open={open}
			onChange={setOpen}
		>
			<RowList>
				{transport === undefined ? null : (
					<ValueRow
						data={{ "data-courier-transport": transport }}
						label={t("transportLabel")}
						value={t(TRANSPORT_LABELS[transport])}
					/>
				)}
				<ValueRow label={t("device")} value={overview.device} />
				<ValueRow
					data={{ "data-courier-peers": "" }}
					label={t("peers")}
					description={peers.length === 0 ? undefined : <span className={styles.wrap}>{peers.join(t("listSep"))}</span>}
					value={peers.length === 0 ? t("none") : t("peerCount", peers.length)}
				/>
				<ValueRow
					data={{ "data-courier-queue": String(pending) }}
					label={t(isHomes ? "queue" : "pending")}
					description={isHomes && pending > 0 ? t("queuePendingNote") : undefined}
					value={pending === 0 ? t("none") : t("count", pending)}
				/>
				<ValueRow
					data={isHomes ? { "data-courier-sync-lag": lag.kind } : undefined}
					Icon={isHomes && lag.kind === "delayed" ? WarningIcon : undefined}
					label={t("lastSync")}
					value={overview.lastSync === 0 ? t("never") : t("at", overview.lastSync)}
				/>
				{readOnly ? null : (
					<ActionRow
						Icon={RefreshIcon}
						data={{ "data-courier-sync": "" }}
						disabled={overview.status === "syncing" || syncing.pending || writing}
						label={t("sync")}
						onChoose={() => void sync()}
					/>
				)}
			</RowList>
			<ErrorLine text={syncing.error} />
			{readOnly ? null : <RowNote>{t("syncNote")}</RowNote>}
			{isHomes || devices !== undefined ? <Devices devices={devices ?? []} live={live} ownDevice={overview.device} /> : null}
		</Fold>
	);
}

type DevicesProps = { readonly devices: readonly DevicePresence[]; readonly ownDevice: string; readonly live: boolean };

function Devices({ devices, ownDevice, live }: DevicesProps) {
	const { t } = useMessages(settingsWords);
	if (devices.length === 0) return <RowNote data={{ "data-courier-devices": "empty" }}>{t("noDevices")}</RowNote>;
	return (
		<>
			<RowHeading>{t("devicesHeading")}</RowHeading>
			<RowList data={{ "data-courier-devices": "" }}>
				{devices.map((item) => {
					const seen = item.lastSeen === 0 ? t("neverSeen") : t("lastSeenAt", item.lastSeen);
					return (
						<ValueRow
							key={item.device}
							data={{ "data-courier-device-item": item.device, "data-online": String(item.online) }}
							label={<span className={styles.wrap}>{item.device}</span>}
							description={item.device === ownDevice ? `${t("thisDevice")} · ${seen}` : seen}
							value={t(live ? (item.online ? "online" : "offline") : "unknown")}
						/>
					);
				})}
			</RowList>
		</>
	);
}

type AccessProps = {
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly overview: Overview;
	readonly writer: Writer;
};

type AccessAsk = {
	readonly kind: "topicsOn" | "topicsOff" | "notifyOn" | "authorize" | "clear";
	readonly session: string;
	/** 提出时的授权设置。设置改变后，确认的内容不再成立。 */
	readonly basis: string;
};

function Access({ manage, readOnly, overview, writer }: AccessProps) {
	const { t } = useMessages(settingsWords);
	const { route } = overview;
	const { pending } = writer;
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<string>();
	const [problem, setProblem] = useState<string>();
	const [asked, setAsked] = useState<AccessAsk>();
	const [failure, setFailure] = useState<string>();
	const topicsMode = route.topics === true;
	const homes = overview.transport === "homes";
	const basis = routeBasis(overview);
	const input = draft ?? route.session;
	const session = sessionOf(input);
	// 草稿与已生效的会话不同时，两者分开显示。
	const edited = !readOnly && draft !== undefined && (draft.trim() === "" ? route.session !== "" : session !== route.session);
	const lookup = [...new Set([session, route.session])].filter((id) => id !== undefined && id !== "") as WorkspaceId[];
	const names = useTargetNames({ workspaces: !open || topicsMode ? [] : lookup });
	const active = {
		description: route.session === "" ? undefined : <span className={styles.wrap}>{route.session}</span>,
		value: (
			<span className={styles.wrap} dir="auto">
				{route.session === ""
					? t("sessionUnset")
					: names.workspaces.get(route.session as WorkspaceId)?.name || t("unnamedSession", route.session.slice(0, 8))}
			</span>
		),
	};
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	if (asked !== undefined && (readOnly || !open || asked.basis !== basis || (asked.kind === "authorize" && isWorkspace))) {
		setAsked(undefined);
		if (!readOnly && asked.basis !== basis) setFailure(t("expired"));
	}
	const describe = () => {
		if (edited && input.trim() === "") return t("sessionClearing");
		if (session === undefined || names.loading) return t("sessionHint");
		if (target === undefined) return t("sessionUnknown");
		return isWorkspace ? t("sessionIsWorkspace") : t("sessionNamed", target.name || session);
	};
	const write = async (next: Route, done: () => void) => {
		setFailure(undefined);
		const error = await writer.write({
			still: (latest) => routeBasis(latest) === basis,
			act: (ctx) => manage.route(next, ctx),
			done: () => {
				setAsked(undefined);
				done();
			},
			cancel: () => setAsked(undefined),
		});
		if (error !== undefined) setFailure(error);
	};
	const confirm = (next: Route) =>
		void write(next, () => {
			setDraft(undefined);
			setProblem(undefined);
		});
	const ask = (kind: AccessAsk["kind"], target = "") => {
		setProblem(undefined);
		setFailure(undefined);
		setAsked({ kind, session: target, basis });
	};
	const save = () => {
		if (readOnly || pending || draft === undefined) return;
		if (draft.trim() === "") return route.session === "" ? setDraft(undefined) : ask("clear");
		if (session === undefined) return setProblem(t("invalidSession"));
		if (isWorkspace) return setProblem(t("sessionIsWorkspace"));
		if (session === route.session) return setDraft(undefined);
		ask("authorize", session);
	};
	const toggleNotify = (next: boolean) => {
		if (pending) return;
		if (next) return ask("notifyOn");
		void write({ topics: topicsMode, session: topicsMode ? "" : route.session, notify: false }, () => {});
	};
	const confirming = {
		cancelLabel: t("cancel"),
		disabled: pending,
		onCancel: () => setAsked(undefined),
	};
	const mode = topicsMode ? t("accessTopics") : route.session === "" ? t("accessNone") : t("accessFixed");
	const authorized = topicsMode || route.session !== "";
	return (
		<Fold
			id="advanced"
			title={t("advancedHeading")}
			summary={authorized ? `${mode} · ${t(route.notify ? "notifyOn" : "notifyOff")}` : mode}
			open={open}
			onChange={setOpen}
		>
			<RowList>
				<SwitchRow
					data={{ "data-courier-topics": "" }}
					checked={topicsMode}
					disabled={pending}
					label={t("topicsLabel")}
					description={t("topicsWhat")}
					onChange={readOnly ? undefined : (next) => ask(next ? "topicsOn" : "topicsOff")}
				/>
			</RowList>
			{asked?.kind === "topicsOn" ? (
				<Ask
					{...confirming}
					data={{ "data-courier-topics-confirm": "on" }}
					title={t("topicsOnTitle")}
					text={
						<>
							<span className={styles.point}>{t("topicsOnWarning")}</span>
							<span className={styles.point}>{t("topicsOnBody")}</span>
							{route.session === "" ? null : <span className={styles.point}>{t("topicsOnReplace")}</span>}
						</>
					}
					confirmLabel={t("turnOn")}
					onConfirm={() => confirm({ topics: true, session: "", notify: false })}
				/>
			) : asked?.kind === "topicsOff" ? (
				<Ask
					{...confirming}
					danger
					data={{ "data-courier-topics-confirm": "off" }}
					title={t("topicsOffTitle")}
					text={
						<>
							<span className={styles.point}>{t("topicsOffBody")}</span>
							{homes ? <span className={styles.point}>{t("topicsOffTasks")}</span> : null}
						</>
					}
					confirmLabel={t("topicsOffAct")}
					onConfirm={() => confirm({ topics: false, session: "", notify: false })}
				/>
			) : null}
			{topicsMode ? null : (
				<>
					<RowHeading>{t("fixedHeading")}</RowHeading>
					<RowNote>{t("fixedNote")}</RowNote>
					<RowList>
						{readOnly ? (
							<ValueRow data={{ "data-courier-session": "" }} label={t("sessionLabel")} {...active} />
						) : (
							<InputRow
								data={{ "data-courier-session": "" }}
								label={t(edited ? "sessionDraft" : "sessionLabel")}
								description={describe()}
								placeholder={t(edited ? "sessionDraftEmpty" : "sessionUnset")}
								value={input}
								onChange={(value) => {
									// 已确认的写入完成后会清空草稿，期间不接受输入。
									if (pending) return;
									setFailure(undefined);
									setDraft(value);
									setProblem(undefined);
									setAsked(undefined);
								}}
								onSubmit={save}
							/>
						)}
						{open && edited ? (
							<ValueRow data={{ "data-courier-session-active": route.session }} label={t("sessionActive")} {...active} />
						) : null}
					</RowList>
					<ErrorLine text={problem} />
					{readOnly ? null : (
						<Stack align="end">
							<Button
								data-courier-save=""
								disabled={input.trim() === route.session}
								hierarchy="secondary"
								pending={pending}
								onClick={save}
							>
								{t("save")}
							</Button>
						</Stack>
					)}
					{asked?.kind === "authorize" ? (
						<Ask
							{...confirming}
							data={{ "data-courier-session-confirm": "authorize" }}
							title={t("authorizeTitle", target?.name || asked.session)}
							text={
								<>
									<span className={styles.point}>{t("authorizeWarning")}</span>
									<span className={styles.point}>{t("authorizeBody")}</span>
									{route.session === "" ? null : <span className={styles.point}>{t("authorizeReplace")}</span>}
									{route.notify ? <span className={styles.point}>{t("authorizeNotify")}</span> : null}
								</>
							}
							confirmLabel={t("authorizeAct")}
							onConfirm={() => confirm({ topics: false, session: asked.session, notify: route.notify })}
						/>
					) : asked?.kind === "clear" ? (
						<Ask
							{...confirming}
							danger
							data={{ "data-courier-session-confirm": "clear" }}
							title={t("clearTitle")}
							text={t("clearBody")}
							confirmLabel={t("clearAct")}
							onConfirm={() => confirm({ topics: false, session: "", notify: false })}
						/>
					) : null}
				</>
			)}
			<RowList>
				<SwitchRow
					data={{ "data-courier-notify": "" }}
					checked={route.notify}
					disabled={pending || !authorized}
					label={t("notifyLabel")}
					description={
						topicsMode && homes ? (
							<>
								<span className={styles.point}>{t("notifyTopicsWhat")}</span>
								<span className={styles.point}>{t("notifyTasksStop")}</span>
							</>
						) : (
							t(topicsMode ? "notifyTopicsWhat" : "notifyFixedWhat")
						)
					}
					onChange={readOnly ? undefined : toggleNotify}
				/>
			</RowList>
			{asked?.kind === "notifyOn" ? (
				<Ask
					{...confirming}
					data={{ "data-courier-notify-confirm": "" }}
					title={t("notifyOnTitle")}
					text={
						<>
							<span className={styles.point}>{t("notifyOnWarning")}</span>
							<span className={styles.point}>{t("notifyOnBody")}</span>
						</>
					}
					confirmLabel={t("turnOn")}
					onConfirm={() => confirm({ topics: topicsMode, session: topicsMode ? "" : route.session, notify: true })}
				/>
			) : null}
			<ErrorLine text={failure} />
			<TaskSettings manage={manage} overview={overview} readOnly={readOnly} shown={open} />
		</Fold>
	);
}

/** 主题 ID 的简短形式“设备 · 编号开头”，用来区分同名任务。 */
function shortTopic(id: string): string {
	const at = id.lastIndexOf("/");
	return at < 0 ? id.slice(0, 8) : `${id.slice(0, at)} · ${id.slice(at + 1, at + 9)}`;
}

/** 与其他主题重名的标题。 */
function repeated(topics: readonly Pick<Topic, "title">[]): ReadonlySet<string> {
	const seen = new Set<string>();
	const twice = new Set<string>();
	for (const { title } of topics) (seen.has(title) ? twice : seen).add(title);
	return twice;
}

type TopicsProps = {
	readonly overview: Overview;
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly writer: Writer;
};

function Topics({ overview, manage, readOnly, writer }: TopicsProps) {
	const { t } = useMessages(settingsWords);
	const { topics } = overview;
	const active = overview.route.topics === true;
	const [open, setOpen] = useState(false);
	const nameOf = useSessionNames(open ? topics.map((topic) => topic.session) : []);
	const twice = repeated(topics);
	const unbound = topics.filter((topic) => topic.session === "").length;
	const summary =
		!active && topics.length === 0
			? t("topicsLater")
			: [
					topics.length === 0 ? t("none") : t("topicsCount", topics.length),
					active ? (unbound === 0 ? "" : t("topicsUnbound", unbound)) : t("topicsOff"),
				]
					.filter(Boolean)
					.join(" · ");
	const note = active
		? topics.length === 0
			? "topicsEmptyNote"
			: "topicsActiveNote"
		: topics.length === 0
			? "topicsLaterNote"
			: "topicsInactiveNote";
	return (
		<Fold id="topics" title={t("topicsHeading")} summary={summary} open={open} onChange={setOpen}>
			<RowNote>{t(note)}</RowNote>
			{topics.length === 0 ? null : (
				<ul className={styles.items} data-courier-topic-list="">
					{topics.map((topic) => (
						<TopicItem
							key={topic.id}
							editable={active && !readOnly}
							readOnly={readOnly}
							overview={overview}
							manage={manage}
							meta={[
								topic.session === "" ? t("unbound") : nameOf(topic.session),
								twice.has(topic.title) ? shortTopic(topic.id) : "",
							]
								.filter(Boolean)
								.join(" · ")}
							shown={open}
							topic={topic}
							writer={writer}
						/>
					))}
				</ul>
			)}
		</Fold>
	);
}

type TopicItemProps = {
	readonly topic: Topic;
	readonly overview: Overview;
	readonly meta: string;
	readonly editable: boolean;
	readonly readOnly: boolean;
	/** 所在的折叠区是否展开。 */
	readonly shown: boolean;
	readonly manage: Manage;
	readonly writer: Writer;
};

/** 一个主题及其详情。草稿保存在这里，收起详情后仍保留。 */
function TopicItem({ topic, overview, meta, editable, readOnly, shown, manage, writer }: TopicItemProps) {
	const { t } = useMessages(settingsWords);
	const { topics } = overview;
	const { pending } = writer;
	const [open, setOpen] = useState(false);
	const [input, setInput] = useState("");
	const [problem, setProblem] = useState<string>();
	const [asked, setAsked] = useState<{ readonly session: string; readonly basis: string }>();
	const [failure, setFailure] = useState<string>();
	const session = sessionOf(input);
	const lookup = open && shown && session !== undefined ? [session as WorkspaceId] : [];
	const names = useTargetNames({ workspaces: lookup });
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	const conflict = session === undefined ? undefined : topics.find((item) => item.session === session && item.id !== topic.id);
	const basis = topicBasis(overview, topic.id);
	// 收起、失去权限、主题改绑或目标会话不再可选时，确认的内容不再成立。
	if (
		asked !== undefined &&
		(!editable || !shown || !open || asked.basis !== basis || isWorkspace || conflict !== undefined || session === topic.session)
	) {
		setAsked(undefined);
		if (!readOnly && (asked.basis !== basis || conflict !== undefined)) setFailure(t("expired"));
	}
	const describe = () => {
		if (session === undefined || names.loading) return t("sessionHint");
		if (conflict !== undefined) return t("topicConflict", conflict.title);
		if (target === undefined) return t("sessionUnknown");
		return isWorkspace ? t("sessionIsWorkspace") : t("sessionNamed", target.name || session);
	};
	const save = () => {
		if (!editable || pending) return;
		if (session === undefined) return setProblem(t("invalidSession"));
		if (isWorkspace) return setProblem(t("sessionIsWorkspace"));
		if (session === topic.session) return setProblem(t("topicAlreadyBound"));
		if (conflict !== undefined) return setProblem(t("topicConflictError", conflict.title));
		setProblem(undefined);
		setFailure(undefined);
		setAsked({ session, basis });
	};
	const link = async (next: string) => {
		setFailure(undefined);
		const error = await writer.write({
			still: (latest) =>
				topicBasis(latest, topic.id) === basis && latest.topics.every((item) => item.id === topic.id || item.session !== next),
			act: (ctx) => manage.link({ topic: topic.id, session: next }, ctx),
			done: () => {
				setAsked(undefined);
				setInput("");
				setOpen(false);
			},
			cancel: () => setAsked(undefined),
		});
		if (error !== undefined) setFailure(error);
	};
	const rebinding = topic.session !== "";
	const actionLabel = t(rebinding ? "rebindAct" : "bindAct");
	return (
		<Collapsible.Root className={styles.item} open={open} onOpenChange={setOpen} render={<li />}>
			<Collapsible.Trigger className={styles.trigger} data-courier-topic={topic.id}>
				{rebinding ? null : <WarningIcon className={styles.mark} />}
				<span className={styles.summary}>
					<span className={styles.title} dir="auto">
						{topic.title}
					</span>
					<span className={styles.meta} dir="auto">
						{meta}
					</span>
				</span>
				<ExpandMoreIcon className={styles.chevron} />
			</Collapsible.Trigger>
			<Collapsible.Panel className={styles.detail}>
				<RowList>
					<ValueRow label={t("topicIdLabel")} description={<span className={styles.wrap}>{topic.id}</span>} />
					{rebinding ? (
						<ValueRow label={t("sessionIdLabel")} description={<span className={styles.wrap}>{topic.session}</span>} />
					) : null}
					{editable ? (
						<InputRow
							data={{ "data-courier-topic-session": "" }}
							label={t(rebinding ? "rebindInputLabel" : "bindInputLabel")}
							description={describe()}
							placeholder={t("topicSessionPlaceholder")}
							value={input}
							onChange={(value) => {
								if (pending) return;
								setFailure(undefined);
								setInput(value);
								setProblem(undefined);
								setAsked(undefined);
							}}
							onSubmit={save}
						/>
					) : null}
				</RowList>
				<ErrorLine text={problem} />
				{editable ? (
					<Stack align="end">
						<Button
							data-courier-topic-save=""
							disabled={input.trim() === "" || session === topic.session}
							hierarchy="secondary"
							pending={pending}
							onClick={save}
						>
							{actionLabel}
						</Button>
					</Stack>
				) : null}
				{asked === undefined ? null : (
					<Ask
						data={{ "data-courier-topic-confirm": "" }}
						title={t(rebinding ? "rebindTitle" : "bindTitle", target?.name || asked.session)}
						text={
							<>
								<span className={styles.point}>{t("bindWarning", topic.title)}</span>
								<span className={styles.point}>{t("bindBody")}</span>
								{rebinding ? <span className={styles.point}>{t("bindReplace")}</span> : null}
							</>
						}
						confirmLabel={actionLabel}
						cancelLabel={t("cancel")}
						disabled={pending}
						onConfirm={() => void link(asked.session)}
						onCancel={() => setAsked(undefined)}
					/>
				)}
				<ErrorLine text={failure} />
			</Collapsible.Panel>
		</Collapsible.Root>
	);
}

type LettersProps = {
	readonly letters: readonly Letter[] | undefined;
	readonly topics: readonly Topic[];
	readonly error: string | undefined;
};

function Letters({ letters, topics, error }: LettersProps) {
	const { t } = useMessages(settingsWords);
	const [open, setOpen] = useState(false);
	const byTopic = new Map(topics.map((topic) => [topic.id, topic]));
	const grouped = new Map<string, Letter[]>();
	for (const letter of letters ?? []) {
		const key = letter.topic ?? "";
		const list = grouped.get(key);
		if (list === undefined) grouped.set(key, [letter]);
		else list.push(letter);
	}
	const groups = [...grouped].map(([id, items]) => ({
		id,
		items,
		session: byTopic.get(id)?.session ?? "",
		title: id === "" ? t("legacyGroup") : byTopic.get(id)?.title || items.find((item) => item.title)?.title || shortTopic(id),
	}));
	const nameOf = useSessionNames(open ? groups.map((group) => group.session) : []);
	const twice = repeated(groups);
	const summary =
		error !== undefined
			? t("lettersFailed")
			: letters === undefined
				? undefined
				: letters.length === 0
					? t("lettersNone")
					: t("lettersCount", letters.length);
	// 全部是无主题的信件时不分组。
	const plain = groups.length === 1 && groups[0]?.id === "";
	return (
		<Fold id="letters" title={t("lettersHeading")} summary={summary} open={open} onChange={setOpen}>
			<ErrorLine text={error} />
			{letters === undefined ? (
				error === undefined ? (
					<RowNote>{t("loading")}</RowNote>
				) : null
			) : (
				<>
					<RowNote>{letters.length === 0 ? t("lettersEmpty") : t("lettersNote", LETTER_LIMIT)}</RowNote>
					{letters.length === 0 ? null : (
						<div className={styles.groups} data-courier-letters="">
							{groups.map(({ id, items, session, title }) => (
								<section data-courier-letter-topic={id} key={id}>
									{plain ? null : (
										<div className={styles.groupHead}>
											<span className={styles.title} dir="auto">
												{title}
											</span>
											<span className={styles.meta} dir="auto">
												{[
													id === "" ? "" : session === "" ? t("unbound") : nameOf(session),
													t("letterCount", items.length),
													id !== "" && twice.has(title) ? shortTopic(id) : "",
												]
													.filter(Boolean)
													.join(" · ")}
											</span>
										</div>
									)}
									<ul className={styles.items}>
										{items.map((letter) => (
											<LetterItem key={letter.id} letter={letter} />
										))}
									</ul>
								</section>
							))}
						</div>
					)}
				</>
			)}
		</Fold>
	);
}

/** 按 ID 取会话名。在本机找不到名称时显示 ID 的开头。 */
function useSessionNames(sessions: readonly string[]): (session: string) => string {
	const { t } = useMessages(settingsWords);
	const unique = [...new Set(sessions.filter((session) => session !== ""))] as WorkspaceId[];
	const names = useTargetNames({ workspaces: unique });
	return (session) => names.workspaces.get(session as WorkspaceId)?.name || t("unnamedSession", session.slice(0, 8));
}

/** 信件来自其他设备，按纯文本显示，不解析 Markdown、链接或 HTML。 */
function LetterItem({ letter }: { readonly letter: Letter }) {
	const { t } = useMessages(settingsWords);
	return (
		<Collapsible.Root className={styles.item} data-courier-letter={letter.id} render={<li />}>
			<Collapsible.Trigger className={styles.trigger}>
				<span className={styles.summary}>
					<span className={styles.meta}>
						{t(KIND_KEYS[letter.kind])} · {letter.from} → {letter.to} · {t(STATE_KEYS[letter.state])} · {t("at", letter.at)}
					</span>
					<span className={styles.preview} dir="auto">
						{letter.text.slice(0, PREVIEW_LENGTH)}
					</span>
				</span>
				<ExpandMoreIcon className={styles.chevron} />
			</Collapsible.Trigger>
			<Collapsible.Panel className={styles.detail}>
				<Body checklist={letter.checklist} text={letter.text} />
				{letter.steps.map((step, index) => (
					// 步骤只追加，没有自己的 ID，位置即标识。
					<div className={styles.step} key={index}>
						<span className={styles.meta}>
							{t(ACTION_KEYS[step.action])} · {step.from} · {t("at", step.at)}
						</span>
						<Body checklist={step.checklist} text={step.text} />
					</div>
				))}
				<div className={styles.meta}>
					{letter.topic === undefined ? null : (
						<div>
							{t("topicIdLabel")} · {letter.topic}
						</div>
					)}
					<div>
						{t("letterIdLabel")} · {letter.id}
					</div>
				</div>
			</Collapsible.Panel>
		</Collapsible.Root>
	);
}

function Body({ text, checklist }: Pick<Step, "text" | "checklist">) {
	const { t } = useMessages(settingsWords);
	return (
		<>
			{text === "" ? null : (
				<p className={styles.text} dir="auto">
					{text}
				</p>
			)}
			{checklist === undefined ? null : (
				<dl className={styles.checklist}>
					{CHECKS.map(([key, labelKey]) => (
						<div key={key}>
							<dt>{t(labelKey)}</dt>
							<dd dir="auto">{checklist[key]}</dd>
						</div>
					))}
				</dl>
			)}
		</>
	);
}
