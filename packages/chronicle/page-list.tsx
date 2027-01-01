import { Button } from "@earendil-works/elanor-react";
import type { EpochMs } from "@earendil-works/pi-roam/v1";
import {
	ChatBubbleIcon,
	ChoiceRow,
	ErrorLine,
	PickRow,
	RowList,
	RowNote,
	SearchField,
	useMessages,
	usePageSlot,
} from "@earendil-works/pi-roam/v1/web";
import { TimeAgo } from "@earendil-works/pi-roam/v1/web/sessions";
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import styles from "./page.module.css";
import type { SessionSummary } from "./page-kind.ts";
import {
	archiveKey,
	Blank,
	Filters,
	keptOf,
	Listing,
	Marked,
	PAGE_SIZE,
	QUERY_MAX,
	Removed,
	termsOf,
	useKeepPlace,
	usePoll,
	useReading,
	type View,
	words,
} from "./page-shared.tsx";

const SEARCH_DELAY_MS = 250;

type ListProps = {
	readonly view: View;
	readonly refuse: () => void;
	readonly open: (session: SessionSummary) => void;
	/** 离开列表时记录位置和打开的会话，返回后使用一次。 */
	readonly left: RefObject<{ readonly top: number; readonly key: string } | undefined>;
};

/** 各设备的会话，最近有消息的在前。 */
export function SessionList({ view, refuse, open, left }: ListProps) {
	const { t } = useMessages(words);
	const [{ query, device }, setFilters] = usePageSlot(Filters);
	const [listing, setListing] = usePageSlot(Listing);
	const [removed] = usePageSlot(Removed);
	const [text, setText] = useState(query);
	const [failure, setFailure] = useState<string>();
	const [loadingMore, setLoadingMore] = useState(false);
	const scroller = useRef<HTMLDivElement>(null);
	const reading = useReading(view, refuse);
	const keep = useKeepPlace(scroller, listing);
	const key = JSON.stringify([query, device]);
	/** 只采用最近一次读取的结果。 */
	const version = useRef(0);
	const busy = useRef(false);
	const shown = useRef(listing);
	useLayoutEffect(() => {
		shown.current = listing;
	}, [listing]);

	const load = useCallback(
		async (more: boolean) => {
			version.current += 1;
			const token = version.current;
			busy.current = true;
			setLoadingMore(more);
			const before = shown.current?.key === key ? shown.current.sessions : [];
			// 刷新时重新读取已显示的各页，撤回的会话随之消失。
			const goal = more ? before.length + 1 : before.length;
			const answer = await reading(async (ctx) => {
				const found = new Map((more ? before : []).map((row) => [archiveKey(row), row]));
				for (;;) {
					const last = [...found.values()].at(-1);
					const page = await view.sessions(
						{
							limit: PAGE_SIZE,
							...(query === "" ? {} : { query }),
							...(device === "" ? {} : { device }),
							...(last === undefined ? {} : { before: { at: last.at, device: last.device, session: last.session } }),
						},
						ctx,
					);
					const size = found.size;
					for (const row of page.sessions) if (!found.has(archiveKey(row))) found.set(archiveKey(row), row);
					const done = !page.ready || !page.more || found.size === size || found.size >= goal;
					if (done || version.current !== token) return { ...page, key, sessions: [...found.values()] };
				}
			});
			if (version.current !== token) return;
			busy.current = false;
			setLoadingMore(false);
			if (answer.kind === "failed") return setFailure(answer.error);
			setFailure(undefined);
			// 停在顶部时显示新到的会话，否则保持正在看的位置。
			if (shown.current?.key === key && (scroller.current?.scrollTop ?? 0) > 0) keep();
			setListing(answer.value);
		},
		[reading, view, key, query, device, keep, setListing],
	);
	useEffect(() => {
		void load(false);
		return () => {
			version.current += 1;
			busy.current = false;
		};
	}, [load]);
	usePoll(() => {
		if (!busy.current) void load(false);
	});
	useEffect(() => {
		const wanted = text.trim();
		if (wanted === query) return;
		const timer = setTimeout(() => setFilters((now) => ({ ...now, query: wanted })), SEARCH_DELAY_MS);
		return () => clearTimeout(timer);
	}, [text, query, setFilters]);

	const filtered = useRef(key);
	useLayoutEffect(() => {
		if (filtered.current === key) return;
		filtered.current = key;
		scroller.current?.scrollTo({ top: 0, behavior: "instant" });
	}, [key]);
	useLayoutEffect(() => {
		const { current: element } = scroller;
		const { current: place } = left;
		left.current = undefined;
		if (element === null || place === undefined) return;
		element.scrollTop = place.top;
		element.querySelector<HTMLElement>(`[data-scroll-anchor="${CSS.escape(place.key)}"]`)?.focus({ preventScroll: true });
	}, [left]);

	const choose = useCallback(
		(row: SessionSummary) => {
			left.current = { top: scroller.current?.scrollTop ?? 0, key: archiveKey(row) };
			open(row);
		},
		[left, open],
	);
	const terms = useMemo(() => termsOf(query), [query]);
	const sessions = (listing?.sessions ?? []).filter((row) => !removed.includes(archiveKey(row)));
	const devices = listing?.devices ?? [];
	// 所选设备的内容全部撤回后仍列出该设备，以便改选。
	const options = ["", ...devices, ...(device === "" || devices.includes(device) ? [] : [device])];
	const settled = listing !== undefined && listing.key === key;
	if (listing?.ready === false)
		return (
			<Blank state="unready" title={t("unready")} note={t("unreadyNote")}>
				<Button hierarchy="secondary" onClick={() => void load(false)}>
					{t("retry")}
				</Button>
			</Blank>
		);
	return (
		<div className={styles.page} data-chronicle-page="list">
			<div className={styles.filters}>
				<SearchField
					autoFocus={false}
					clearLabel={t("clear")}
					data={{ "data-chronicle-browse-query": "" }}
					placeholder={t("search")}
					value={text}
					onChange={(value) => setText(value.slice(0, QUERY_MAX))}
				/>
				{options.length > 1 ? (
					<RowList>
						<PickRow
							data={{ "data-chronicle-browse-device": "" }}
							label={t("device")}
							options={options.map((value) => ({ value, label: value === "" ? t("allDevices") : value }))}
							presentation="dropdown"
							value={device}
							onPick={(value) => setFilters((now) => ({ ...now, device: value }))}
						/>
					</RowList>
				) : null}
			</div>
			{failure === undefined ? null : (
				<div className={styles.failure}>
					<ErrorLine text={failure} />
					<Button density="compact" hierarchy="secondary" onClick={() => void load(false)}>
						{t("retry")}
					</Button>
				</div>
			)}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: 键盘用户需要能滚动列表。 */}
			<section ref={scroller} aria-busy={!settled} aria-label={t("sessions")} className={styles.scroller} tabIndex={0}>
				<div className={styles.column}>
					{listing === undefined ? (
						failure === undefined ? (
							<RowNote>{t("loading")}</RowNote>
						) : null
					) : sessions.length > 0 ? (
						<RowList data={{ "data-chronicle-sessions": "" }}>
							{sessions.map((row) => (
								<SessionRow key={archiveKey(row)} row={row} terms={terms} onOpen={choose} />
							))}
						</RowList>
					) : !settled ? (
						<RowNote>{t("loading")}</RowNote>
					) : query === "" && device === "" ? (
						<Blank state="empty" title={t("empty")} note={t("emptyNote")} />
					) : (
						<Blank state="no-match" title={t("noMatch")} note={t("noMatchNote")} />
					)}
					{settled && listing.more ? (
						<div className={styles.edge}>
							<Button data-chronicle-more="" hierarchy="tertiary" pending={loadingMore} onClick={() => void load(true)}>
								{t("moreSessions")}
							</Button>
						</div>
					) : null}
				</div>
			</section>
		</div>
	);
}

type RowProps = {
	readonly row: SessionSummary;
	readonly terms: readonly string[];
	readonly onOpen: (row: SessionSummary) => void;
};

const SessionRow = memo(function SessionRow({ row, terms, onOpen }: RowProps) {
	const { t } = useMessages(words);
	return (
		<ChoiceRow
			data={{ "data-chronicle-session": row.session, "data-scroll-anchor": archiveKey(row) }}
			Icon={ChatBubbleIcon}
			name={row.title ? <Marked terms={terms} text={row.title} /> : t("untitled")}
			description={
				<>
					<span className={styles.preview}>
						<Marked terms={terms} text={row.preview} />
					</span>
					<span className={styles.facts}>{t("facts", row.device, row.count, t(keptOf(row.retention)))}</span>
				</>
			}
			end={<TimeAgo at={row.at as EpochMs} className={styles.time} title={t("at", row.at)} />}
			onChoose={() => onOpen(row)}
		/>
	);
});
