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
	useAction,
	useMessages,
	useSheet,
	useTargetNames,
	ValueRow,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { sessionOf } from "../core/session.ts";
import type { Archive, Grant, Overview, Results } from "./contract.ts";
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
			device: "This device",
			noDevice: "Not set",
			pending: "Waiting to sync",
			filtered: "Possible credentials skipped here",
			count: (count: number) => formatNumber(count),
			lastSync: "Last synced",
			never: "Never",
			at: (at: number) => formatTime(at, WHEN),
			refresh: "Refresh",
			sync: "Sync now",
			grants: "Session access",
			grantsNote:
				"Sessions not listed are not archived and cannot search. Granting archive access starts the session worker without sending any message.",
			noGrants: "No sessions listed.",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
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
			add: "Add a session",
			session: "Session ID",
			sessionWhat: "A session UUID, or a link containing /w/…/UUID",
			sessionNamed: (name: string) => `Session: ${name}`,
			sessionUnknown: "This session was not found on this Pi. Check the ID.",
			save: "Give access",
			invalid: "Enter a session UUID or a session link.",
			notSession: "This link is to a workspace. Open the session and copy its link.",
			listed: "This session is already listed. Change it in the list above.",
			confirmTitle: (name: string) => `Change access for ${name}?`,
			confirmAll: "The session's existing history will be archived and synced, not just new messages.",
			confirmRead:
				"Warning: the main agent of this session will be able to search every archived message of all sessions and devices. What it finds is sent to the model it uses. Allow this only for a session you trust.",
			confirm: "Allow",
			forget: "Never archive this session…",
			forgetTitle: (name: string) => `Never archive ${name}?`,
			forgetText:
				"This device will permanently stop archiving this session. Its messages are removed from the search index, and synced devices are told to do the same. Git history is not erased.",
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
			device: "本机设备",
			noDevice: "未设置",
			pending: "待同步",
			filtered: "跳过疑似含凭据的消息（本机）",
			count: (count: number) => formatNumber(count),
			lastSync: "上次同步",
			never: "从未同步",
			at: (at: number) => formatTime(at, WHEN),
			refresh: "刷新",
			sync: "立即同步",
			grants: "会话授权",
			grantsNote: "未列出的会话不会归档，也不能检索。开启归档时会启动会话进程，不会发送消息。",
			noGrants: "尚未授权任何会话。",
			grantLine: (archive: string, read: string) => `${archive} · ${read}`,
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
			add: "添加会话",
			session: "会话 ID",
			sessionWhat: "会话 UUID，或包含 /w/…/UUID 的链接",
			sessionNamed: (name: string) => `会话：${name}`,
			sessionUnknown: "在本机找不到此会话，请核对 ID。",
			save: "授权",
			invalid: "请输入会话 UUID 或会话链接。",
			notSession: "此链接指向工作区。请打开会话后复制链接。",
			listed: "此会话已在列表中，请在上方列表修改。",
			confirmTitle: (name: string) => `更改“${name}”的授权？`,
			confirmAll: "该会话已有的全部历史也会归档并同步，包括授权之前的消息。",
			confirmRead:
				"警告：该会话的主代理将可以检索所有设备、所有会话的全部归档消息，检索到的内容会发送给它使用的模型。请仅授权给信任的会话。",
			confirm: "允许",
			forget: "永久禁录此会话…",
			forgetTitle: (name: string) => `永久禁录“${name}”？`,
			forgetText: "本机将永久停止归档此会话，从查询索引中清除它的消息，并通知同步设备清除。Git 历史不会被抹除。",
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
const NO_ACCESS: Access = { archive: "off", read: false };
const POLL_MS = 3000;
const RESULT_LIMIT = 30;
const AROUND_RADIUS = 3;
/** 与 contract.ts 中 Query 的长度上限一致。 */
const QUERY_MAX = 256;
const DEVICE_MAX = 40;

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
	const reading = useAction(manage);
	const syncing = useAction(manage);
	// 写操作返回后，丢弃在此之前发出的读取结果，避免旧状态覆盖新状态。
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
			}),
		[manage, overlap],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	useEffect(() => {
		if (overview?.status !== "syncing") return;
		const timer = setTimeout(() => void refresh(), POLL_MS);
		return () => clearTimeout(timer);
	}, [overview, refresh]);

	const enabled = overview !== undefined && overview.device !== "";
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
						<ValueRow label={t("device")} value={overview.device || t("noDevice")} />
						<ValueRow label={t("pending")} value={t("count", overview.pending)} />
						<ValueRow label={t("filtered")} value={t("count", overview.filtered)} />
						<ValueRow label={t("lastSync")} value={overview.lastSync === 0 ? t("never") : t("at", overview.lastSync)} />
					</RowList>
					<ErrorLine text={overview.problem || undefined} />
					{enabled ? null : <RowNote>{t("setup")}</RowNote>}
				</>
			)}
			<Stack direction="row" gap="small" wrap="wrap">
				<Button hierarchy="secondary" pending={reading.pending && overview?.status !== "syncing"} onClick={() => void refresh()}>
					{t("refresh")}
				</Button>
				{enabled && !readOnly ? (
					<Button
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
			{enabled ? <Grants grants={overview.grants} manage={manage} readOnly={readOnly} wrote={wrote} /> : null}
			{enabled && query !== undefined ? (
				<Search key={overview.grants.map((grant) => grant.session).join(",")} device={overview.device} query={query} />
			) : null}
		</Stack>
	);
}

