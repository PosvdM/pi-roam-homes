import {
	ActionRow,
	CheckIcon,
	ErrorLine,
	HistoryIcon,
	InputRow,
	RefreshIcon,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	useAction,
	useMessages,
	ValueRow,
	VisibilityOffIcon,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { lagOf, lagText, TRANSPORT_LABELS } from "../core/sync-status.ts";
import {
	type Defaults,
	type DevicePresence,
	type Overview,
	type Progress,
	RETENTION_DAYS,
	type RetentionSettings,
} from "./contract.ts";
import {
	Ask,
	type Ask as AskHandle,
	type DetailsProps,
	isUnfinished,
	isUnused,
	keepsLimits,
	Lines,
	NoticeLine,
	ProgressRow,
	type SharedProps,
	useAsk,
	words,
} from "./settings-shared.tsx";
import styles from "./web.module.css";

/** 补录进行中或未完成时显示在首屏，完成后移到高级设置。 */
export function Attention({ manage, readOnly, write, saving, notice, progress }: SharedProps & { readonly progress: Progress }) {
	const { t } = useMessages(words);
	const unfinished = !progress.running && isUnfinished(progress);
	return (
		<>
			{progress.running || unfinished ? (
				<RowList>
					<ProgressRow progress={progress} />
					{unfinished && !readOnly ? (
						<ActionRow
							Icon={RefreshIcon}
							data={{ "data-chronicle-rescan": "" }}
							disabled={saving !== undefined}
							label={t("retryScan")}
							onChoose={() => write({ at: "scan", act: (ctx) => manage.rescan({}, ctx) })}
						/>
					) : null}
				</RowList>
			) : null}
			{notice?.at === "scan" ? <NoticeLine notice={notice} /> : null}
		</>
	);
}

type EnableProps = SharedProps & { readonly ask: AskHandle<true>; readonly overview: Overview; readonly onExclude: () => void };

/** 尚未启用时的入口。确认后同时开启自动归档和检索，不改动已排除的会话。 */
export function Enable({ manage, write, saving, ask, overview, onExclude }: EnableProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { device, transport, grants } = overview;
	const confirm = () =>
		write({
			at: "enable",
			still: (latest) =>
				isUnused(latest) && latest.device === device && latest.transport === transport && keepsLimits(grants, latest.grants),
			act: (ctx) => manage.defaults({ archive: true, read: true }, ctx),
			close: ask.close,
		});
	return (
		<>
			<RowList>
				<ActionRow
					Icon={HistoryIcon}
					data={{ "data-homes-enable": "" }}
					disabled={pending}
					label={t("enable")}
					onChoose={() => (ask.value ? ask.close() : ask.open(true))}
				/>
				{ask.value ? (
					<ActionRow
						Icon={VisibilityOffIcon}
						data={{ "data-chronicle-exclude-first": "" }}
						disabled={pending}
						label={t("enableFirst")}
						onChoose={onExclude}
					/>
				) : null}
			</RowList>
			{ask.value ? (
				<Ask
					title={t("enableTitle")}
					text={
						<Lines
							texts={[
								t("enableArchive"),
								t(transport === "homes" ? "storedHomes" : "storedLegacy"),
								t("enableRead"),
								t("scope"),
								t("enableLater"),
							]}
						/>
					}
					confirmFirst
					confirmLabel={t("enableAct")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={confirm}
					onCancel={ask.close}
				/>
			) : null}
		</>
	);
}

type SyncDetailsProps = DetailsProps & { readonly now: number; readonly live: boolean };

export function SyncDetails({ manage, readOnly, write, saving, notice, overview, now, live }: SyncDetailsProps) {
	const { t } = useMessages(words);
	const isHomes = overview.transport === "homes";
	const lag = lagOf(overview.lastSync, now);
	const late = isHomes && (lag.kind === "delayed" || (lag.kind === "none" && overview.status === "error"));
	return (
		<>
			<RowList>
				<ValueRow label={t("statusLabel")} value={t(overview.status)} />
				{overview.transport === undefined ? null : (
					<ValueRow
						data={{ "data-chronicle-transport": overview.transport }}
						label={t("transportLabel")}
						value={t(TRANSPORT_LABELS[overview.transport])}
					/>
				)}
				<ValueRow label={t("device")} value={overview.device} />
				{isHomes ? (
					<ValueRow
						data={{ "data-chronicle-queue": String(overview.pending) }}
						Icon={overview.pending > 0 && (overview.status === "error" || lag.kind === "delayed") ? WarningIcon : undefined}
						label={t("queue")}
						description={t(overview.pending > 0 ? "queuePendingNote" : "queueEmptyNote")}
						value={overview.pending === 0 ? t("queueEmpty") : t("waiting", overview.pending)}
					/>
				) : (
					<ValueRow label={t("pending")} value={t("count", overview.pending)} />
				)}
				<ValueRow
					data={isHomes ? { "data-chronicle-sync-lag": lag.kind } : undefined}
					Icon={late ? WarningIcon : undefined}
					label={t("lastSync")}
					description={isHomes && overview.lastSync > 0 ? lagText(t, overview, now) : undefined}
					value={overview.lastSync > 0 ? t("at", overview.lastSync) : t("never")}
				/>
				<ValueRow label={t("filtered")} value={t("count", overview.filtered)} />
				{readOnly ? null : (
					<ActionRow
						Icon={RefreshIcon}
						data={{ "data-chronicle-sync": "" }}
						disabled={overview.status === "syncing" || saving !== undefined}
						label={t("sync")}
						onChoose={() => write({ at: "sync", act: (ctx) => manage.sync({}, ctx) })}
					/>
				)}
			</RowList>
			{notice?.at === "sync" ? <NoticeLine notice={notice} /> : null}
			{isHomes && !readOnly ? <RowNote>{t("syncNote")}</RowNote> : null}
			{isHomes ? <RowNote>{t("backupNote")}</RowNote> : null}
			{isHomes || overview.devices !== undefined ? <Devices live={live} overview={overview} /> : null}
		</>
	);
}

function Devices({ overview, live }: { readonly overview: Overview; readonly live: boolean }) {
	const { t } = useMessages(words);
	const { devices = [], device: own } = overview;
	const seenOf = (item: DevicePresence) => (item.lastSeen === 0 ? t("neverSeen") : t("lastSeenAt", item.lastSeen));
	return (
		<>
			<RowHeading>{t("devicesHeading")}</RowHeading>
			{devices.length === 0 ? (
				<RowNote data={{ "data-chronicle-devices": "empty" }}>{t("noDevices")}</RowNote>
			) : (
				<>
					{live ? <RowNote>{t("devicesSummary", devices.filter((item) => item.online).length, devices.length)}</RowNote> : null}
					<RowList data={{ "data-chronicle-devices": "" }}>
						{devices.map((item) => (
							<ValueRow
								key={item.device}
								data={{ "data-chronicle-device-item": item.device, "data-online": String(item.online) }}
								label={<span className={styles.wrap}>{item.device}</span>}
								description={item.device === own ? t("joined", t("selfTag"), seenOf(item)) : seenOf(item)}
								value={t(live ? (item.online ? "online" : "offline") : "unknown")}
							/>
						))}
					</RowList>
				</>
			)}
		</>
	);
}

export function Advanced({ manage, readOnly, write, saving, notice, notify, overview }: DetailsProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { defaults, device, grants, progress, transport } = overview;
	const ask = useAsk<keyof Defaults>(
		"advanced",
		JSON.stringify([defaults.archive, defaults.read, device, transport, readOnly]),
		notify,
		grants,
	);
	// 写入时以最新状态为准，不改动另一项。
	const set = (field: keyof Defaults, on: boolean) =>
		write({
			at: "advanced",
			still: (latest) =>
				latest.device === device &&
				latest.transport === transport &&
				latest.defaults.archive === defaults.archive &&
				latest.defaults.read === defaults.read &&
				// 关闭只会缩小权限，不受单独设置影响。
				(!on || keepsLimits(grants, latest.grants)),
			act: (ctx, latest) => manage.defaults({ ...(latest?.defaults ?? defaults), [field]: on }, ctx),
			close: ask.close,
		});
	const pick = (field: keyof Defaults) =>
		readOnly
			? undefined
			: (on: boolean) => {
					if (on) return ask.open(field);
					ask.close();
					set(field, false);
				};
	const unfinished = isUnfinished(progress);
	const settled = !progress.running && !unfinished && progress.total > 0;
	return (
		<>
			<RowNote>{t("scope")}</RowNote>
			<RowList>
				<SwitchRow
					checked={defaults.archive}
					data={{ "data-chronicle-global-archive": "" }}
					disabled={pending}
					label={t("globalArchive")}
					description={t("globalArchiveWhat")}
					onChange={pick("archive")}
				/>
				<SwitchRow
					checked={defaults.read}
					data={{ "data-chronicle-global-read": "" }}
					disabled={pending}
					label={t("globalRead")}
					description={t("globalReadWhat")}
					onChange={pick("read")}
				/>
			</RowList>
			{ask.value === undefined ? null : (
				<Ask
					key={ask.value}
					data={{ "data-chronicle-global-confirm": ask.value }}
					title={t(ask.value === "archive" ? "globalArchiveTitle" : "globalReadTitle")}
					text={
						<Lines
							texts={
								ask.value === "archive"
									? [t("enableArchive"), t(transport === "homes" ? "storedHomes" : "storedLegacy")]
									: [t("enableRead")]
							}
						/>
					}
					confirmLabel={t("turnOn")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={() => ask.value && set(ask.value, true)}
					onCancel={ask.close}
				/>
			)}
			{notice?.at === "advanced" ? <NoticeLine notice={notice} /> : null}
			<Retention
				manage={manage}
				notice={notice}
				notify={notify}
				overview={overview}
				readOnly={readOnly}
				saving={saving}
				write={write}
			/>
			{settled || defaults.archive ? (
				<>
					<RowHeading>{t("scanHeading")}</RowHeading>
					<RowList>
						{settled ? <ProgressRow progress={progress} /> : null}
						{defaults.archive && !readOnly ? (
							<ActionRow
								Icon={RefreshIcon}
								data={{ "data-chronicle-rescan-all": "" }}
								disabled={progress.running || unfinished || pending}
								label={t("rescan")}
								onChoose={() => write({ at: "rescan", act: (ctx) => manage.rescan({}, ctx) })}
							/>
						) : null}
					</RowList>
					{notice?.at === "rescan" ? <NoticeLine notice={notice} /> : null}
				</>
			) : null}
		</>
	);
}

/** 永久收录前的等待天数，只影响本机来源的会话。缩短会使部分会话提前永久收录，须确认。 */
function Retention({ manage, readOnly, write, saving, notice, notify, overview }: DetailsProps) {
	const { t } = useMessages(words);
	const pending = saving !== undefined;
	const { device, transport } = overview;
	const { overlap } = useAction(manage);
	const [settings, setSettings] = useState<RetentionSettings>();
	const [failure, setFailure] = useState<string>();
	const [draft, setDraft] = useState<string>();
	const [invalid, setInvalid] = useState(false);
	// 只采用最近一次读取的结果，写入后丢弃之前发出的读取。
	const version = useRef(0);
	const load = useCallback(async () => {
		version.current += 1;
		const token = version.current;
		const read = await overlap((ctx) => manage.retention({}, ctx));
		if (version.current !== token) return;
		setFailure(read.kind === "failed" ? read.error : undefined);
		if (read.kind === "done") setSettings(read.value);
	}, [manage, overlap]);
	// 状态每次刷新时一并重新读取天数。
	useEffect(() => {
		void load();
		return () => {
			version.current += 1;
		};
	}, [load, overview]);
	const ask = useAsk<number>("retention", JSON.stringify([settings, device, transport, readOnly]), notify);
	const set = (days: number) => {
		if (settings === undefined) return;
		const { revision } = settings;
		write({
			at: "retention",
			still: (latest) => latest.device === device && latest.transport === transport,
			act: async (ctx, latest) => {
				try {
					const next = await manage.setRetention({ days, revision }, ctx);
					version.current += 1;
					setSettings(next);
					setDraft((now) => (now === draft ? undefined : now));
				} catch (error) {
					// 天数可能已在别处更改，或请求已生效但没有收到回应。
					void load();
					throw error;
				}
				return latest ?? overview;
			},
			close: ask.close,
		});
	};
	const edit = (value: string) => {
		ask.close();
		if (notice?.at === "retention") notify("retention", undefined);
		setInvalid(false);
		setDraft(value);
	};
	const text = (draft ?? "").trim();
	const changed = settings !== undefined && draft !== undefined && text !== String(settings.days);
	const save = () => {
		if (pending || !changed) return;
		const days = /^\d+$/.test(text) ? Number(text) : 0;
		if (days < RETENTION_DAYS.min || days > RETENTION_DAYS.max) return setInvalid(true);
		if (days < settings.days) return ask.open(days);
		set(days);
	};
	return (
		<>
			<RowHeading>{t("retentionHeading")}</RowHeading>
			{settings === undefined ? (
				failure === undefined ? (
					<RowNote>{t("loading")}</RowNote>
				) : null
			) : (
				<RowList>
					{readOnly ? (
						<ValueRow
							data={{ "data-chronicle-retention-days": String(settings.days) }}
							label={t("retentionDays")}
							description={t("retentionWhat", settings.days)}
							value={t("retentionValue", settings.days)}
						/>
					) : (
						<InputRow
							data={{ "data-chronicle-retention-days": String(settings.days) }}
							label={t("retentionDays")}
							description={t("retentionWhat", settings.days)}
							value={draft ?? String(settings.days)}
							onChange={edit}
							onSubmit={save}
						/>
					)}
					{changed && !readOnly ? (
						<ActionRow
							Icon={CheckIcon}
							data={{ "data-chronicle-retention-save": "" }}
							disabled={pending}
							label={t("retentionSave")}
							onChoose={save}
						/>
					) : null}
				</RowList>
			)}
			<ErrorLine text={failure} />
			<ErrorLine text={invalid ? t("retentionInvalid", RETENTION_DAYS.min, RETENTION_DAYS.max) : undefined} />
			{ask.value === undefined ? null : (
				<Ask
					key={ask.value}
					data={{ "data-chronicle-retention-confirm": "" }}
					title={t("retentionTitle", ask.value)}
					text={<Lines texts={[t("retentionSoon"), t("retentionBackup")]} />}
					confirmLabel={t("retentionAct")}
					cancelLabel={t("cancel")}
					disabled={pending}
					onConfirm={() => ask.value !== undefined && set(ask.value)}
					onCancel={ask.close}
				/>
			)}
			{notice?.at === "retention" ? <NoticeLine notice={notice} /> : null}
		</>
	);
}
