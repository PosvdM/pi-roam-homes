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
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useTargetNames,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import type { Inbox, Letter, Overview, Route, Step } from "./contract.ts";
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
			{enabled && letters !== undefined ? <Letters letters={letters} /> : null}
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
	const [asked, setAsked] = useState<string>();
	const input = draft ?? route.session;
	const session = sessionOf(input);
	const names = useTargetNames({ workspaces: session === undefined ? [] : [session as WorkspaceId] });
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
		});
	const save = () => {
		if (readOnly || action.pending || draft === undefined) return;
		if (draft.trim() === "") return void write({ session: "", notify: false });
		if (session === undefined) return setProblem("请输入会话 UUID 或会话链接。");
		if (isWorkspace) return setProblem("此链接指向工作区，请改用会话链接。");
		if (session === route.session) return setDraft(undefined);
		setAsked(session);
	};
	return (
		<>
			<RowHeading>授权会话</RowHeading>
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
			<RowList>
				<SwitchRow
					data={{ "data-courier-notify": "" }}
					checked={route.notify}
					disabled={action.pending || route.session === ""}
					label="新来信提醒"
					description="只提醒授权会话检查信箱，不含正文。可能唤醒模型并消耗额度；开启时本机已有的信件不会触发提醒。"
					onChange={
						readOnly
							? undefined
							: (notify) => void action.run(async (ctx) => wrote(await manage.route({ session: route.session, notify }, ctx)))
					}
				/>
			</RowList>
			{asked === undefined ? null : (
				<ConfirmSheet
					title={`授权“${target?.name || asked}”？`}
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
						wrote(await manage.route({ session: asked, notify: route.notify }, ctx));
						setDraft(undefined);
					}}
					onClose={() => setAsked(undefined)}
				/>
			)}
		</>
	);
}

function Letters({ letters }: { readonly letters: readonly Letter[] }) {
	return (
		<>
			<RowHeading>最近来往信件</RowHeading>
			<RowNote>
				{letters.length === 0 ? "暂无信件。" : `最多显示最新 ${LETTER_LIMIT} 封。发信和处理交接由授权会话的主代理完成。`}
			</RowNote>
			{letters.length === 0 ? null : (
				<ul className={styles.letters} data-courier-letters="">
					{letters.map((letter) => (
						<LetterItem key={letter.id} letter={letter} />
					))}
				</ul>
			)}
		</>
	);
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