const GRANT_SHEET = "grant";

type GrantsProps = {
	readonly grants: readonly Grant[];
	readonly manage: Manage;
	readonly readOnly: boolean;
	readonly wrote: (next: Overview) => void;
};

function Grants({ grants, manage, readOnly, wrote }: GrantsProps) {
	const { t } = useMessages(words);
	const nameOf = useSessionNames(grants.map((grant) => grant.session));
	const sheet = useSheet();
	const [picked, setPicked] = useState<Grant>();
	// 禁录后该会话会从列表中消失，此时沿用打开时的授权，直到确认框和面板依次关闭。
	const shown = grants.find((grant) => grant.session === picked?.session) ?? picked;
	return (
		<>
			<RowHeading>{t("grants")}</RowHeading>
			<RowNote>{t("grantsNote")}</RowNote>
			{grants.length === 0 ? <RowNote>{t("noGrants")}</RowNote> : null}
			<RowList>
				{grants.map((grant) => (
					<ValueRow
						key={grant.session}
						data={{ "data-chronicle-grant": grant.session }}
						label={nameOf(grant.session)}
						description={t("grantLine", t(grant.archive), t(grant.read ? "readOn" : "readOff"))}
						onChoose={
							readOnly
								? undefined
								: () => {
										setPicked(grant);
										sheet.open(GRANT_SHEET);
									}
						}
					/>
				))}
			</RowList>
			{shown !== undefined && sheet.isOpen(GRANT_SHEET) ? (
				<SheetFrame title={nameOf(shown.session)} onClose={sheet.close}>
					<GrantEditor grant={shown} manage={manage} name={nameOf(shown.session)} wrote={wrote} onClose={sheet.close} />
				</SheetFrame>
			) : null}
			{readOnly ? null : <AddGrant grants={grants} manage={manage} wrote={wrote} />}
		</>
	);
}

type GrantEditorProps = {
	readonly grant: Grant;
	readonly name: string;
	readonly manage: Manage;
	readonly wrote: (next: Overview) => void;
	readonly onClose: () => void;
};

function GrantEditor({ grant, name, manage, wrote, onClose }: GrantEditorProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const [asked, setAsked] = useState<Grant>();
	const [forgetting, setForgetting] = useState(false);
	const forgotten = useRef(false);
	const change = (access: Access) => {
		const next = { ...grant, ...access };
		if (widens(grant, next)) return setAsked(next);
		void action.run(async (ctx) => wrote(await manage.grant(next, ctx)));
	};
	return (
		<Stack align="stretch" gap="small">
			<RowNote>{grant.session}</RowNote>
			<RowList>
				<AccessRows access={grant} pending={action.pending} onChange={change} />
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

type AddGrantProps = Omit<GrantsProps, "readOnly">;

function AddGrant({ grants, manage, wrote }: AddGrantProps) {
	const { t } = useMessages(words);
	const action = useAction(manage);
	const [input, setInput] = useState("");
	const [access, setAccess] = useState(NO_ACCESS);
	const [problem, setProblem] = useState<string>();
	const [asked, setAsked] = useState<Grant>();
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
	const save = () => {
		if (action.pending || (access.archive === "off" && !access.read)) return;
		if (session === undefined) return setProblem(t("invalid"));
		if (isWorkspace) return setProblem(t("notSession"));
		if (grants.some((grant) => grant.session === session)) return setProblem(t("listed"));
		setProblem(undefined);
		const next = { session, ...access };
		if (widens(NO_ACCESS, next)) return setAsked(next);
		void action.run(async (ctx) => added(await manage.grant(next, ctx)));
	};
	return (
		<>
			<RowHeading>{t("add")}</RowHeading>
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
			<Stack align="end">
				<Button
					disabled={input.trim() === "" || (access.archive === "off" && !access.read)}
					hierarchy="secondary"
					pending={action.pending}
					onClick={save}
				>
					{t("save")}
				</Button>
			</Stack>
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
