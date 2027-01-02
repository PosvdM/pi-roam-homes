import { Button, Collapsible, FileCard } from "@earendil-works/elanor-react";
import { checkValue, formatTime, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	ExpandMoreIcon,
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
import { useEffect, useRef, useState } from "react";
import styles from "./cards.module.css";
import { CancelHandoff, type CardRef, Cards, type CardView, cardRef } from "./cards-contract.ts";
import type { Letter, Step } from "./contract.ts";
import { courier } from "./plugin.ts";
import { Ask } from "./task-settings.tsx";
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
			started: "Handoff requested",
			handoffUpdate: "Handoff update",
			original: "Handoff text",
			checklist: "Checklist",
			details: "View details",
			cancelHandoff: "Cancel handoff",
			cancelTitle: (peer: string) => `Cancel this handoff to “${peer}”?`,
			cancelWarning:
				"The other device won’t take over if Homes confirms the cancellation. Until then, don’t resume work. This does not change future permissions.",
			keepHandoff: "Keep handoff",
			cancelPending: "Cancellation awaiting confirmation from Homes. Don’t resume work yet.",
			cancelFailed: "Cancellation not confirmed. Check the latest handoff status before trying again.",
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
			started: "发起交接",
			handoffUpdate: "交接进度更新",
			original: "交接原文",
			checklist: "核对清单",
			details: "查看详情",
			cancelHandoff: "取消交接",
			cancelTitle: (peer: string) => `取消向“${peer}”的这次交接？`,
			cancelWarning: "Homes 确认取消后，对方不能接手这次交接。确认前请勿恢复工作。此操作不改变以后的交接授权。",
			keepHandoff: "保留交接",
			cancelPending: "取消请求正等待 Homes 确认，请勿恢复工作。",
			cancelFailed: "未能确认取消结果，请核对最新交接状态后再试。",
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

export const cardTools = ["send", "handoff", "respond", "spawn", "followup", "stop"] as const;

export function courierTool(action: (typeof cardTools)[number]): ToolCard {
	const kind = action === "send" || action === "handoff" || action === "respond" ? "mail" : "task";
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
			return ref?.kind === kind ? (
				<Card
					session={call.session}
					target={ref}
					response={action === "respond"}
					initiator={action === "handoff" ? call.session : undefined}
				/>
			) : (
				<Notice state="unavailable" />
			);
		},
	};
}

export function DeliveryBody({ entry, session, committed }: EntryRendererProps<CardRef>) {
	const ref = cardRef(entry.data);
	if (!ref) return <Notice state="unavailable" />;
	if (!committed) return <Notice state="pending" />;
	if ("update" in ref) return <Notice state="handoffUpdate" />;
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

function Notice({ state }: { state: "handoffUpdate" | "unavailable" | "unlinked" | "offline" | "loading" | "pending" }) {
	const { t } = useMessages(cardWords);
	return (
		<span className={styles.meta} data-courier-card={state}>
			{t(state)}
		</span>
	);
}

type CardTarget = { target: CardRef; initiator?: SessionId | undefined; response?: boolean; round?: string | undefined };

function Card({ session, target, round, initiator, response = false }: CardTarget & { session: SessionId }) {
	const connection = useRegistry(PageConnection);
	const hold = useHeld(Cards, { session }, []);
	// 断线时 hold 仍可能是上一次的 ready。卸载旧内容，等重连后重新校验权限。
	if (connection !== "connected") return <Notice state="offline" />;
	if (hold.kind !== "ready") return <Notice state={hold.kind === "loading" ? "loading" : "unavailable"} />;
	return (
		<ReadCard
			key={JSON.stringify([session, target.kind, target.id, round])}
			response={response}
			initiator={initiator}
			held={hold.held}
			target={target}
			round={round}
		/>
	);
}

const REFRESH_MS = 3000;
const TIMEOUT_MS = 5000;

function ReadCard({ held, target: { id, kind }, round, response, initiator }: CardTarget & { held: Held<typeof Cards> }) {
	const { overlap } = useAction(held);
	const [snapshot, setSnapshot] = useState<{ held: Held<typeof Cards>; view: CardView | "update" | null }>();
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
			// 回应工具也用于普通信件，只能根据获准读取的原信判断。交接回应不保留信件内容，也不轮询。
			if (matches && response && next.kind === "mail" && next.letter.kind === "handoff") {
				setSnapshot({ held, view: "update" });
				return;
			}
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
	}, [held, kind, id, overlap, response]);
	if (view === "update") return <Notice state="handoffUpdate" />;
	if (!view) return <Notice state={view === null ? "unavailable" : "loading"} />;
	if (round === undefined && view.kind === "mail" && view.letter.kind === "handoff")
		return <Handoff letter={view.letter} initiator={initiator} />;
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

