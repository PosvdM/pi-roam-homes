import { Button, Collapsible, Stack } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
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
	useSheet,
	useTargetNames,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import type { Inbox, Letter, Overview, Route, Step, Topic } from "./contract.ts";
import styles from "./web.module.css";

const STATUS: Record<Overview["status"], string> = {
	disabled: "未初始化",
	ready: "就绪",
	syncing: "正在同步",
	error: "出现问题",
};
const KIND: Record<Letter["kind"], string> = { message: "传话", help: "求助", handoff: "交接" };
const STATE: Record<Letter["state"], string> = {
	sent: "待回执",
	received: "已收到",
	replied: "已回复",
	declined: "已拒绝",
	ready: "已就绪",
	released: "已放行，等待接管",
	taken: "已接手",
	returned: "已退回",
	cancelled: "已取消",
};
const ACTION: Record<Step["action"], string> = {
	received: "收到",
	reply: "回复",
	decline: "拒绝",
	ready: "就绪",
	release: "移交",
	take: "接手",
	return: "退回",
	cancel: "取消",
};
const CHECKS = [
	["authorization", "授权"],
	["progress", "进度"],
	["revision", "版本"],
	["changes", "改动"],
	["files", "文件"],
] as const;

const POLL_MS = 3000;
const LETTER_LIMIT = 10;
const PREVIEW_LENGTH = 160;

const TIME = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

type Props = ThingSettingsProps<typeof Inbox>;
type Manage = NonNullable<Props["held"]["can"]["manage"]>;
type Use = Props["held"]["can"]["use"];

export function InboxSettings({ held, readOnly }: Props) {
	const { manage, use } = held.can;
	if (manage === undefined) return <RowNote>仅 owner 可以管理信箱。</RowNote>;
	return <Manager manage={manage} use={use} readOnly={readOnly} />;
}

/** 未初始化或信箱打开失败时没有设备名，此时除读取状态外的调用都会被拒绝。 */
const isOpen = (overview: Overview) => overview.device !== "";

type ManagerProps = { readonly manage: Manage; readonly use: Use; readonly readOnly: boolean };

