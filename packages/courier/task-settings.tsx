import {
	ErrorLine,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, Fragment, useCallback, useEffect, useRef, useState } from "react";
import { InlineConfirm } from "../core/settings-ui.tsx";
import type { Inbox, Overview } from "./contract.ts";
import { handoffWords } from "./handoff-settings.ts";
import { courier } from "./plugin.ts";
import type { TaskAccess, TaskPeer } from "./task-schema.ts";
import styles from "./web.module.css";

export const taskWords = courier.messages(
	{
		en: {
			heading: "Cross-device tasks",
			about:
				"The receiving device answers in an isolated session that gets only the task's title and text, with no terminal, files or other tools. Changing a setting here stops unfinished tasks with that device.",
			legacy: "Cross-device tasks need the Homes service.",
			unsupported: "The Homes service doesn't support cross-device tasks, or hasn't been reached yet.",
			conditions: "Turn on per-task sessions and new-mail alerts before allowing tasks.",
			noPeers: "No other devices yet.",
			loading: "Loading…",
			send: (peer: string) => `Send tasks to ${peer}`,
			receive: (peer: string) => `Receive tasks from ${peer}`,
			off: "Not allowed",
			paused: "Allowed here, unavailable for now",
			sendReady: "Allowed on both devices",
			sendWaiting: (peer: string) => `Allowed here. ${peer} also has to allow receiving tasks from this device.`,
			receiveReady: "Allowed on both devices",
			receiveWaiting: (peer: string) => `Allowed here. ${peer} also has to allow sending tasks to this device.`,
			sendTitle: (peer: string) => `Allow sending tasks to “${peer}”?`,
			sendAccess: "Private main sessions on this Pi can send it tasks, follow up and stop them without asking you each time.",
			sendRemote: (peer: string) => `Task titles and text go to ${peer}, whose model handles them and uses its quota.`,
			sendLimits: "The session there can only answer in text. It has no terminal, files or other tools.",
			sendWake: "Results wake the session that sent the task, which can run its model and use quota.",
			receiveTitle: (peer: string) => `Allow receiving tasks from “${peer}”?`,
			receiveAccess: (peer: string) =>
				`${peer} can send tasks here without asking you each time. Each task creates a session of its own on this device.`,
			receiveModel: (peer: string) =>
				`The default model on this device handles them and uses your quota. Answers are sent to ${peer}.`,
			receiveLimits:
				"These sessions get only the task's title and text. They have no terminal, local files or other tools, and cannot send mail.",
			restart: (peer: string) => `Unfinished tasks with ${peer} will stop.`,
			turnOn: "Allow",
			cancel: "Cancel",
			expired: "Settings have changed, so the confirmation was cancelled. Check the current settings.",
			changed: "Settings changed elsewhere, so nothing was saved. Check the current settings and try again.",
		},
		"zh-Hans": {
			heading: "跨设备任务",
			about:
				"接收任务的设备在隔离会话中作答，该会话只收到任务标题和正文，不能使用终端、文件或其他工具。更改这里的设置会停止与该设备之间未完成的任务。",
			legacy: "跨设备任务需要使用 Homes 服务。",
			unsupported: "Homes 服务不支持跨设备任务，或尚未连接。",
			conditions: "开启“按任务分信”和“新来信提醒”后才能授权。",
			noPeers: "暂无其他设备。",
			loading: "正在读取…",
			send: (peer: string) => `向 ${peer} 派发任务`,
			receive: (peer: string) => `接收 ${peer} 的任务`,
			off: "未授权",
			paused: "本机已同意，暂时不可用",
			sendReady: "双方已同意",
			sendWaiting: (peer: string) => `本机已同意，还需在 ${peer} 上允许接收本机的任务`,
			receiveReady: "双方已同意",
			receiveWaiting: (peer: string) => `本机已同意，还需在 ${peer} 上允许向本机派发任务`,
			sendTitle: (peer: string) => `允许向“${peer}”派发任务？`,
			sendAccess: "此 Pi 上的私人主会话可以向它派发任务、追问和停止任务，不再逐次询问。",
			sendRemote: (peer: string) => `任务标题和正文会发送到 ${peer}，由它的模型处理并消耗它的额度。`,
			sendLimits: "对方的会话只能用文字作答，不能使用终端、文件或其他工具。",
			sendWake: "结果会唤醒派发任务的会话，可能调用模型并消耗额度。",
			receiveTitle: (peer: string) => `允许接收“${peer}”的任务？`,
			receiveAccess: (peer: string) => `${peer} 可以向本机派发任务，不再逐次询问。每项任务在本机新建一个专用会话。`,
			receiveModel: (peer: string) => `任务由本机的默认模型处理并消耗本机额度，回答会发送到 ${peer}。`,
			receiveLimits: "专用会话只收到任务标题和正文，不能使用终端、本机文件或其他工具，也不能发信。",
			restart: (peer: string) => `与 ${peer} 之间未完成的任务会停止。`,
			turnOn: "允许",
			cancel: "取消",
			expired: "设置已改变，原确认已取消。请核对当前设置。",
			changed: "设置已在别处更改，本次未保存。请核对当前设置后重试。",
		},
	},
	"tasks",
);