type Line = { label: string; event: Omit<Step, "action"> };

function EventLabel({ label, event: { from, at } }: Line) {
	return (
		<div className={styles.meta}>
			{label} · <bdi>{from}</bdi>
			{Number.isFinite(new Date(at).getTime()) ? ` · ${formatTime(at, { dateStyle: "medium", timeStyle: "short" })}` : null}
		</div>
	);
}

function EventLine({ label, event, only }: Line & { only?: "text" | "checklist" }) {
	const { t } = useMessages(cardWords);
	const { text, checklist } = event;
	return (
		<div className={styles.event}>
			<EventLabel label={label} event={event} />
			{text && only !== "checklist" ? (
				<p className={styles.body} data-courier-body="" dir="auto">
					{text}
				</p>
			) : null}
			{checklist && only !== "text" ? (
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

function Handoff({ letter, initiator }: { letter: Letter; initiator: SessionId | undefined }) {
	const { t } = useMessages(cardWords);
	const closed = ["taken", "returned", "declined", "cancelled", "replied"].includes(letter.state);
	// 不同设备的时钟可能不一致，时间线与原文都按确认顺序展示。
	const lines = [
		{ label: t("started"), event: letter, key: "handoff" },
		...letter.steps.map((event) => ({ label: t(event.action), event, key: event.action })),
	];
	const history = (
		<div className={styles.history}>
			<ol className={styles.timeline}>
				{lines.map(({ label, event, key }) => (
					<li key={key}>
						<EventLabel label={label} event={event} />
					</li>
				))}
			</ol>
			{(["text", "checklist"] as const).map((field) => {
				const entries = lines.filter(({ event }) => event[field]);
				return entries.length === 0 ? null : (
					<Collapsible.Root key={field}>
						<Collapsible.Trigger className={styles.toggle} data-courier-expand={field}>
							{t(field === "text" ? "original" : "checklist")}
							<ExpandMoreIcon />
						</Collapsible.Trigger>
						<Collapsible.Panel>
							{entries.map(({ label, event, key }) => (
								<EventLine key={key} label={label} event={event} only={field} />
							))}
						</Collapsible.Panel>
					</Collapsible.Root>
				);
			})}
		</div>
	);
	return (
		<FileCard.Root data-courier-card="mail" data-state={letter.state}>
			<FileCard.Icon>
				<InboxIcon />
			</FileCard.Icon>
			<FileCard.Title dir="auto">{letter.title || t("handoff")}</FileCard.Title>
			<FileCard.Description>{t(letter.state === "sent" ? "pendingReceipt" : letter.state)}</FileCard.Description>
			<div className={styles.handoff}>
				<div className={styles.meta}>
					<bdi>{letter.from}</bdi> → <bdi>{letter.to}</bdi>
				</div>
				{closed ? (
					<Collapsible.Root>
						<Collapsible.Trigger className={styles.toggle} data-courier-expand="details">
							{t("details")}
							<ExpandMoreIcon />
						</Collapsible.Trigger>
						<Collapsible.Panel>{history}</Collapsible.Panel>
					</Collapsible.Root>
				) : (
					history
				)}
				{initiator && (letter.state === "sent" || letter.state === "received" || letter.state === "ready") ? (
					<Cancel key={letter.state} session={initiator} letter={letter} state={letter.state} />
				) : null}
			</div>
		</FileCard.Root>
	);
}

type Candidate = { letter: Letter; state: "sent" | "received" | "ready" };

/** 只有发起工具的主卡尝试获取专用入口，旧服务或无权时保持只读。 */
function Cancel({ session, ...candidate }: Candidate & { session: SessionId }) {
	const [absent, setAbsent] = useState(false);
	const hold = useHeld(CancelHandoff, absent ? undefined : { session }, []);
	// 升级期间旧端可能未注册取消入口，不让可选操作一直占用连接。
	useEffect(() => {
		if (absent || hold.kind !== "loading") return;
		const timer = setTimeout(() => setAbsent(true), 3000);
		return () => clearTimeout(timer);
	}, [absent, hold.kind]);
	return hold.kind === "ready" ? <CancelAction held={hold.held} {...candidate} /> : null;
}

type Cancellation = null | "pending" | "failed" | { revision: string; asked?: boolean; failed?: boolean };

function CancelAction({ held, letter, state }: Candidate & { held: Held<typeof CancelHandoff> }) {
	const { t } = useMessages(cardWords);
	const { overlap } = useAction(held);
	const writing = useAction(held);
	const [status, setStatus] = useState<Cancellation>(null);
	const checking = useRef<AbortController | undefined>(undefined);
	// 跟随主卡的每次刷新核对本机待确认步骤。已放行或失去权限时立即收起确认。
	useEffect(() => {
		const request = new AbortController();
		checking.current = request;
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
		void overlap((ctx) => held.plain.check({ id: letter.id, state }, withAbortSignal(signal, ctx))).then((result) => {
			if (request.signal.aborted) return;
			const next = !signal.aborted && result.kind === "done" ? result.value : null;
			setStatus((prev) => {
				if (next === "pending") return next;
				if (!next) return prev === "pending" || prev === "failed" ? "failed" : null;
				if (prev && typeof prev === "object" && prev.revision === next.revision) return prev;
				return { ...next, failed: prev === "pending" || prev === "failed" };
			});
		});
		return () => request.abort();
	}, [held, letter, state, overlap]);
	const cancel = async (revision: string) => {
		// 以写入响应为准，提交前和提交期间发出的检查不能覆盖结果。下一次核对等主卡读回最新状态。
		const result = await writing.run((ctx) => {
			checking.current?.abort();
			return held.plain.cancel({ id: letter.id, state, revision }, withAbortSignal(AbortSignal.timeout(TIMEOUT_MS), ctx));
		});
		if (result.kind === "busy") return;
		checking.current?.abort();
		setStatus(result.kind === "done" ? "pending" : "failed");
	};
	if (!status) return null;
	if (status === "pending" || status === "failed")
		return (
			<output className={styles.meta} data-courier-cancel={status}>
				{t(status === "pending" ? "cancelPending" : "cancelFailed")}
			</output>
		);
	return status.asked ? (
		<Ask
			data={{ "data-courier-cancel": "confirm" }}
			title={t("cancelTitle", letter.to)}
			text={t("cancelWarning")}
			danger
			confirmLabel={t("cancelHandoff")}
			cancelLabel={t("keepHandoff")}
			disabled={writing.pending}
			onConfirm={() => void cancel(status.revision)}
			onCancel={() => setStatus({ revision: status.revision })}
		/>
	) : (
		<>
			{status.failed ? (
				<output className={styles.meta} data-courier-cancel="failed">
					{t("cancelFailed")}
				</output>
			) : null}
			<Button
				density="compact"
				hierarchy="secondary"
				data-courier-cancel="ask"
				onClick={() => setStatus({ revision: status.revision, asked: true })}
			>
				{t("cancelHandoff")}
			</Button>
		</>
	);
}
