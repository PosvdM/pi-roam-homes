import { Button, Collapsible, Stack } from "@earendil-works/elanor-react";
import { formatNumber, formatTime, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ConfirmSheet,
	ErrorLine,
	ExpandMoreIcon,
	InputRow,
	RowHeading,
	RowList,
	RowNote,
	SheetFrame,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
	useSheet,
	useTargetNames,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import type { DevicePresence, Inbox, Letter, Overview, Route, Step, Topic, Transport } from "./contract.ts";
import { courier } from "./plugin.ts";
import styles from "./web.module.css";

const WHEN: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/** 设置界面的文案。命名空间与 contract.ts 的 messages 分开，避免重复注册。 */
export const words = courier.messages(
	{
		en: {
			ownerOnly: "Only the owner can manage the mailbox.",
			loading: "Loading…",
			statusLabel: "Status",
			disabled: "Not set up",
			ready: "Ready",
			syncing: "Syncing",
			error: "Needs attention",
			setup: "Follow the README to set up the mailbox, then restart Pi Roam.",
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
			peers: "Trusted devices",
			none: "None",
			peerCount: (count: number) => formatNumber(count),
			listSep: ", ",
			pending: "Waiting to sync",
			count: (count: number) => formatNumber(count),
			queue: "Offline queue",
			queueEmpty: "Empty",
			queueCount: (count: number) => `${formatNumber(count)}`,
			queuePendingNote: "Queued locally; sent automatically on reconnect.",
			queueEmptyNote: "All local changes sent.",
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
			accessTopicsHeading: "Mailbox access",
			accessFixedHeading: "Authorized session",
			topicsLabel: "Per-task sessions",
			topicsWhat:
				"Each task topic uses its own local session, restricted to that topic's mail. Applies to a single-user Pi (including sessions with inherited access); turn off to use one fixed mailbox session.",
			notifyLabel: "New-mail alerts",
			notifyTopicsWhat:
				"Wakes the topic's session on new mail or handoff updates without message text (may invoke the model and use quota). Existing mail will not wake sessions.",
			notifyFixedWhat:
				"Wakes the authorized session to check the mailbox on new mail without message text (may invoke the model and use quota). Existing mail will not wake sessions.",
			fixedNote: "Only this session's main agent can read and send mail. Clear and save to disable.",
			sessionLabel: "Session",
			sessionUnset: "Not authorized",
			sessionHint: "Session UUID or /w/…/UUID link",
			sessionUnknown: "This session was not found on this Pi. Check the ID.",
			sessionIsWorkspace: "This link points to a workspace. Use a session link instead.",
			sessionNamed: (name: string) => `Session: ${name}`,
			invalidSession: "Enter a session UUID or a session link.",
			save: "Save",
			authorizeTitle: (name: string) => `Authorize “${name}”?`,
			authorizeWarning: "Warning: this session's main agent will be able to read and send all mail and handle task handoffs.",
			authorizeBody: "Mail read by it is sent to its model; only authorize a session you trust. Existing mail will not wake it.",
			authorizeReplace: " The previously authorized session will lose access.",
			authorizeAct: "Authorize",
			topicsConfirmTitle: "Enable per-task sessions?",
			topicsConfirmWarning:
				"Warning: every eligible main session will be able to start tasks with automatic access to its topic, and incoming new topics may create local sessions automatically.",
			topicsConfirmBody:
				"Applies to a single-user Pi (including sessions with inherited access). Mail read by a session is sent to its model; new-mail alerts stay off by default, and existing mail will not wake sessions.",
			topicsConfirmReplace: " The current fixed mailbox session will be disabled.",
			notifyConfirmTitle: "Enable new-mail alerts?",
			notifyConfirmWarning:
				"New mail or handoff updates will automatically wake the target session, which may invoke its model and use quota.",
			notifyConfirmBody:
				"Alerts only ask the session to check mail without including message text. Existing mail on this device will not wake sessions.",
			enable: "Enable",
			topicsHeading: "Task topics",
			topicsInactiveNote: "Per-task sessions are off. Turn them on to assign or rebind sessions for topics.",
			topicsEmptyNote: "No topics yet. Topics appear here automatically after sending or receiving per-task mail.",
			topicsActiveNote:
				"Each topic binds to one local session (single-user Pi, including sessions with inherited access). Open a topic to assign or rebind its session.",
			bound: "Bound",
			unbound: "Unbound",
			topicIdLabel: "Topic ID",
			currentSessionLabel: "Current session",
			topicRebindNote:
				"Applies to a single-user Pi (including sessions with inherited access). Rebinding revokes the previous session's access, and existing mail will not wake the new session.",
			rebindInputLabel: "Change session",
			bindInputLabel: "Assign session",
			topicSessionPlaceholder: "Session UUID or link",
			topicConflict: (name: string) => `Already bound to topic “${name}”.`,
			topicAlreadyBound: "This topic is already bound to that session.",
			topicConflictError: (name: string) => `This session is already bound to topic “${name}” and cannot be bound to another.`,
			rebindAct: "Rebind",
			bindAct: "Bind",
			topicConfirmTitle: (act: string, name: string) => `${act} to “${name}”?`,
			topicConfirmWarning: (topicName: string) =>
				`Warning: this session's main agent will be able to read and send mail for topic “${topicName}” and handle its handoffs.`,
			topicConfirmBody:
				"Applies to a single-user Pi (including sessions with inherited access). Mail read by it is sent to its model; existing mail will not wake this session.",
			topicConfirmReplace: " The previous session will lose access to this topic.",
			lettersHeading: "Recent mail",
			lettersEmpty: "No mail yet.",
			lettersGroupedNote: (limit: number, target: string) =>
				`Showing up to ${formatNumber(limit)} newest letters, grouped by task topic. Sending and handoffs are handled by the ${target}'s main agent.`,
			lettersPlainNote: (limit: number, target: string) =>
				`Showing up to ${formatNumber(limit)} newest letters. Sending and handoffs are handled by the ${target}'s main agent.`,
			targetTopicSession: "topic session",
			targetFixedSession: "authorized session",
			legacyGroup: "No topic (legacy mode)",
			letterCount: (count: number) => `${formatNumber(count)}`,
			topicGroupMeta: (session: string, count: number, topicId: string) => `${session} · ${formatNumber(count)} · ${topicId}`,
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
			ownerOnly: "仅 owner 可以管理信箱。",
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
			peers: "受信设备",
			none: "无",
			peerCount: (count: number) => `${formatNumber(count)} 台`,
			listSep: "、",
			pending: "待同步",
			count: (count: number) => formatNumber(count),
			queue: "离线队列",
			queueEmpty: "已清空",
			queueCount: (count: number) => `${formatNumber(count)} 条`,
			queuePendingNote: "暂存本机，恢复连接后自动补发",
			queueEmptyNote: "本机改动已全部发出",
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
			accessTopicsHeading: "收发权限",
			accessFixedHeading: "授权会话",
			topicsLabel: "按任务分信",
			topicsWhat:
				"每个任务主题对应一个本机会话，仅可收发本主题信件。适用于仅自己使用的单人实例（含默认继承权限的会话）；关闭后改用单一授权会话。",
			notifyLabel: "新来信提醒",
			notifyTopicsWhat: "收到新来信或交接进展时唤醒对应主题会话（不含正文，可能唤醒模型并消耗额度）。本机已有旧信不会触发唤醒。",
			notifyFixedWhat: "只提醒授权会话检查信箱（不含正文，可能唤醒模型并消耗额度）。本机已有旧信不会触发唤醒。",
			fixedNote: "仅此会话的主代理可以收发信件。清空并保存即停用。",
			sessionLabel: "会话",
			sessionUnset: "未授权",
			sessionHint: "会话 UUID 或 /w/…/UUID 链接",
			sessionUnknown: "在本机找不到此会话，请核对 ID。",
			sessionIsWorkspace: "此链接指向工作区，请改用会话链接。",
			sessionNamed: (name: string) => `会话：${name}`,
			invalidSession: "请输入会话 UUID 或会话链接。",
			save: "保存",
			authorizeTitle: (name: string) => `授权“${name}”？`,
			authorizeWarning: "警告：此会话的主代理将可以读写所有信件，并处理任务交接。",
			authorizeBody: "读取的信件会发送给它使用的模型，请仅授权给信任的会话；本机已有旧信不会触发唤醒。",
			authorizeReplace: "原授权会话将失去权限。",
			authorizeAct: "授权",
			topicsConfirmTitle: "开启按任务分信？",
			topicsConfirmWarning:
				"警告：开启后，所有符合条件的主会话均可发起任务并自动拥有本主题收发权限，无须手动绑定；收到新主题来信时可能在本机自动创建会话。",
			topicsConfirmBody:
				"适用于仅自己使用的单人实例（含默认继承权限的会话）。读取的信件会发送给会话使用的模型；新来信提醒默认关闭，本机已有旧信不会唤醒会话。",
			topicsConfirmReplace: "当前的单一授权会话将停用。",
			notifyConfirmTitle: "开启新来信提醒？",
			notifyConfirmWarning: "收到新来信或交接进展时将自动唤醒对应会话，可能触发模型调用并消耗额度。",
			notifyConfirmBody: "提醒仅通知检查信箱，不含信件正文；本机已有旧信不会触发唤醒。",
			enable: "开启",
			topicsHeading: "任务主题",
			topicsInactiveNote: "当前未开启按任务分信，开启后可指定或更换主题绑定的会话。",
			topicsEmptyNote: "暂无主题。收到或发出新主题信件后会自动出现在这里。",
			topicsActiveNote: "每个主题只能绑定一个本机会话（仅自己使用的单人实例，含默认继承权限的会话）。点击主题可指定或更换会话。",
			bound: "已绑定",
			unbound: "未绑定",
			topicIdLabel: "主题 ID",
			currentSessionLabel: "当前会话",
			topicRebindNote: "仅适用于单人实例（含默认继承权限的会话）。换绑后原会话失去本主题读写权限，本机已有旧信不会唤醒新会话。",
			rebindInputLabel: "更换会话",
			bindInputLabel: "指定会话",
			topicSessionPlaceholder: "会话 UUID 或链接",
			topicConflict: (name: string) => `此会话已绑定到主题“${name}”`,
			topicAlreadyBound: "该主题已绑定到此会话。",
			topicConflictError: (name: string) => `此会话已绑定到主题“${name}”，不能绑定不同主题。`,
			rebindAct: "换绑",
			bindAct: "绑定",
			topicConfirmTitle: (act: string, name: string) => `${act}到“${name}”？`,
			topicConfirmWarning: (topicName: string) => `警告：此会话的主代理将可以读写主题“${topicName}”的信件，并处理相关交接。`,
			topicConfirmBody:
				"仅适用于单人实例（含默认继承权限的会话）。读取的信件会发送给它使用的模型，请仅绑定信任的会话；本机已有旧信不会唤醒该会话。",
			topicConfirmReplace: "原绑定会话将失去本主题的读写权限。",
			lettersHeading: "最近来往信件",
			lettersEmpty: "暂无信件。",
			lettersGroupedNote: (limit: number, target: string) =>
				`最多显示最新 ${formatNumber(limit)} 封，按任务主题分组。发信和处理交接由${target}的主代理完成。`,
			lettersPlainNote: (limit: number, target: string) =>
				`最多显示最新 ${formatNumber(limit)} 封。发信和处理交接由${target}的主代理完成。`,
			targetTopicSession: "对应主题会话",
			targetFixedSession: "授权会话",
			legacyGroup: "未分主题（旧模式）",
			letterCount: (count: number) => `${formatNumber(count)} 封`,
			topicGroupMeta: (session: string, count: number, topicId: string) => `${session} · ${formatNumber(count)} 封 · ${topicId}`,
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
	const { t } = useMessages(words);
	const { manage, use } = held.can;
	if (manage === undefined) return <RowNote>{t("ownerOnly")}</RowNote>;
	return <Manager manage={manage} use={use} readOnly={readOnly} />;
}

/** 未初始化或信箱打开失败时没有设备名，此时除读取状态外的调用都会被拒绝。 */
const isOpen = (overview: Overview) => overview.device !== "";

type ManagerProps = { readonly manage: Manage; readonly use: Use; readonly readOnly: boolean };

function Manager({ manage, use, readOnly }: ManagerProps) {
	const { t } = useMessages(words);
	const [overview, setOverview] = useState<Overview>();
	const [letters, setLetters] = useState<readonly Letter[]>();
	const [now, setNow] = useState(() => Date.now());
	const [manualPending, setManualPending] = useState(false);
	const reading = useAction(manage);
	const syncing = useAction(manage);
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
					if (!isOpen(next) || use === undefined) return;
					const mail = await use.list({ limit: LETTER_LIMIT }, ctx);
					if (!alive.current || version.current !== token) return;
					setLetters(mail.letters);
				});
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
	const sync = async () => {
		const done = await syncing.run(async (ctx) => wrote(await manage.sync({}, ctx)));
		if (done.kind === "done") await refresh(false);
	};

	const enabled = overview !== undefined && isOpen(overview);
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
			{overview === undefined && reading.error === undefined ? <RowNote>{t("loading")}</RowNote> : null}
			{overview === undefined ? null : (
				<>
					<RowList>
						<ValueRow data={{ "data-courier-status": overview.status }} label={t("statusLabel")} value={t(overview.status)} />
						{overview.transport === undefined ? null : (
							<ValueRow
								data={{ "data-courier-transport": overview.transport }}
								label={t("transportLabel")}
								description={isHomes ? homesNote : undefined}
								value={t(TRANSPORT_LABELS[overview.transport])}
							/>
						)}
						<ValueRow label={t("device")} value={overview.device || t("noDevice")} />
						<ValueRow
							data={{ "data-courier-peers": "" }}
							label={t("peers")}
							description={overview.peers.join(t("listSep")) || undefined}
							value={overview.peers.length === 0 ? t("none") : t("peerCount", overview.peers.length)}
						/>
						{isHomes ? (
							<ValueRow
								data={{ "data-courier-queue": String(overview.pending) }}
								Icon={overview.pending > 0 && (overview.status === "error" || lag.kind === "delayed") ? WarningIcon : undefined}
								label={t("queue")}
								description={t(overview.pending > 0 ? "queuePendingNote" : "queueEmptyNote")}
								value={overview.pending === 0 ? t("queueEmpty") : t("queueCount", overview.pending)}
							/>
						) : (
							<ValueRow label={t("pending")} value={t("count", overview.pending)} />
						)}
						<ValueRow
							data={isHomes ? { "data-courier-sync-lag": lag.kind } : undefined}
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
					{overview.status === "disabled" ? <RowNote>{t("setup")}</RowNote> : null}
				</>
			)}
			<Stack direction="row" gap="small" wrap="wrap">
				<Button data-courier-refresh="" hierarchy="secondary" pending={manualPending} onClick={() => void refresh(true)}>
					{t("refresh")}
				</Button>
				{enabled && !readOnly ? (
					<Button
						data-courier-sync=""
						hierarchy="secondary"
						disabled={overview.status === "syncing"}
						pending={syncing.pending}
						onClick={() => void sync()}
					>
						{t("sync")}
					</Button>
				) : null}
			</Stack>
			<ErrorLine text={syncing.error ?? reading.error} />
			{showDevices ? <Devices devices={overview.devices ?? []} ownDevice={overview.device} /> : null}
			{enabled ? <Access manage={manage} readOnly={readOnly} route={overview.route} wrote={wrote} /> : null}
			{enabled && (overview.route.topics === true || overview.topics.length > 0) ? (
				<Topics
					active={overview.route.topics === true}
					manage={manage}
					readOnly={readOnly}
					topics={overview.topics}
					wrote={wrote}
				/>
			) : null}
			{enabled && letters !== undefined ? (
				<Letters letters={letters} topics={overview.topics} topicsMode={overview.route.topics === true} />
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
				<RowNote data={{ "data-courier-devices": "empty" }}>{t("noDevices")}</RowNote>
			) : (
				<>
					<RowNote>{t("devicesSummary", onlineCount, devices.length)}</RowNote>
					<RowList data={{ "data-courier-devices": "" }}>
						{devices.map((item) => (
							<ValueRow
								key={item.device}
								data={{ "data-courier-device-item": item.device, "data-online": String(item.online) }}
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

type AccessProps = {
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly route: Route;
	readonly wrote: (next: Overview) => void;
};

function Access({ manage, readOnly, route, wrote }: AccessProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const [draft, setDraft] = useState<string>();
	const [problem, setProblem] = useState<string>();
	const [askedSession, setAskedSession] = useState<string>();
	const [askingTopics, setAskingTopics] = useState(false);
	const [askingNotify, setAskingNotify] = useState(false);
	const topicsMode = route.topics === true;
	const input = draft ?? route.session;
	const session = sessionOf(input);
	const names = useTargetNames({ workspaces: topicsMode || session === undefined ? [] : [session as WorkspaceId] });
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	const describe = () => {
		if (session === undefined || names.loading) return t("sessionHint");
		if (target === undefined) return t("sessionUnknown");
		return isWorkspace ? t("sessionIsWorkspace") : t("sessionNamed", target.name || session);
	};
	const write = (next: Route) =>
		action.run(async (ctx) => {
			wrote(await manage.route(next, ctx));
			setDraft(undefined);
			setProblem(undefined);
		});
	const save = () => {
		if (readOnly || action.pending || draft === undefined) return;
		if (draft.trim() === "") return void write({ topics: false, session: "", notify: false });
		if (session === undefined) return setProblem(t("invalidSession"));
		if (isWorkspace) return setProblem(t("sessionIsWorkspace"));
		if (session === route.session) return setDraft(undefined);
		setAskedSession(session);
	};
	const toggleTopics = (next: boolean) => {
		if (action.pending) return;
		setProblem(undefined);
		if (next) return setAskingTopics(true);
		void write({ topics: false, session: "", notify: false });
	};
	const toggleNotify = (next: boolean) => {
		if (action.pending) return;
		setProblem(undefined);
		if (next) return setAskingNotify(true);
		void action.run(async (ctx) =>
			wrote(await manage.route({ topics: topicsMode, session: topicsMode ? "" : route.session, notify: false }, ctx)),
		);
	};
	const notifySwitch = (
		<SwitchRow
			data={{ "data-courier-notify": "" }}
			checked={route.notify}
			disabled={action.pending || (!topicsMode && route.session === "")}
			label={t("notifyLabel")}
			description={t(topicsMode ? "notifyTopicsWhat" : "notifyFixedWhat")}
			onChange={readOnly ? undefined : toggleNotify}
		/>
	);
	return (
		<>
			<RowHeading>{t(topicsMode ? "accessTopicsHeading" : "accessFixedHeading")}</RowHeading>
			<RowList>
				<SwitchRow
					data={{ "data-courier-topics": "" }}
					checked={topicsMode}
					disabled={action.pending}
					label={t("topicsLabel")}
					description={t("topicsWhat")}
					onChange={readOnly ? undefined : toggleTopics}
				/>
				{topicsMode ? notifySwitch : null}
			</RowList>
			{topicsMode ? (
				<ErrorLine text={action.error} />
			) : (
				<>
					<RowNote>{t("fixedNote")}</RowNote>
					<RowList>
						{readOnly ? (
							<ValueRow
								label={t("sessionLabel")}
								description={route.session ? describe() : undefined}
								value={route.session || t("sessionUnset")}
							/>
						) : (
							<InputRow
								data={{ "data-courier-session": "" }}
								label={t("sessionLabel")}
								description={describe()}
								placeholder={t("sessionUnset")}
								value={input}
								onChange={(value) => {
									setDraft(value);
									setProblem(undefined);
								}}
								onSubmit={save}
							/>
						)}
					</RowList>
					<ErrorLine text={problem ?? action.error} />
					{readOnly ? null : (
						<Stack align="end">
							<Button
								data-courier-save=""
								disabled={input.trim() === route.session}
								hierarchy="secondary"
								pending={action.pending}
								onClick={save}
							>
								{t("save")}
							</Button>
						</Stack>
					)}
					<RowList>{notifySwitch}</RowList>
				</>
			)}
			{askedSession === undefined ? null : (
				<ConfirmSheet
					title={t("authorizeTitle", target?.name || askedSession)}
					text={
						<>
							<strong>{t("authorizeWarning")}</strong> {t("authorizeBody")}
							{route.session === "" ? null : t("authorizeReplace")}
						</>
					}
					act={t("authorizeAct")}
					data={{ "data-courier-confirm": "" }}
					onConfirm={async (ctx) => {
						wrote(await manage.route({ topics: false, session: askedSession, notify: route.notify }, ctx));
						setDraft(undefined);
					}}
					onClose={() => setAskedSession(undefined)}
				/>
			)}
			{askingTopics ? (
				<ConfirmSheet
					title={t("topicsConfirmTitle")}
					text={
						<>
							<strong>{t("topicsConfirmWarning")}</strong> {t("topicsConfirmBody")}
							{route.session === "" ? null : t("topicsConfirmReplace")}
						</>
					}
					act={t("enable")}
					data={{ "data-courier-confirm": "", "data-courier-topics-confirm": "" }}
					onConfirm={async (ctx) => {
						wrote(await manage.route({ topics: true, session: "", notify: false }, ctx));
						setDraft(undefined);
						setProblem(undefined);
					}}
					onClose={() => setAskingTopics(false)}
				/>
			) : null}
			{askingNotify ? (
				<ConfirmSheet
					title={t("notifyConfirmTitle")}
					text={
						<>
							<strong>{t("notifyConfirmWarning")}</strong> {t("notifyConfirmBody")}
						</>
					}
					act={t("enable")}
					data={{ "data-courier-confirm": "", "data-courier-notify-confirm": "" }}
					onConfirm={async (ctx) => {
						wrote(await manage.route({ topics: topicsMode, session: topicsMode ? "" : route.session, notify: true }, ctx));
					}}
					onClose={() => setAskingNotify(false)}
				/>
			) : null}
		</>
	);
}

const TOPIC_SHEET = "topic";

type TopicsProps = {
	readonly active: boolean;
	readonly topics: readonly Topic[];
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly wrote: (next: Overview) => void;
};

function Topics({ active, topics, manage, readOnly, wrote }: TopicsProps) {
	const { t } = useMessages(words);
	const nameOf = useSessionNames(topics.map((topic) => topic.session));
	const sheet = useSheet();
	const [pickedId, setPickedId] = useState<string>();
	const picked = topics.find((topic) => topic.id === pickedId);
	return (
		<>
			<RowHeading>{t("topicsHeading")}</RowHeading>
			<RowNote>{t(!active ? "topicsInactiveNote" : topics.length === 0 ? "topicsEmptyNote" : "topicsActiveNote")}</RowNote>
			{topics.length === 0 ? null : (
				<RowList data={{ "data-courier-topic-list": "" }}>
					{topics.map((topic) => {
						const title = topic.title || topic.id;
						const bound = topic.session !== "";
						return (
							<ValueRow
								key={topic.id}
								data={{ "data-courier-topic": topic.id }}
								label={
									<span className={styles.wrap} dir="auto">
										{title}
									</span>
								}
								description={
									<span className={styles.wrap} dir="auto">
										{bound ? `${nameOf(topic.session)} · ${topic.id}` : topic.id}
									</span>
								}
								value={t(bound ? "bound" : "unbound")}
								onChoose={
									readOnly || !active
										? undefined
										: () => {
												setPickedId(topic.id);
												sheet.open(TOPIC_SHEET);
											}
								}
							/>
						);
					})}
				</RowList>
			)}
			{active && picked !== undefined && sheet.isOpen(TOPIC_SHEET) ? (
				<SheetFrame title={picked.title || picked.id} onClose={sheet.close}>
					<TopicEditor key={picked.id} manage={manage} topic={picked} topics={topics} wrote={wrote} onClose={sheet.close} />
				</SheetFrame>
			) : null}
		</>
	);
}

type TopicEditorProps = {
	readonly topic: Topic;
	readonly topics: readonly Topic[];
	readonly manage: Manage;
	readonly wrote: (next: Overview) => void;
	readonly onClose: () => void;
};

function TopicEditor({ topic, topics, manage, wrote, onClose }: TopicEditorProps) {
	const { t } = useMessages(words);
	const [input, setInput] = useState("");
	const [problem, setProblem] = useState<string>();
	const [asked, setAsked] = useState<string>();
	const linked = useRef(false);
	const session = sessionOf(input);
	const lookup = [topic.session, session].filter((id): id is string => id !== undefined && id !== "");
	const names = useTargetNames({ workspaces: [...new Set(lookup)] as WorkspaceId[] });
	const current = topic.session === "" ? undefined : names.workspaces.get(topic.session as WorkspaceId);
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	const conflict = session === undefined ? undefined : topics.find((item) => item.session === session && item.id !== topic.id);
	const describe = () => {
		if (session === undefined || names.loading) return t("sessionHint");
		if (conflict !== undefined) return t("topicConflict", conflict.title || conflict.id);
		if (target === undefined) return t("sessionUnknown");
		return isWorkspace ? t("sessionIsWorkspace") : t("sessionNamed", target.name || session);
	};
	const save = () => {
		if (input.trim() === "" || session === undefined) return setProblem(t("invalidSession"));
		if (isWorkspace) return setProblem(t("sessionIsWorkspace"));
		if (session === topic.session) return setProblem(t("topicAlreadyBound"));
		if (conflict !== undefined) return setProblem(t("topicConflictError", conflict.title || conflict.id));
		setProblem(undefined);
		setAsked(session);
	};
	const rebinding = topic.session !== "";
	const actionLabel = t(rebinding ? "rebindAct" : "bindAct");
	return (
		<Stack align="stretch" gap="small">
			<RowList>
				<ValueRow label={t("topicIdLabel")} description={<span className={styles.wrap}>{topic.id}</span>} />
				<ValueRow
					label={t("currentSessionLabel")}
					description={topic.session === "" ? undefined : <span className={styles.wrap}>{topic.session}</span>}
					value={topic.session === "" ? t("unbound") : current?.name || t("unnamedSession", topic.session.slice(0, 8))}
				/>
			</RowList>
			<RowNote>{t("topicRebindNote")}</RowNote>
			<RowList>
				<InputRow
					data={{ "data-courier-topic-session": "" }}
					label={t(rebinding ? "rebindInputLabel" : "bindInputLabel")}
					description={describe()}
					placeholder={t("topicSessionPlaceholder")}
					value={input}
					onChange={(value) => {
						setInput(value);
						setProblem(undefined);
					}}
					onSubmit={save}
				/>
			</RowList>
			<ErrorLine text={problem} />
			<Stack align="end">
				<Button
					data-courier-topic-save=""
					disabled={input.trim() === "" || session === topic.session}
					hierarchy="secondary"
					onClick={save}
				>
					{actionLabel}
				</Button>
			</Stack>
			{asked === undefined ? null : (
				<ConfirmSheet
					title={t("topicConfirmTitle", actionLabel, target?.name || asked)}
					text={
						<>
							<strong>{t("topicConfirmWarning", topic.title || topic.id)}</strong> {t("topicConfirmBody")}
							{rebinding ? t("topicConfirmReplace") : null}
						</>
					}
					act={actionLabel}
					data={{ "data-courier-confirm": "", "data-courier-topic-confirm": "" }}
					onConfirm={async (ctx) => {
						const next = await manage.link({ topic: topic.id, session: asked }, ctx);
						linked.current = true;
						wrote(next);
						setInput("");
					}}
					onClose={() => {
						setAsked(undefined);
						if (linked.current) onClose();
					}}
				/>
			)}
		</Stack>
	);
}

type LettersProps = {
	readonly letters: readonly Letter[];
	readonly topics: readonly Topic[];
	readonly topicsMode: boolean;
};

function Letters({ letters, topics, topicsMode }: LettersProps) {
	const { t } = useMessages(words);
	const hasTopics = letters.some((letter) => letter.topic !== undefined);
	const nameOf = useSessionNames(hasTopics ? topics.map((topic) => topic.session) : []);
	const byTopic = new Map(topics.map((topic) => [topic.id, topic]));
	const grouped = new Map<string, Letter[]>();
	if (hasTopics) {
		for (const letter of letters) {
			const key = letter.topic ?? "";
			const list = grouped.get(key);
			if (list === undefined) grouped.set(key, [letter]);
			else list.push(letter);
		}
	}
	const targetLabel = t(topicsMode ? "targetTopicSession" : "targetFixedSession");
	return (
		<>
			<RowHeading>{t("lettersHeading")}</RowHeading>
			<RowNote>
				{letters.length === 0
					? t("lettersEmpty")
					: t(hasTopics ? "lettersGroupedNote" : "lettersPlainNote", LETTER_LIMIT, targetLabel)}
			</RowNote>
			{letters.length === 0 ? null : hasTopics ? (
				<div className={styles.groups} data-courier-letters="">
					{[...grouped.entries()].map(([topicId, items]) => {
						const topic = topicId === "" ? undefined : byTopic.get(topicId);
						const title = topicId === "" ? t("legacyGroup") : topic?.title || items.find((item) => item.title)?.title || topicId;
						const meta =
							topicId === ""
								? t("letterCount", items.length)
								: t(
										"topicGroupMeta",
										topic === undefined || topic.session === "" ? t("unbound") : nameOf(topic.session),
										items.length,
										topicId,
									);
						return (
							<section className={styles.group} data-courier-letter-topic={topicId} key={topicId}>
								<div className={styles.groupHead}>
									<span className={styles.groupTitle} dir="auto">
										{title}
									</span>
									<span className={styles.groupMeta} dir="auto">
										{meta}
									</span>
								</div>
								<ul className={styles.letters}>
									{items.map((letter) => (
										<LetterItem key={letter.id} letter={letter} />
									))}
								</ul>
							</section>
						);
					})}
				</div>
			) : (
				<ul className={styles.letters} data-courier-letters="">
					{letters.map((letter) => (
						<LetterItem key={letter.id} letter={letter} />
					))}
				</ul>
			)}
		</>
	);
}

/** 按 ID 取会话名。在本机找不到名称时显示 ID 的开头。 */
function useSessionNames(sessions: readonly string[]): (session: string) => string {
	const { t } = useMessages(words);
	const unique = [...new Set(sessions.filter((session) => session !== ""))] as WorkspaceId[];
	const names = useTargetNames({ workspaces: unique });
	return (session) => names.workspaces.get(session as WorkspaceId)?.name || t("unnamedSession", session.slice(0, 8));
}

/** 信件来自其他设备，按纯文本显示，不解析 Markdown、链接或 HTML。 */
function LetterItem({ letter }: { readonly letter: Letter }) {
	const { t } = useMessages(words);
	return (
		<Collapsible.Root className={styles.letter} data-courier-letter={letter.id} render={<li />}>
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
			</Collapsible.Panel>
		</Collapsible.Root>
	);
}

function Body({ text, checklist }: Pick<Step, "text" | "checklist">) {
	const { t } = useMessages(words);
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
