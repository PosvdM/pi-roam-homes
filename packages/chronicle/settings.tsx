import { ErrorLine, RowNote, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import { Fold, useSyncPolling } from "../core/settings-ui.tsx";
import { isLive, pollInterval } from "../core/sync-status.ts";
import type { Overview } from "./contract.ts";
import { SessionsFold } from "./settings-grants.tsx";
import { SearchFold } from "./settings-search.tsx";
import {
	type FoldId,
	foldOf,
	isUnused,
	type Manage,
	type Notice,
	NoticeLine,
	type Notify,
	type Place,
	type Props,
	type Query,
	StatusLine,
	useAsk,
	type Write,
	words,
} from "./settings-shared.tsx";
import { Advanced, Attention, Enable, SyncDetails } from "./settings-sync.tsx";
import styles from "./web.module.css";

export { words };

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
	const [now, setNow] = useState(() => Date.now());
	const [failure, setFailure] = useState<string>();
	const [manualPending, setManualPending] = useState(false);
	const [open, setOpen] = useState<Partial<Record<FoldId, boolean>>>({});
	const [addFocus, setAddFocus] = useState(0);
	const [purges, setPurges] = useState(0);
	const [notice, setNotice] = useState<Notice>();
	const [saving, setSaving] = useState<Place>();
	const reading = useAction(manage);
	const writing = useAction(manage);
	const busy = useRef(false);
	// 写操作和更新的读取都会推进序号，丢弃早先发出但晚到的状态响应，防止乱序覆盖。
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
	const locked = useRef(readOnly);
	useEffect(() => {
		locked.current = readOnly;
		if (readOnly) setNotice(undefined);
	}, [readOnly]);
	const notify = useCallback<Notify>((at, kind) => {
		if (kind === undefined) return setNotice(undefined);
		// 写入的结果比确认失效更重要，已有时保留。
		if (!locked.current) setNotice((before) => (before !== undefined && before.kind !== "forgotten" ? before : { at, kind }));
	}, []);
	const wrote = useCallback((next: Overview) => {
		version.current += 1;
		setOverview(next);
		setNow(Date.now());
		setFailure(undefined);
		setNotice(undefined);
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
				setNotice(undefined);
			}
			try {
				const read = await overlap((ctx) => manage.status({}, ctx));
				if (!alive.current || version.current !== token) return;
				if (read.kind === "failed") return setFailure(read.error);
				setOverview(read.value);
				setNow(Date.now());
				setFailure(undefined);
			} finally {
				inFlight.current -= 1;
				if (manual) {
					manualFlight.current -= 1;
					if (alive.current) setManualPending(manualFlight.current > 0);
				}
			}
		},
		[manage, overlap],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const write: Write = async ({ at, still, act, close, done, told, failed }) => {
		if (busy.current) return;
		busy.current = true;
		// 计入进行中的读取，写入期间不发起定期刷新。推进序号，丢弃写入前发出的读取。
		inFlight.current += 1;
		version.current += 1;
		const token = version.current;
		setSaving(at);
		setNotice(undefined);
		// 添加会话的输入框在写入后重新出现，不再自动获得焦点。
		if (at === "add") setAddFocus(0);
		let sent = false;
		const result = await writing.run(async (ctx) => {
			const latest = still && (await manage.status({}, ctx));
			// 读取期间页面已关闭或变为只读，不再写入。
			if (!alive.current || locked.current) return;
			if (latest === undefined || still?.(latest)) {
				sent = true;
				const next = await act(ctx, latest);
				close?.();
				done?.();
				wrote(next);
				if (told !== undefined) setNotice({ at, kind: told });
				return;
			}
			close?.();
			// 读取期间另有更新的读取时，这份状态可能更旧，改为重新读取。
			if (version.current === token) wrote(latest);
			else void refresh();
			setNotice({ at, kind: "changed" });
		});
		busy.current = false;
		inFlight.current -= 1;
		if (!alive.current) return;
		setSaving(undefined);
		if (result.kind !== "failed") return;
		failed?.();
		if (!locked.current) setNotice({ at, kind: "failed", error: result.error });
		// 请求可能已经生效但没有收到回应，重新读取实际设置。
		if (sent) void refresh();
	};
	useSyncPolling(pollInterval(overview, overview?.progress.running), inFlight, refresh);

	const enabled = overview !== undefined && overview.device !== "";
	const live = overview !== undefined && failure === undefined && isLive(overview, now);
	const syncSummary = ({ pending, devices = [] }: Overview) => {
		if (pending > 0) return t("waiting", pending);
		return live ? t("devicesSummary", devices.filter((item) => item.online).length, devices.length) : undefined;
	};
	const unused = enabled && !readOnly && isUnused(overview);
	// 放在入口之外：启用入口在别处获得授权后消失，提示仍须显示。
	const enabling = useAsk<true>(
		"enable",
		JSON.stringify([unused, overview?.device, overview?.transport]),
		notify,
		overview?.grants,
	);
	// 所在区域已展开时在原处提示，否则显示在该区域的标题行下方。
	const noticeBelow = (id: FoldId) =>
		notice !== undefined && foldOf(notice.at) === id && open[id] !== true ? <NoticeLine notice={notice} /> : null;
	const toggle = (id: FoldId) => (next: boolean) => {
		if (id === "sessions") setAddFocus(0);
		if (!next && notice !== undefined && foldOf(notice.at) === id) setNotice(undefined);
		setOpen((before) => ({ ...before, [id]: next }));
	};
	const shared = { manage, readOnly, write, saving, notice, notify };
	return (
		<div className={styles.groups}>
			<div data-chronicle-status={overview?.status}>
				<StatusLine
					disabled={manualPending || saving !== undefined}
					failed={failure !== undefined}
					now={now}
					overview={overview}
					onRefresh={() => void refresh(true)}
				/>
			</div>
			<ErrorLine text={failure} />
			<ErrorLine text={overview?.problem || undefined} />
			{overview?.status === "disabled" ? <RowNote>{t("setup")}</RowNote> : null}
			{enabled ? (
				<>
					<Attention {...shared} progress={overview.progress} />
					{unused ? (
						<Enable
							{...shared}
							ask={enabling}
							overview={overview}
							onExclude={() => {
								setAddFocus((count) => count + 1);
								setOpen((before) => ({ ...before, sessions: true }));
							}}
						/>
					) : null}
					{notice?.at === "enable" ? <NoticeLine notice={notice} /> : null}
					{query === undefined ? null : (
						<SearchFold
							ownDevice={overview.device}
							query={query}
							stale={JSON.stringify([purges, overview.grants.map((grant) => grant.session)])}
							open={open.search === true}
							onChange={toggle("search")}
						/>
					)}
					<SessionsFold
						{...shared}
						addFocus={addFocus}
						overview={overview}
						open={open.sessions === true}
						onChange={toggle("sessions")}
						onForgot={() => setPurges((count) => count + 1)}
					/>
					{noticeBelow("sessions")}
					<Fold id="sync" title={t("foldSync")} summary={syncSummary(overview)} open={open.sync === true} onChange={toggle("sync")}>
						{open.sync ? <SyncDetails {...shared} live={live} now={now} overview={overview} /> : null}
					</Fold>
					{noticeBelow("sync")}
					<Fold
						id="advanced"
						title={t("foldAdvanced")}
						summary={t("accessSummary", overview.defaults.archive, overview.defaults.read)}
						open={open.advanced === true}
						onChange={toggle("advanced")}
					>
						{open.advanced ? <Advanced {...shared} overview={overview} /> : null}
					</Fold>
					{noticeBelow("advanced")}
				</>
			) : null}
		</div>
	);
}
