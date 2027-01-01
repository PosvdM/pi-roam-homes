import { FileCard } from "@earendil-works/elanor-react";
import { checkValue, formatTime, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	type Held,
	InboxIcon,
	PageConnection,
	SmartToyIcon,
	useAction,
	useHeld,
	useMessages,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import type { EntryRendererProps, ToolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useState } from "react";
import styles from "./cards.module.css";
import { type CardRef, Cards, type CardView, cardRef } from "./cards-contract.ts";
import type { Step } from "./contract.ts";
import { courier } from "./plugin.ts";
import { WorkRound } from "./work-contract.ts";

export const cardWords = courier.messages(
	{
		en: {
			send: "Send mail",
			respond: "Respond to mail",
			spawn: "Dispatch a task",
			followup: "Follow up",
			stop: "Request a stop",
			pending: "Courier update queued",
			loading: "Loading Courier update…",
			offline: "Reconnecting to Pi Roam…",
			unavailable: "Courier update unavailable",
			unlinked: "This record has no link to the letter, so its contents can’t be shown here.",
			more: "Show more",
			less: "Show less",
			task: "Remote task",
			queued: "Queued",
			sent: "Sent",
			running: "Running",
			result: "Result",
			question: "Question",
			failed: "Failed",
			stopped: "Stopped",
			refused: "Refused",
			stopping: "Stopping",
			expired: "Expired",
			dispatch: "Task",
			message: "Message",
			help: "Help request",
			handoff: "Handoff",
			pendingReceipt: "Pending receipt",
			received: "Received",
			replied: "Replied",
			declined: "Declined",
			ready: "Ready",
			released: "Awaiting takeover",
			taken: "Taken",
			returned: "Returned",
			cancelled: "Cancelled",
			reply: "Reply",
			decline: "Declined",
			release: "Released",
			take: "Taken",
			return: "Returned",
			cancel: "Cancelled",
			authorization: "Authorization",
			progress: "Progress",
			revision: "Revision",
			changes: "Changes",
			files: "Files",
		},
		"zh-Hans": {
			send: "发送信件",
			respond: "处理信件",
			spawn: "派发任务",
			followup: "追问",
			stop: "请求停止",
			pending: "信使消息排队中",
			loading: "正在读取信使消息…",
			offline: "正在重新连接 Pi Roam…",
			unavailable: "无法查看这条信使消息",
			unlinked: "这条记录没有关联信件，无法在这里显示正文。",
			more: "展开全文",
			less: "收起",
			task: "跨设备任务",
			queued: "已排队",
			sent: "已发出",
			running: "执行中",
			result: "执行结果",
			question: "提问",
			failed: "执行失败",
			stopped: "已停止",
			refused: "已拒绝",
			stopping: "正在停止",
			expired: "已过期",
			dispatch: "派发",
			message: "传话",
			help: "求助",
			handoff: "交接",
			pendingReceipt: "待回执",
			received: "已收到",
			replied: "已回复",
			declined: "已拒绝",
			ready: "已就绪",
			released: "已放行，等待接管",
			taken: "已接手",
			returned: "已退回",
			cancelled: "已取消",
			reply: "回信",
			decline: "拒绝",
			release: "放行",
			take: "接手",
			return: "退回",
			cancel: "取消",
			authorization: "授权范围",
			progress: "进度",
			revision: "版本",
			changes: "改动",
			files: "文件",
		},
	},
	"cards",
);

export const cardTools = ["send", "respond", "spawn", "followup", "stop"] as const;

export function courierTool(action: (typeof cardTools)[number]): ToolCard {
	const kind = action === "send" || action === "respond" ? "mail" : "task";
	return {
		standalone: true,
		describe: () => ({ kind: kind === "task" ? "agent" : "tool", verb: cardWords.message(action) }),
		input: () => null,
		detail: () => null,
		callDetail: () => null,
		item: ({ call }) => {
			// 直接调用保留 details，已完成的脚本只保留 subject。两者都不能用请求参数或输出替代。
			// 旧版收发工具只供脚本调用。宿主用 null 表示已结束的脚本调用没有保留引用，不提供工具版本。
			if (kind === "mail" && call.subject === null && call.details === undefined) return <Notice state="unlinked" />;
			const ref = cardRef(call.subject === undefined ? call.details : call.subject);
			return ref?.kind === kind ? <Card session={call.session} target={ref} /> : <Notice state="unavailable" />;
		},
	};
}

export function DeliveryBody({ entry, session, committed }: EntryRendererProps<CardRef>) {
	const ref = cardRef(entry.data);
	if (!ref) return <Notice state="unavailable" />;
	if (!committed) return <Notice state="pending" />;
	return <Card session={session} target={ref} />;
}

/** 宿主已将 drawn 解包为 entry.data。旧条目还存有正文，只取两个编号，授权和原文都以会话查询为准。 */
export function WorkBody({ entry, session, committed }: EntryRendererProps<{ task: string; round: string }>) {
	const task = entry.data?.task;
	const round = entry.data?.round;
	if (checkValue(WorkRound, { task, round })) return <Notice state="unavailable" />;
	if (!committed) return <Notice state="pending" />;
	return <Card session={session} target={{ kind: "task", id: task }} round={round} />;
}

function Notice({ state }: { state: "unavailable" | "unlinked" | "offline" | "loading" | "pending" }) {
	const { t } = useMessages(cardWords);
	return (
		<span className={styles.meta} data-courier-card={state}>
			{t(state)}
		</span>
	);
}

type CardTarget = { target: CardRef; round?: string | undefined };

function Card({ session, target, round }: CardTarget & { session: SessionId }) {
	const connection = useRegistry(PageConnection);
	const hold = useHeld(Cards, { session }, []);
	// 断线时 hold 仍可能是上一次的 ready。卸载旧内容，等重连后重新校验权限。
	if (connection !== "connected") return <Notice state="offline" />;
	if (hold.kind !== "ready") return <Notice state={hold.kind === "loading" ? "loading" : "unavailable"} />;
	return <ReadCard key={JSON.stringify([session, target.kind, target.id, round])} held={hold.held} target={target} round={round} />;
}

const REFRESH_MS = 3000;
const TIMEOUT_MS = 5000;

function ReadCard({ held, target: { id, kind }, round }: CardTarget & { held: Held<typeof Cards> }) {
	const { overlap } = useAction(held);
	const [snapshot, setSnapshot] = useState<{ held: Held<typeof Cards>; view: CardView | null }>();
	const view = snapshot?.held === held ? snapshot.view : undefined;
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let active: AbortController | undefined;
		const refresh = async () => {
			const request = new AbortController();
			active = request;
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
			const result = await overlap((ctx) => held.plain.get({ kind, id }, withAbortSignal(signal, ctx)));
			if (request.signal.aborted) return;
			const next = !signal.aborted && result.kind === "done" ? result.value : null;
			const matches = next?.kind === kind && (next.kind === "mail" ? next.letter.id : next.task.id) === id;
			setSnapshot({ held, view: matches ? next : null });
			timer = setTimeout(refresh, REFRESH_MS);
		};
		const stop = () => {
			clearTimeout(timer);
			active?.abort();
		};
		const changed = () => {
			stop();
			if (document.visibilityState === "visible") void refresh();
			else setSnapshot(undefined);
		};
		document.addEventListener("visibilitychange", changed);
		changed();
		return () => {
			stop();
			document.removeEventListener("visibilitychange", changed);
		};
	}, [held, kind, id, overlap]);
	if (!view) return <Notice state={view === null ? "unavailable" : "loading"} />;
	if (round === undefined) return <History view={view} />;
	// 执行对话里一轮只对应一条请求。找不到或编号有歧义时不拿其他轮次的内容代替。
	if (view.kind !== "task") return <Notice state="unavailable" />;
	const events = view.task.events.filter((event) => event.id === round);
	const request = events[0];
	if (events.length !== 1 || !request || (request.kind !== "dispatch" && request.kind !== "followup"))
		return <Notice state="unavailable" />;
	return <History view={{ kind: "task", task: { ...view.task, events } }} />;
}

