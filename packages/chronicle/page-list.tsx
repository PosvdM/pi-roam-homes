import { Button } from "@earendil-works/elanor-react";
import {
	CloseSmallIcon,
	ErrorLine,
	RowNote,
	SearchIcon,
	useAction,
	useMessages,
	usePageSlot,
} from "@earendil-works/pi-roam/v1/web";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Continuation } from "../core/homes.ts";
import styles from "./page.module.css";
import type { SessionSummary } from "./page-kind.ts";
import { dayKeyOf, formatDayHeader } from "./page-list-format.ts";
import { DeviceIcon, SessionRow } from "./page-list-row.tsx";
import {
	archiveKey,
	Blank,
	Filters,
	Listing,
	PAGE_SIZE,
	QUERY_MAX,
	Removed,
	ShowRetention,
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

type DayGroup = {
	readonly key: string;
	readonly at: number;
	readonly rows: SessionSummary[];
};

/** 仅按已确认的接续关联提取目标会话的来源设备（最近优先），绝不凭标题或时间猜测。 */
function mapContinuedFrom(links: readonly Continuation[]): ReadonlyMap<string, string> {
	const map = new Map<string, { readonly device: string; readonly at: number }>();
	for (const link of links) {
		if (!link?.from?.device || !link?.to?.device || !link?.to?.session) continue;
		const target = archiveKey(link.to);
		const existing = map.get(target);
		if (existing === undefined || link.at > existing.at) {
			map.set(target, { device: link.from.device, at: link.at });
		}
	}
	return new Map([...map.entries()].map(([key, value]) => [key, value.device]));
}

/** 各设备的会话，按最近活动时间倒序并按本地日期分组展示。 */
export function SessionList({ view, refuse, open, left }: ListProps) {
	const { t } = useMessages(words);
	const [{ query, device }, setFilters] = usePageSlot(Filters);
	const [listing, setListing] = usePageSlot(Listing);
	const [removed] = usePageSlot(Removed);
	const [showRetention, setShowRetention] = usePageSlot(ShowRetention);
	const [text, setText] = useState(query);
	const [failure, setFailure] = useState<string>();
	const [loadingMore, setLoadingMore] = useState(false);
	/** 跨设备接续关联仅存于当前组件内存，不缓存至持久或页面槽位。 */
	const [continuedMap, setContinuedMap] = useState<ReadonlyMap<string, string>>(() => new Map());
	const scroller = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const pendingScrollTop = useRef<number | undefined>(undefined);
	const reading = useReading(view, refuse);
	const { overlap: readLinks } = useAction(view);
	const keep = useKeepPlace(scroller, listing);
	const key = JSON.stringify([query, device]);
	/** 只采用最近一次读取的结果。 */
	const version = useRef(0);
	const linksVersion = useRef(0);
	const busy = useRef(false);
	const shown = useRef(listing);
	useLayoutEffect(() => {
		shown.current = listing;
	}, [listing]);

	const loadConnections = useCallback(async () => {
		if (typeof view.connections !== "function") return;
		linksVersion.current += 1;
		const token = linksVersion.current;
		const answer = await readLinks((ctx) => view.connections({}, ctx));
		if (linksVersion.current !== token) return;
		if (answer.kind === "done" && Array.isArray(answer.value?.links)) {
			setContinuedMap(mapContinuedFrom(answer.value.links));
		} else {
			setContinuedMap((prev) => (prev.size === 0 ? prev : new Map()));
		}
	}, [readLinks, view]);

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

	useEffect(() => {
		void loadConnections();
		return () => {
			linksVersion.current += 1;
		};
	}, [loadConnections]);

	usePoll(() => {
		if (!busy.current) {
			void load(false);
			void loadConnections();
		}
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
		const top = pendingScrollTop.current;
		if (top === undefined || scroller.current === null) return;
		pendingScrollTop.current = undefined;
		scroller.current.scrollTop = top;
	});

	useLayoutEffect(() => {
		const { current: element } = scroller;
		const { current: place } = left;
		left.current = undefined;
		if (element === null || place === undefined) return;
		element.scrollTop = place.top;
		const target = element.querySelector<HTMLElement>(`[data-scroll-anchor="${CSS.escape(place.key)}"]`);
		if (target !== null) {
			target.focus({ preventScroll: true });
			const rowRect = target.getBoundingClientRect();
			const viewRect = element.getBoundingClientRect();
			if (rowRect.top < viewRect.top + 38 || rowRect.bottom > viewRect.bottom) {
				target.scrollIntoView({ block: "nearest" });
			}
		}
	}, [left]);

	const choose = useCallback(
		(row: SessionSummary) => {
			left.current = { top: scroller.current?.scrollTop ?? 0, key: archiveKey(row) };
			open(row);
		},
		[left, open],
	);

	const clearQuery = useCallback(() => {
		setText("");
		setFilters((now) => (now.query === "" ? now : { ...now, query: "" }));
		searchInput.current?.focus();
	}, [setFilters]);

	const resetFilters = useCallback(() => {
		setText("");
		setFilters({ query: "", device: "" });
		searchInput.current?.focus();
	}, [setFilters]);

	const toggleRetention = useCallback(
		(checked: boolean) => {
			pendingScrollTop.current = scroller.current?.scrollTop;
			setShowRetention(checked);
		},
		[setShowRetention],
	);

	const terms = useMemo(() => termsOf(query), [query]);
	const sessions = useMemo(() => (listing?.sessions ?? []).filter((row) => !removed.includes(archiveKey(row))), [listing, removed]);
	const devices = listing?.devices ?? [];
	// 所选设备的内容全部撤回后仍列出该设备，以便改选。
	const options = ["", ...devices, ...(device === "" || devices.includes(device) ? [] : [device])];
	const settled = listing !== undefined && listing.key === key;
	const locale = t("locale") === "en" ? "en" : "zh-Hans";
	const dayLabels = useMemo(() => ({ today: t("today"), yesterday: t("yesterday") }), [t]);
	const groups = useMemo(() => {
		const built: DayGroup[] = [];
		for (const row of sessions) {
			const dayKey = dayKeyOf(row.at);
			const last = built.at(-1);
			if (last !== undefined && last.key === dayKey) {
				last.rows.push(row);
			} else {
				built.push({ key: dayKey, at: row.at, rows: [row] });
			}
		}
		return built;
	}, [sessions]);

	if (listing?.ready === false)
		return (
			<Blank state="unready" title={t("unready")} note={t("unreadyNote")}>
				<Button hierarchy="secondary" onClick={() => void load(false)}>
					{t("retry")}
				</Button>
			</Blank>
		);

	const now = Date.now();
	return (
		<div className={`${styles.page} ${styles.listPage}`} data-chronicle-page="list">
			<div className={styles.listToolbar}>
				<div className={styles.listWrap}>
					<label className={styles.searchBox}>
						<SearchIcon aria-hidden="true" className={styles.searchIcon} />
						<input
							ref={searchInput}
							aria-label={t("search")}
							autoComplete="off"
							className={styles.searchInput}
							data-chronicle-browse-query=""
							placeholder={t("search")}
							type="search"
							value={text}
							onChange={(event) => setText(event.target.value.slice(0, QUERY_MAX))}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (event.key === "Escape" && text !== "") {
									event.preventDefault();
									clearQuery();
								} else if (event.key === "Enter") {
									event.preventDefault();
									const wanted = text.trim();
									if (wanted !== query) {
										setFilters((now) => (now.query === wanted ? now : { ...now, query: wanted }));
									} else if (sessions.length > 0 && settled) {
										const first = sessions[0];
										if (first !== undefined) choose(first);
									}
								}
							}}
						/>
						{text !== "" ? (
							<button
								aria-label={t("clear")}
								className={styles.clearButton}
								data-chronicle-browse-clear=""
								type="button"
								onClick={clearQuery}
							>
								<CloseSmallIcon aria-hidden="true" />
							</button>
						) : null}
					</label>
					{options.length > 1 ? (
						<fieldset aria-label={t("device")} className={styles.chips} data-chronicle-browse-device="">
							{options.map((value) => {
								const selected = value === device;
								return (
									<button
										key={value || "__all__"}
										aria-pressed={selected}
										className={styles.chip}
										data-chronicle-device={value}
										type="button"
										onClick={() => setFilters((now) => (now.device === value ? now : { ...now, device: value }))}
									>
										{value === "" ? null : <DeviceIcon className={styles.chipIcon} device={value} />}
										<span>{value === "" ? t("allShort") : value}</span>
									</button>
								);
							})}
						</fieldset>
					) : null}
				</div>
			</div>
			{failure === undefined ? null : (
				<div className={`${styles.failure} ${styles.listWrap}`}>
					<ErrorLine text={failure} />
					<Button density="compact" hierarchy="secondary" onClick={() => void load(false)}>
						{t("retry")}
					</Button>
				</div>
			)}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: 键盘用户需要能滚动列表。 */}
			<section ref={scroller} aria-busy={!settled} aria-label={t("sessions")} className={styles.scroller} tabIndex={0}>
				<div className={`${styles.listWrap} ${styles.listBody}`}>
					{query !== "" && settled ? (
						<div className={styles.foundBar} data-chronicle-found="">
							<output>{t("matchedCount", sessions.length, listing.more)}</output>
							<button className={styles.foundClear} data-chronicle-found-clear="" type="button" onClick={clearQuery}>
								{t("clear")}
							</button>
						</div>
					) : null}
					{listing === undefined ? (
						failure === undefined ? (
							<RowNote>{t("loading")}</RowNote>
						) : null
					) : sessions.length > 0 ? (
						<div className={styles.sessionGroups} data-chronicle-sessions="">
							{groups.map((group, index) => {
								const header = formatDayHeader(group.at, now, locale, dayLabels);
								return (
									<section className={styles.dayGroup} data-chronicle-day={group.key} key={group.key}>
										<div className={styles.dayHeader}>
											<span className={styles.dayTitle}>
												<strong className={styles.dayMain}>{header.main}</strong>
												{header.sub ? <span className={styles.daySub}>{header.sub}</span> : null}
											</span>
											{index === 0 ? (
												<label className={styles.statusToggle}>
													<input
														checked={showRetention}
														className={styles.statusCheck}
														data-chronicle-status-toggle=""
														type="checkbox"
														onChange={(event) => toggleRetention(event.target.checked)}
													/>
													<span>{t("showRetention")}</span>
												</label>
											) : null}
										</div>
										{group.rows.map((row) => (
											<SessionRow
												key={archiveKey(row)}
												continuedFrom={continuedMap.get(archiveKey(row))}
												row={row}
												showRetention={showRetention}
												terms={terms}
												onOpen={choose}
											/>
										))}
									</section>
								);
							})}
						</div>
					) : !settled ? (
						<RowNote>{t("loading")}</RowNote>
					) : query === "" && device === "" ? (
						<Blank state="empty" title={t("empty")} note={t("emptyNote")} />
					) : (
						<Blank state="no-match" title={t("noMatch")} note={t("noMatchNote")}>
							<Button data-chronicle-reset="" hierarchy="secondary" onClick={resetFilters}>
								{t("resetFilters")}
							</Button>
						</Blank>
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