type AskProps = ComponentProps<typeof InlineConfirm> & { readonly data: Readonly<Record<`data-${string}`, string>> };

/** 行内确认。`data` 标明确认的是哪项操作。窄屏上可能出现在可见区域之外，因此出现时滚动到可见处。 */
export function Ask({ data, ...props }: AskProps) {
	const box = useRef<HTMLDivElement>(null);
	useEffect(() => {
		box.current?.scrollIntoView({ block: "nearest" });
	}, []);
	return (
		<div data-courier-confirm="" ref={box} {...data}>
			<InlineConfirm {...props} />
		</div>
	);
}

type Direction = "send" | "receive";
type Asked = { readonly peer: string; readonly direction: Direction; readonly basis: string };

const peerOf = (access: TaskAccess | undefined, peer: string) => access?.peers.find((item) => item.peer === peer);
/** 授权确认所依据的设置。 */
const basisOf = (access: TaskAccess | undefined, peer: string) => {
	const found = peerOf(access, peer);
	return JSON.stringify([access?.supported, access?.enabled, found?.send, found?.receive, found?.revision]);
};

type Props = {
	readonly purpose: "task" | "handoff";
	readonly writing: Pick<ReturnType<typeof useAction>, "run" | "pending">;
	readonly manage: NonNullable<ThingSettingsProps<typeof Inbox>["held"]["can"]["manage"]>;
	/** 每次读到新状态时更换，设备授权随之重新读取。 */
	readonly overview: Overview;
	readonly readOnly: boolean;
	/** 所在的折叠区是否展开。收起时不读取。 */
	readonly shown: boolean;
};