function History({ view }: { view: CardView }) {
	const { t } = useMessages(cardWords);
	const item = view.kind === "task" ? view.task : view.letter;
	const status = view.kind === "mail" && view.letter.state === "sent" ? "pendingReceipt" : item.state;
	return (
		<FileCard.Root data-courier-card={view.kind} data-state={item.state}>
			<FileCard.Icon>{view.kind === "task" ? <SmartToyIcon /> : <InboxIcon />}</FileCard.Icon>
			<FileCard.Title>{t(view.kind === "task" ? "task" : view.letter.kind)}</FileCard.Title>
			<FileCard.Description>{t(status)}</FileCard.Description>
			<FileCard.Media showMoreLabel={t("more")} showLessLabel={t("less")}>
				<div className={styles.history}>
					{item.title ? <strong dir="auto">{item.title}</strong> : null}
					<div className={styles.meta}>
						<bdi>{item.from}</bdi> → <bdi>{item.to}</bdi>
					</div>
					{/* 按记录顺序倒排，不比较不同设备的时钟。长文折叠时仍能看到最新回复。 */}
					{view.kind === "task" ? (
						view.task.events.toReversed().map((event) => <EventLine key={event.id} label={t(event.kind)} event={event} />)
					) : (
						<>
							{view.letter.steps.toReversed().map((step) => (
								<EventLine key={step.action} label={t(step.action)} event={step} />
							))}
							<EventLine label={t(view.letter.kind)} event={view.letter} />
						</>
					)}
				</div>
			</FileCard.Media>
		</FileCard.Root>
	);
}

const CHECKS = ["authorization", "progress", "revision", "changes", "files"] as const;

function EventLine({ label, event }: { label: string; event: Omit<Step, "action"> }) {
	const { t } = useMessages(cardWords);
	const { from, at, text, checklist } = event;
	return (
		<div className={styles.event}>
			<div className={styles.meta}>
				{label} · <bdi>{from}</bdi>
				{Number.isFinite(new Date(at).getTime()) ? ` · ${formatTime(at, { dateStyle: "medium", timeStyle: "short" })}` : null}
			</div>
			{text ? (
				<p className={styles.body} data-courier-body="" dir="auto">
					{text}
				</p>
			) : null}
			{checklist ? (
				<dl className={styles.checklist}>
					{CHECKS.map((field) => (
						<div key={field}>
							<dt>{t(field)}</dt>
							<dd className={styles.body} dir="auto">
								{checklist[field]}
							</dd>
						</div>
					))}
				</dl>
			) : null}
		</div>
	);
}
