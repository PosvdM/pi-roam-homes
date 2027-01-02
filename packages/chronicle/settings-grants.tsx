import { type Context, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ActionRow,
	CheckIcon,
	ChoiceRow,
	DeleteIcon,
	ErrorLine,
	InputRow,
	RefreshIcon,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	UndoIcon,
	useAction,
	useMessages,
	useTargetNames,
	ValueRow,
	VisibilityOffIcon,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { sessionOf } from "../core/session.ts";
import { Fold } from "../core/settings-ui.tsx";
import type { Grant, Overview, SessionLocation, Transport } from "./contract.ts";
import {
	type Access,
	Ask,
	type Ask as AskHandle,
	type DetailsProps,
	type Edit,
	type FoldProps,
	grantOf,
	isSession,
	Lines,
	type Manage,
	MODE_NOTES,
	MODES,
	NO_ACCESS,
	NoticeLine,
	type SharedProps,
	sameAccess,
	useAsk,
	useSessionNames,
	words,
} from "./settings-shared.tsx";
import styles from "./web.module.css";

/** 核实会话的最长等待时间，长于服务端的时限。 */
const LOCATE_MS = 8000;

type Draft = { readonly input: string; readonly access: Access; readonly customized: boolean };

const NO_DRAFT: Draft = { input: "", access: NO_ACCESS, customized: false };

type SessionsFoldProps = SharedProps &
	FoldProps & { readonly overview: Overview; readonly addFocus: number; readonly onForgot: () => void };

/** 草稿保存在折叠区之外，收起后再展开仍可继续填写。 */
export function SessionsFold({ open, onChange, addFocus, onForgot, ...shared }: SessionsFoldProps) {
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
	readonly ask: AskHandle<GrantAsk>;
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