function Manager({ manage, use, readOnly }: ManagerProps) {
	const [overview, setOverview] = useState<Overview>();
	const [letters, setLetters] = useState<readonly Letter[]>();
	const reading = useAction(manage);
	const syncing = useAction(manage);
	// 写操作返回后，丢弃在此之前发出的状态读取结果，避免旧状态覆盖新状态。
	const writes = useRef(0);
	const wrote = useCallback((next: Overview) => {
		writes.current += 1;
		setOverview(next);
	}, []);
	const { overlap } = reading;
	const refresh = useCallback(
		() =>
			overlap(async (ctx) => {
				const before = writes.current;
				const next = await manage.status({}, ctx);
				if (writes.current === before) setOverview(next);
				if (!isOpen(next) || use === undefined) return;
				const mail = await use.list({ limit: LETTER_LIMIT }, ctx);
				setLetters(mail.letters);
			}),
		[manage, use, overlap],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	useEffect(() => {
		if (overview?.status !== "syncing") return;
		const timer = setTimeout(() => void refresh(), POLL_MS);
		return () => clearTimeout(timer);
	}, [overview, refresh]);
	const sync = async () => {
		const done = await syncing.run(async (ctx) => wrote(await manage.sync({}, ctx)));
		if (done.kind === "done") await refresh();
	};

	const enabled = overview !== undefined && isOpen(overview);
	return (
		<Stack align="stretch" gap="small">
			{overview === undefined && reading.error === undefined ? <RowNote>正在读取…</RowNote> : null}
			{overview === undefined ? null : (
				<>
					<RowList>
						<ValueRow data={{ "data-courier-status": overview.status }} label="状态" value={STATUS[overview.status]} />
						<ValueRow label="本机设备" value={overview.device || "未设置"} />
						<ValueRow
							data={{ "data-courier-peers": "" }}
							label="受信设备"
							description={overview.peers.join("、") || undefined}
							value={overview.peers.length === 0 ? "无" : `${overview.peers.length} 台`}
						/>
						<ValueRow label="待同步" value={overview.pending} />
						<ValueRow label="上次同步" value={overview.lastSync === 0 ? "从未同步" : TIME.format(overview.lastSync)} />
					</RowList>
					<ErrorLine text={overview.problem || undefined} />
					{overview.status === "disabled" ? <RowNote>请按 README 完成初始化，然后重启 Pi Roam。</RowNote> : null}
				</>
			)}
			<Stack direction="row" gap="small" wrap="wrap">
				<Button
					data-courier-refresh=""
					hierarchy="secondary"
					pending={reading.pending && overview?.status !== "syncing"}
					onClick={() => void refresh()}
				>
					刷新
				</Button>
				{enabled && !readOnly ? (
					<Button
						data-courier-sync=""
						hierarchy="secondary"
						disabled={overview.status === "syncing"}
						pending={syncing.pending}
						onClick={() => void sync()}
					>
						立即同步
					</Button>
				) : null}
			</Stack>
			<ErrorLine text={syncing.error ?? reading.error} />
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

type AccessProps = {
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly route: Route;
	readonly wrote: (next: Overview) => void;
};

function Access({ manage, readOnly, route, wrote }: AccessProps) {
	const action = useAction(manage);
	const [draft, setDraft] = useState<string>();
	const [problem, setProblem] = useState<string>();
	const [askedSession, setAskedSession] = useState<string>();
	const [askingTopics, setAskingTopics] = useState(false);
	const topicsMode = route.topics === true;
	const input = draft ?? route.session;
	const session = sessionOf(input);
	const names = useTargetNames({ workspaces: topicsMode || session === undefined ? [] : [session as WorkspaceId] });
	const target = session === undefined ? undefined : names.workspaces.get(session as WorkspaceId);
	const isWorkspace = target !== undefined && target.kind !== SessionWorkspace.name;
	const describe = () => {
		if (session === undefined || names.loading) return "会话 UUID 或 /w/…/UUID 链接";
		if (target === undefined) return "在本机找不到此会话，请核对 ID。";
		return isWorkspace ? "此链接指向工作区，请改用会话链接。" : `会话：${target.name || session}`;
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
		if (session === undefined) return setProblem("请输入会话 UUID 或会话链接。");
		if (isWorkspace) return setProblem("此链接指向工作区，请改用会话链接。");
		if (session === route.session) return setDraft(undefined);
		setAskedSession(session);
	};
	const toggleTopics = (next: boolean) => {
		if (action.pending) return;
		setProblem(undefined);
		if (next) return setAskingTopics(true);
		void write({ topics: false, session: "", notify: false });
	};
	const notifySwitch = (
		<SwitchRow
			data={{ "data-courier-notify": "" }}
			checked={route.notify}
			disabled={action.pending || (!topicsMode && route.session === "")}
			label="新来信提醒"
			description={
				topicsMode
					? "收到新来信或交接进展时唤醒对应主题的会话，不含正文。可能唤醒模型并消耗额度；开启时本机已有的信件不会触发提醒。"
					: "只提醒授权会话检查信箱，不含正文。可能唤醒模型并消耗额度；开启时本机已有的信件不会触发提醒。"
			}
			onChange={
				readOnly
					? undefined
					: (notify) =>
							void action.run(async (ctx) =>
								wrote(await manage.route({ topics: topicsMode, session: topicsMode ? "" : route.session, notify }, ctx)),
							)
			}
		/>
	);
	return (
		<>
			<RowHeading>{topicsMode ? "收发权限" : "授权会话"}</RowHeading>
			<RowList>
				<SwitchRow
					data={{ "data-courier-topics": "" }}
					checked={topicsMode}
					disabled={action.pending}
					label="按任务分信"
					description="每个任务主题对应一个本机会话，仅可收发本主题信件。适用于仅自己使用的单人实例，包含默认继承权限的会话；关闭时改用单一授权会话。"
					onChange={readOnly ? undefined : toggleTopics}
				/>
				{topicsMode ? notifySwitch : null}
			</RowList>
			{topicsMode ? (
				<ErrorLine text={action.error} />
			) : (
				<>
					<RowNote>仅此会话的主代理可以收发信件。清空并保存即停用。</RowNote>
					<RowList>
						{readOnly ? (
							<ValueRow label="会话" description={route.session ? describe() : undefined} value={route.session || "未授权"} />
						) : (
							<InputRow
								data={{ "data-courier-session": "" }}
								label="会话"
								description={describe()}
								placeholder="未授权"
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
								保存
							</Button>
						</Stack>
					)}
					<RowList>{notifySwitch}</RowList>
				</>
			)}
			{askedSession === undefined ? null : (
				<ConfirmSheet
					title={`授权“${target?.name || askedSession}”？`}
					text={
						<>
							<strong>警告：此会话的主代理将可以读写所有信件，并处理任务交接。</strong>
							读取的信件会发送给它使用的模型，请仅授权给信任的会话。
							{route.session === "" ? null : "原授权会话将失去权限。"}
						</>
					}
					act="授权"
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
					title="开启按任务分信？"
					text={
						<>
							<strong>
								警告：开启后，所有符合条件的主会话均可主动发起任务并自动拥有本主题收发权限，无须手动绑定；收到新主题来信时可能在本机自动创建会话。
							</strong>
							适用于仅自己使用的单人实例，包含默认继承权限的会话。读取的信件会发送给会话使用的模型；新来信提醒默认关闭，开启后会唤醒模型并消耗额度。
							{route.session === "" ? null : "当前的单一授权会话将停用。"}
						</>
					}
					act="开启"
					data={{ "data-courier-confirm": "", "data-courier-topics-confirm": "" }}
					onConfirm={async (ctx) => {
						wrote(await manage.route({ topics: true, session: "", notify: false }, ctx));
						setDraft(undefined);
						setProblem(undefined);
					}}
					onClose={() => setAskingTopics(false)}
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
	const nameOf = useSessionNames(topics.map((topic) => topic.session));
	const sheet = useSheet();
	const [pickedId, setPickedId] = useState<string>();
	const picked = topics.find((topic) => topic.id === pickedId);
	return (
		<>
			<RowHeading>任务主题</RowHeading>
			<RowNote>
				{!active
					? "当前未开启按任务分信，开启后可指定或更换主题绑定的会话。"
					: topics.length === 0
						? "暂无主题。收到或发出新主题信件后会自动出现在这里。"
						: "每个主题只能绑定一个本机会话（仅自己使用的单人实例，包含默认继承权限的会话）。点击主题可指定或更换会话。"}
			</RowNote>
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
								value={bound ? "已绑定" : "未绑定"}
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
		if (session === undefined || names.loading) return "会话 UUID 或 /w/…/UUID 链接";
		if (conflict !== undefined) return `此会话已绑定到主题“${conflict.title || conflict.id}”`;
		if (target === undefined) return "在本机找不到此会话，请核对 ID。";
		return isWorkspace ? "此链接指向工作区，请改用会话链接。" : `会话：${target.name || session}`;
	};
	const save = () => {
		if (input.trim() === "" || session === undefined) return setProblem("请输入会话 UUID 或会话链接。");
		if (isWorkspace) return setProblem("此链接指向工作区，请改用会话链接。");
		if (session === topic.session) return setProblem("该主题已绑定到此会话。");
		if (conflict !== undefined) return setProblem(`此会话已绑定到主题“${conflict.title || conflict.id}”，不能绑定不同主题。`);
		setProblem(undefined);
		setAsked(session);
	};
	const rebinding = topic.session !== "";
	const actionLabel = rebinding ? "换绑" : "绑定";
	return (
		<Stack align="stretch" gap="small">
			<RowList>
				<ValueRow label="主题 ID" description={<span className={styles.wrap}>{topic.id}</span>} />
				<ValueRow
					label="当前会话"
					description={topic.session === "" ? undefined : <span className={styles.wrap}>{topic.session}</span>}
					value={topic.session === "" ? "未绑定" : current?.name || `会话 ${topic.session.slice(0, 8)}`}
				/>
			</RowList>
			<RowNote>要求仅自己使用的单人实例，包含默认继承权限的会话。换绑后原会话不再能读取本主题信件。</RowNote>
			<RowList>
				<InputRow
					data={{ "data-courier-topic-session": "" }}
					label={rebinding ? "更换会话" : "指定会话"}
					description={describe()}
					placeholder="会话 UUID 或链接"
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
					title={`${actionLabel}到“${target?.name || asked}”？`}
					text={
						<>
							<strong>警告：此会话的主代理将可以读写主题“{topic.title || topic.id}”的信件，并处理相关交接。</strong>
							要求仅自己使用的单人实例，包含默认继承权限的会话。读取的信件会发送给它使用的模型，请仅绑定到信任的会话。
							{rebinding ? "原绑定会话将失去本主题的读写权限。" : null}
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
	return (
		<>
			<RowHeading>最近来往信件</RowHeading>
			<RowNote>
				{letters.length === 0
					? "暂无信件。"
					: hasTopics
						? `最多显示最新 ${LETTER_LIMIT} 封，按任务主题分组。发信和处理交接由${topicsMode ? "对应主题会话" : "授权会话"}的主代理完成。`
						: `最多显示最新 ${LETTER_LIMIT} 封。发信和处理交接由${topicsMode ? "对应主题会话" : "授权会话"}的主代理完成。`}
			</RowNote>
			{letters.length === 0 ? null : hasTopics ? (
				<div className={styles.groups} data-courier-letters="">
					{[...grouped.entries()].map(([topicId, items]) => {
						const topic = topicId === "" ? undefined : byTopic.get(topicId);
						const title =
							topicId === "" ? "未分主题（旧模式）" : topic?.title || items.find((item) => item.title)?.title || topicId;
						const meta =
							topicId === ""
								? `${items.length} 封`
								: `${topic === undefined || topic.session === "" ? "未绑定" : nameOf(topic.session)} · ${items.length} 封 · ${topicId}`;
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
	const unique = [...new Set(sessions.filter((session) => session !== ""))] as WorkspaceId[];
	const names = useTargetNames({ workspaces: unique });
	return (session) => names.workspaces.get(session as WorkspaceId)?.name || `会话 ${session.slice(0, 8)}`;
}

/** 信件来自其他设备，按纯文本显示，不解析 Markdown、链接或 HTML。 */
function LetterItem({ letter }: { readonly letter: Letter }) {
	return (
		<Collapsible.Root className={styles.letter} data-courier-letter={letter.id} render={<li />}>
			<Collapsible.Trigger className={styles.trigger}>
				<span className={styles.summary}>
					<span className={styles.meta}>
						{KIND[letter.kind]} · {letter.from} → {letter.to} · {STATE[letter.state]} · {TIME.format(letter.at)}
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
							{ACTION[step.action]} · {step.from} · {TIME.format(step.at)}
						</span>
						<Body checklist={step.checklist} text={step.text} />
					</div>
				))}
			</Collapsible.Panel>
		</Collapsible.Root>
	);
}

function Body({ text, checklist }: Pick<Step, "text" | "checklist">) {
	return (
		<>
			{text === "" ? null : (
				<p className={styles.text} dir="auto">
					{text}
				</p>
			)}
			{checklist === undefined ? null : (
				<dl className={styles.checklist}>
					{CHECKS.map(([key, label]) => (
						<div key={key}>
							<dt>{label}</dt>
							<dd dir="auto">{checklist[key]}</dd>
						</div>
					))}
				</dl>
			)}
		</>
	);
}