/** 每种权限使用独立的状态和读写接口。开启须确认；关闭立即生效，条件不满足时也可以关闭。 */
export function PeerSettings({ purpose, manage, overview, readOnly, shown, writing }: Props) {
	const task = useMessages(taskWords);
	const handoff = useMessages(handoffWords);
	const { t } = purpose === "task" ? task : handoff;
	const accessMethod = purpose === "task" ? "taskAccess" : "handoffAccess";
	const policyMethod = purpose === "task" ? "taskPolicy" : "handoffPolicy";
	const reading = useAction(manage);
	const [access, setAccess] = useState<TaskAccess>();
	const [readError, setReadError] = useState<string>();
	const [asked, setAsked] = useState<Asked>();
	const [failure, setFailure] = useState<string>();
	const homes = overview.transport === "homes";
	// 每次读取和写入都推进序号，晚到的读取结果不会覆盖更新的设置。
	const version = useRef(0);
	const accept = useCallback((next: TaskAccess) => {
		version.current += 1;
		setAccess(next);
		setReadError(undefined);
	}, []);
	const { overlap } = reading;
	const read = useCallback(async () => {
		version.current += 1;
		const token = version.current;
		const result = await overlap((ctx) => manage[accessMethod]({}, ctx));
		if (version.current !== token) return;
		if (result.kind === "done") accept(result.value);
		else setReadError(result.error);
	}, [manage, accessMethod, overlap, accept]);
	// overview 更换表示状态已刷新，设备授权也须重新读取。
	useEffect(() => {
		if (homes && shown) void read();
	}, [homes, shown, overview, read]);
	// 确认后、写入前页面可能已关闭或变为只读，此时不再开启授权。
	const writable = useRef(false);
	useEffect(() => {
		writable.current = !readOnly;
		return () => {
			writable.current = false;
		};
	}, [readOnly]);

	if (asked !== undefined && (readOnly || !shown || !homes || basisOf(access, asked.peer) !== asked.basis)) {
		setAsked(undefined);
		if (!readOnly && shown) setFailure(t("expired"));
	}

	const change = async (peer: string, direction: Direction, basis?: string) => {
		const on = basis !== undefined;
		setFailure(undefined);
		// 确认与新设置须同时更新，否则会误报原确认已取消。
		const settle = (next: TaskAccess) => {
			setAsked(undefined);
			accept(next);
		};
		const result = await writing.run(async (ctx) => {
			const latest = await manage[accessMethod]({}, ctx);
			const found = peerOf(latest, peer);
			// 交接只关一个方向时，保留另一方向的同意也不能转给同名重新登记的设备。全关则直接撤销。
			const keeping = purpose === "handoff" && found?.send && found.receive;
			const expected = basis ?? basisOf(access, peer);
			if (found === undefined || ((on || keeping) && (!writable.current || basisOf(latest, peer) !== expected))) {
				settle(latest);
				return false;
			}
			const { send, receive, revision } = found;
			settle(
				found[direction] === on ? latest : await manage[policyMethod]({ peer, send, receive, revision, [direction]: on }, ctx),
			);
			return true;
		});
		if (result.kind === "busy") return;
		if (result.kind === "done") return result.value ? undefined : setFailure(t("changed"));
		setAsked(undefined);
		setFailure(result.error);
		// 请求可能已经生效但没有收到回应，重新读取实际设置。
		void read();
	};

	const available = access?.supported === true && access.enabled;
	const stateOf = (item: TaskPeer, direction: Direction) => {
		if (!item[direction]) return t("off");
		if (!available) return t("paused");
		if (direction === "send") return item.canSend ? t("sendReady") : t("sendWaiting", item.peer);
		return item.canReceive ? t("receiveReady") : t("receiveWaiting", item.peer);
	};
	const row = (item: TaskPeer, direction: Direction) => {
		const on = item[direction];
		return (
			<SwitchRow
				data={{ [`data-courier-${purpose}-${direction}`]: item.peer }}
				checked={on}
				disabled={writing.pending || (!on && !available)}
				label={<span className={styles.wrap}>{t(direction, item.peer)}</span>}
				description={<span className={styles.wrap}>{stateOf(item, direction)}</span>}
				onChange={
					readOnly
						? undefined
						: (next) => {
								if (!next) return void change(item.peer, direction);
								setFailure(undefined);
								setAsked({ peer: item.peer, direction, basis: basisOf(access, item.peer) });
							}
				}
			/>
		);
	};
	const points = ({ peer, send, receive }: TaskPeer, direction: Direction) => {
		if (purpose === "handoff") {
			const { t } = handoff;
			return [
				...(direction === "send" ? [t("sendAccess"), t("sendRemote", peer)] : [t("receiveAccess", peer)]),
				t("quota"),
				t("limits"),
				...(send || receive ? [t("about")] : []),
			];
		}
		const { t } = task;
		return [
			...(direction === "send"
				? [t("sendAccess"), t("sendRemote", peer), t("sendLimits"), t("sendWake")]
				: [t("receiveAccess", peer), t("receiveModel", peer), t("receiveLimits")]),
			...(send || receive ? [t("restart", peer)] : []),
		];
	};

	// 服务不支持此功能时，只列出仍有授权的设备，供所有者撤销。
	const peers = access?.peers.filter((item) => access.supported || item.send || item.receive) ?? [];
	const note = () => {
		if (!homes) return t("legacy");
		if (access === undefined) return readError === undefined ? t("loading") : undefined;
		if (!access.supported) return t("unsupported");
		if (!access.enabled) return t("conditions");
		return peers.length === 0 ? t("noPeers") : undefined;
	};
	const notice = note();
	return (
		<>
			<RowHeading>{t("heading")}</RowHeading>
			{homes && peers.length > 0 ? <RowNote>{t("about")}</RowNote> : null}
			{notice === undefined ? null : <RowNote data={{ [`data-courier-${purpose}-note`]: "" }}>{notice}</RowNote>}
			{homes ? (
				<>
					<ErrorLine text={readError} />
					{peers.map((item) => (
						<Fragment key={item.peer}>
							<RowList>
								{row(item, "send")}
								{row(item, "receive")}
							</RowList>
							{asked?.peer === item.peer ? (
								<Ask
									key={asked.direction}
									data={{ [`data-courier-${purpose}-confirm`]: asked.direction }}
									title={t(asked.direction === "send" ? "sendTitle" : "receiveTitle", item.peer)}
									text={points(item, asked.direction).map((point) => (
										<span className={styles.point} key={point}>
											{point}
										</span>
									))}
									confirmLabel={t("turnOn")}
									cancelLabel={t("cancel")}
									disabled={writing.pending}
									onConfirm={() => void change(item.peer, asked.direction, asked.basis)}
									onCancel={() => setAsked(undefined)}
								/>
							) : null}
						</Fragment>
					))}
				</>
			) : null}
			<ErrorLine text={failure} />
		</>
	);
}
