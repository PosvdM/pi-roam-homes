import { Button, Heading, IconButton, Message } from "@earendil-works/elanor-react";
import { ArrowBackIcon, ErrorLine, RowNote, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	BranchGap,
	BranchMarker,
	BranchMode,
	boundaryTop,
	ConnectionMarker,
	placeConnections,
	type Route,
	useConnections,
} from "./connections-view.tsx";
import styles from "./page.module.css";
import type { BranchPage, MessageCursor, MessagesPage, PageMessage } from "./page-kind.ts";
import { Retention } from "./page-retention.tsx";
import {
	archiveKey,
	Blank,
	type Curate,
	cursorOf,
	Filters,
	keyOf,
	Listing,
	Marked,
	PAGE_SIZE,
	Removed,
	termsOf,
	useKeepPlace,
	usePoll,
	useReading,
	type View,
	words,
} from "./page-shared.tsx";

/** 重新定位的目标。每次定位使用新对象，以便重复跳到同一处。 */
type Landing = { readonly to: "start" | "end" | "match" } | { readonly to: "boundary"; readonly entry: number };
/** `path` 和 `complete` 仅在只看一个分支时存在。 */
type Loaded = MessagesPage & Partial<Pick<BranchPage, "path" | "complete">>;
type Shown = Loaded & { readonly landing: Landing; readonly lost: boolean };
type Busy = "jump" | "older" | "newer";

const SETTLE_MS = 1000;
/** 命中位置上方留出的比例，便于看到前文。 */
const LEAD = 0.3;
const PERSON = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

const compare = (a: MessageCursor, b: MessageCursor) =>
	a.entry - b.entry || (a.conversation < b.conversation ? -1 : a.conversation > b.conversation ? 1 : 0);
const has = (messages: readonly PageMessage[], cursor: MessageCursor) => messages.some((message) => compare(message, cursor) === 0);
const cursorFrom = (key: string | undefined): MessageCursor | undefined => {
	const [, entry, conversation] = /^(\d{1,16})~(.{1,100})$/u.exec(key ?? "") ?? [];
	return entry === undefined || conversation === undefined ? undefined : { entry: Number(entry), conversation };
};
/** 宿主恢复位置时所需的消息，即滚动容器上次显示的第一条。 */
const wantedOf = (element: HTMLElement | null) => cursorFrom(element?.dataset.scrollWanted);
/** 可见区域中的第一条消息，与 `useKeepPlace` 保持位置所用的相同。 */
const visibleOf = (element: HTMLElement | null) => {
	const top = element?.getBoundingClientRect().top ?? 0;
	const rows = [...(element?.querySelectorAll<HTMLElement>("[data-scroll-anchor]") ?? [])];
	return cursorFrom(rows.find((row) => row.getBoundingClientRect().bottom > top)?.dataset.scrollAnchor);
};

type ReaderProps = {
	readonly view: View;
	readonly curate: Curate | undefined;
	readonly refuse: () => void;
	readonly back: () => void;
	readonly device: string;
	readonly session: string;
	readonly cursor: MessageCursor | undefined;
	/** 只看一个分支。`entry` 是要定位的边界编号，没有时从最新消息开始。 */
	readonly branch: { readonly conversation: string; readonly entry: number | undefined } | undefined;
	readonly go: (place: Route) => void;
};

/** 一个会话的原文。从搜索结果打开时定位到命中的消息，从接续事件打开时定位到交接的边界，否则从最新消息开始。 */
export function Reader({ view, curate, refuse, back, device, session, cursor, branch: only, go }: ReaderProps) {
	const { t } = useMessages(words);
	const [{ query }] = usePageSlot(Filters);
	const [, setListing] = usePageSlot(Listing);
	const [removals, setRemovals] = usePageSlot(Removed);
	const archive = archiveKey({ device, session });
	const removed = removals.includes(archive);
	const [shown, setShown] = useState<Shown>();
	const [failure, setFailure] = useState<string>();
	const [busy, setBusy] = useState<Busy>();
	const scroller = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const reading = useReading(view, refuse);
	const connecting = useRef<() => void>(undefined);
	const connections = useConnections(view, refuse, device, session, connecting);
	const drawn = useMemo(() => [shown, connections], [shown, connections]);
	const keep = useKeepPlace(scroller, drawn);
	useLayoutEffect(() => {
		connecting.current = keep;
	}, [keep]);
	const conversation = only?.conversation;
	const boundary = only?.entry;
	/** 只采用最近一次读取的结果。 */
	const version = useRef(0);
	const pending = useRef(false);
	const latest = useRef(shown);
	useLayoutEffect(() => {
		latest.current = shown;
	}, [shown]);

	const read = useCallback(
		async (kind: Busy | undefined, next: (ask: Ask) => Promise<Shown | undefined>) => {
			version.current += 1;
			const token = version.current;
			pending.current = true;
			setBusy(kind);
			const answer = await reading((ctx) =>
				next((direction, from) => {
					const query = { device, session, direction, limit: PAGE_SIZE, ...(from === undefined ? {} : { cursor: from }) };
					return conversation === undefined ? view.messages(query, ctx) : view.branch({ ...query, conversation }, ctx);
				}),
			);
			if (version.current !== token) return;
			pending.current = false;
			setBusy(undefined);
			if (answer.kind === "failed") return setFailure(answer.error);
			setFailure(undefined);
			if (answer.value === undefined) return;
			if (answer.value.landing !== latest.current?.landing) return setShown(answer.value);
			const visible = visibleOf(scroller.current);
			// 正在看的消息已不在内容中时，停在它原来的位置附近。
			if (visible !== undefined && !has(answer.value.messages, visible))
				return setShown({ ...answer.value, landing: { to: "boundary", entry: visible.entry } });
			keep();
			setShown(answer.value);
		},
		[reading, view, device, session, conversation, keep],
	);

	const match = cursor?.entry;
	const branch = cursor?.conversation;
	const start = useCallback(
		() =>
			read("jump", async (ask) => {
				if (match !== undefined && branch !== undefined) {
					const target = { entry: match, conversation: branch };
					const page = await ask("around", target);
					if (!page.ready || has(page.messages, target)) return { ...page, landing: { to: "match" }, lost: false };
				}
				if (conversation !== undefined && boundary !== undefined && boundary > 0) {
					const page = await ask("around", { entry: boundary, conversation });
					return { ...page, landing: { to: "boundary", entry: boundary }, lost: false };
				}
				const page = await ask("older");
				const wanted = wantedOf(scroller.current);
				if (wanted !== undefined && !has(page.messages, wanted)) {
					const there = await ask("around", wanted);
					if (has(there.messages, wanted)) return { ...there, landing: { to: "end" }, lost: false };
				}
				return { ...page, landing: { to: "end" }, lost: match !== undefined };
			}),
		[read, match, branch, conversation, boundary],
	);
	useEffect(() => {
		if (removed) return setShown(undefined);
		void start();
		return () => {
			version.current += 1;
			pending.current = false;
		};
	}, [start, removed]);
	useEffect(() => {
		// 列表行已移除，焦点回到页面。移到正文后可直接用键盘滚动。
		if (document.activeElement === document.body) scroller.current?.focus({ preventScroll: true });
	}, []);

	const jump = (to: "start" | "end") =>
		read("jump", async (ask) => ({ ...(await ask(to === "start" ? "newer" : "older")), landing: { to }, lost: false }));
	const extend = (direction: "older" | "newer") => {
		const now = latest.current;
		const edge = now?.messages.at(direction === "older" ? 0 : -1);
		if (now === undefined || edge === undefined) return;
		void read(direction, async (ask) => {
			const page = await ask(direction, cursorOf(edge));
			if (!page.ready) return { ...now, ...page };
			if (!samePath(page, now)) {
				const again = await reread(ask, now, direction);
				return again && { ...again, landing: now.landing, lost: now.lost };
			}
			const fresh = page.messages.filter((message) => !has(now.messages, message));
			// 已显示的内容没有重新读取，收录状态也沿用原有的，操作时由服务端发现变化。
			return direction === "older"
				? { ...now, messages: [...fresh, ...now.messages], hasBefore: page.hasBefore }
				: { ...now, messages: [...now.messages, ...fresh], hasAfter: page.hasAfter };
		});
	};
	const refresh = () => {
		const now = latest.current;
		const last = now?.messages.at(-1);
		if (now === undefined || last === undefined || !now.ready) return start();
		if (conversation !== undefined)
			return read(undefined, async (ask) => {
				const page = await reread(ask, now);
				return page === undefined || unchanged(now, page) ? undefined : { ...page, landing: now.landing, lost: now.lost };
			});
		return read(undefined, async (ask) => {
			const page = await ask("around", cursorOf(last));
			if (!page.ready) return { ...now, ...page };
			// 末条已撤回或整个会话已禁录，原有内容不再可信，改为重新读取。
			if (!has(page.messages, last)) return { ...(await ask("older")), landing: { to: "end" }, lost: false };
			return merge(now, page, last);
		});
	};
	usePoll(() => {
		if (!pending.current && !removed) void refresh();
	});
	const discard = (byReader: boolean) => {
		version.current += 1;
		if (byReader) setRemovals((before) => (before.includes(archive) ? before : [...before, archive]));
		setListing((before) => before && { ...before, sessions: before.sessions.filter((row) => archiveKey(row) !== archive) });
	};

	const landing = shown?.landing;
	useLayoutEffect(() => {
		const { current: element } = scroller;
		const { current: body } = content;
		if (landing === undefined || element === null || body === null) return;
		if (element.dataset.restoring !== undefined) return;
		let made: number | undefined;
		const stop = () => {
			sizes.disconnect();
			clearTimeout(timer);
			for (const type of PERSON) element.removeEventListener(type, stop);
		};
		// 字体和长消息的折叠会改变高度，短时间内重新定位，直到读者操作或宿主移动了页面。
		const go = () => {
			if (made !== undefined && Math.abs(element.scrollTop - made) > 1) return stop();
			element.scrollTop =
				landing.to === "start"
					? 0
					: landing.to === "end"
						? element.scrollHeight
						: landing.to === "boundary"
							? boundaryTop(element, landing.entry)
							: matchTop(element);
			made = element.scrollTop;
		};
		const sizes = new ResizeObserver(go);
		const timer = setTimeout(stop, SETTLE_MS);
		go();
		sizes.observe(body);
		for (const type of PERSON) element.addEventListener(type, stop, { passive: true });
		return stop;
	}, [landing]);

	// 删除后立即停止显示正文，不等缓存清除。
	const messages = removed ? [] : (shown?.messages ?? []);
	const terms = termsOf(query);
	const events = useMemo(() => (shown === undefined ? undefined : placeConnections(connections, shown)), [connections, shown]);
	const eventsAt = (index: number) =>
		events
			?.get(index)
			?.map((connection) => <ConnectionMarker key={`${connection.id}~${connection.side}`} connection={connection} go={go} />);
	const branched = conversation === undefined && messages.some((message) => message.conversation !== messages[0]?.conversation);
	const branchOnly =
		({ conversation, entry }: PageMessage) =>
		() =>
			go({ kind: "branch", device, session, conversation, entry });
	return (
		<div className={styles.page} data-chronicle-page="session">
			<header className={styles.head}>
				<IconButton aria-label={t("back")} data-chronicle-back="" density="default" hierarchy="tertiary" onClick={back}>
					<ArrowBackIcon />
				</IconButton>
				<div className={styles.names}>
					{/* 会话失效或档案不可用时没有标题可显示，只保留来源。 */}
					{removed || (shown !== undefined && messages.length === 0) ? null : (
						<Heading className={styles.title} level={2} size={5}>
							{shown === undefined ? t("loading") : shown.title || t("untitled")}
						</Heading>
					)}
					<span className={styles.source}>{t("source", device, session.slice(0, 8))}</span>
				</div>
				{messages.length === 0 ? null : (
					<div className={styles.jumps}>
						<Button
							data-chronicle-first=""
							density="compact"
							disabled={busy !== undefined}
							focusableWhenDisabled
							hierarchy="tertiary"
							onClick={() => void jump("start")}
						>
							{t("first")}
						</Button>
						<Button
							data-chronicle-latest=""
							density="compact"
							disabled={busy !== undefined}
							focusableWhenDisabled
							hierarchy="tertiary"
							onClick={() => void jump("end")}
						>
							{t("latest")}
						</Button>
					</div>
				)}
			</header>
			{shown === undefined || messages.length === 0 ? null : (
				<Retention
					curate={curate}
					device={device}
					info={shown.retention}
					reload={(all) => (all ? jump("end") : refresh())}
					session={session}
					title={shown.title || t("untitled")}
					onGone={discard}
				/>
			)}
			{failure === undefined || removed ? null : (
				<div className={styles.failure}>
					<ErrorLine text={failure} />
					{shown === undefined ? (
						<Button density="compact" hierarchy="secondary" onClick={() => void start()}>
							{t("retry")}
						</Button>
					) : null}
				</div>
			)}
			{conversation === undefined || messages.length === 0 ? null : (
				<BranchMode onAll={() => go({ kind: "session", device, session })} />
			)}
			{shown?.lost && messages.length > 0 ? <RowNote>{t("lost")}</RowNote> : null}
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: 键盘用户需要能滚动正文。 */}
			<section ref={scroller} aria-busy={busy !== undefined} aria-label={t("messages")} className={styles.scroller} tabIndex={0}>
				<div ref={content} className={styles.column} data-selectable="">
					{removed ? (
						<Blank state="removed" title={t("removed")} note={t("removedNote")}>
							<Button hierarchy="secondary" onClick={back}>
								{t("back")}
							</Button>
						</Blank>
					) : shown === undefined ? null : !shown.ready ? (
						<Blank state="unready" title={t("unready")} note={t("unreadyNote")}>
							<Button hierarchy="secondary" onClick={() => void start()}>
								{t("retry")}
							</Button>
						</Blank>
					) : messages.length === 0 ? (
						<Blank state="gone" title={t("gone")} note={t("goneNote")} />
					) : (
						<>
							{shown.hasBefore ? (
								<div className={styles.edge}>
									<Button data-chronicle-older="" hierarchy="tertiary" pending={busy === "older"} onClick={() => extend("older")}>
										{t("older")}
									</Button>
								</div>
							) : null}
							<div className={styles.messages} data-chronicle-messages="">
								{shown.complete === false && !shown.hasBefore ? <BranchGap /> : null}
								{branched ? <BranchMarker onOnly={branchOnly(messages[0] as PageMessage)} /> : null}
								{messages.map((message, index) => {
									const before = messages[index - 1];
									const hit = cursor !== undefined && compare(message, cursor) === 0;
									return (
										<Fragment key={keyOf(message)}>
											{eventsAt(index)}
											{branched && before !== undefined && before.conversation !== message.conversation ? (
												<BranchMarker label={t("branch")} onOnly={branchOnly(message)} />
											) : null}
											<MessageRow hit={hit} message={message} terms={hit ? terms : NO_TERMS} />
										</Fragment>
									);
								})}
								{eventsAt(messages.length)}
							</div>
							{shown.hasAfter ? (
								<div className={styles.edge}>
									<Button data-chronicle-newer="" hierarchy="tertiary" pending={busy === "newer"} onClick={() => extend("newer")}>
										{t("newer")}
									</Button>
								</div>
							) : null}
						</>
					)}
				</div>
			</section>
		</div>
	);
}

type Ask = (direction: "older" | "newer" | "around", cursor?: MessageCursor) => Promise<Loaded>;
const NO_TERMS: readonly string[] = [];

const samePath = (a: Loaded, b: Loaded) => a.complete === b.complete && JSON.stringify(a.path) === JSON.stringify(b.path);
const unchanged = (a: Loaded, b: Loaded) =>
	samePath(a, b) &&
	a.hasBefore === b.hasBefore &&
	a.hasAfter === b.hasAfter &&
	a.title === b.title &&
	JSON.stringify(a.retention) === JSON.stringify(b.retention) &&
	a.messages.length === b.messages.length &&
	a.messages.every((message, index) => {
		const other = b.messages[index] as PageMessage;
		return compare(message, other) === 0 && message.text === other.text;
	});

/**
 * 重新读取单分支已显示的整个范围。父对话的消息和分支来源可能晚于分支到达，也可能撤回，变化不限于末尾，因此不与原有内容拼接。
 * 某一侧原来就有未显示的消息时，不在读者未操作时扩大范围；`toward` 是读者要求继续显示的方向。
 * 分页读取期间路径又有变化时返回 `undefined`，留待下次更新。
 */
async function reread(ask: Ask, now: Loaded, toward?: "older" | "newer"): Promise<Loaded | undefined> {
	const top = now.messages[0] as PageMessage;
	const last = now.messages.at(-1) as PageMessage;
	let page = await ask("around", cursorOf(last));
	for (;;) {
		const first = page.messages[0];
		const end = page.messages.at(-1);
		if (!page.ready || first === undefined || end === undefined) return page;
		const before = compare(first, top);
		const after = compare(end, last);
		const older = page.hasBefore && (before > 0 || (before === 0 && toward === "older"));
		const newer = page.hasAfter && (after < 0 || (after === 0 && (toward === "newer" || !now.hasAfter)));
		if (!older && !newer) break;
		const next = await ask(older ? "older" : "newer", cursorOf(older ? first : end));
		if (!next.ready) return next;
		if (next.messages.length === 0 || !samePath(next, page)) return undefined;
		page = older
			? { ...page, messages: [...next.messages, ...page.messages], hasBefore: next.hasBefore }
			: { ...page, messages: [...page.messages, ...next.messages], hasAfter: next.hasAfter };
	}
	const within = page.messages.filter(
		(message) =>
			(!now.hasBefore || toward === "older" || compare(message, top) >= 0) &&
			(!now.hasAfter || toward === "newer" || compare(message, last) <= 0),
	);
	// 原有范围内的消息可能已全部撤回。
	const messages = within.length > 0 ? within : page.messages;
	return {
		...page,
		messages,
		hasBefore: page.hasBefore || messages[0] !== page.messages[0],
		hasAfter: page.hasAfter || messages.at(-1) !== page.messages.at(-1),
	};
}

/** 用末条附近的最新内容更新原时间线中已显示的消息。内容未变时返回 `undefined`，避免重画。 */
function merge(now: Shown, page: Loaded, last: PageMessage): Shown | undefined {
	const first = page.messages[0] as PageMessage;
	const top = now.messages[0] as PageMessage;
	const messages = [
		...now.messages.filter((message) => compare(message, first) < 0),
		// 已有更晚的消息未显示时，不在读者未操作时追加。
		...page.messages.filter((message) => compare(message, top) >= 0 && (!now.hasAfter || compare(message, last) <= 0)),
	];
	const hasAfter = now.hasAfter ? page.hasAfter || page.messages.some((message) => compare(message, last) > 0) : page.hasAfter;
	const next = { ...now, title: page.title, retention: page.retention, messages, hasAfter };
	return unchanged(now, next) ? undefined : next;
}

/** 使命中的关键词停在可见区域上部。超长消息的命中处可能离开头很远。 */
function matchTop(element: HTMLElement): number {
	const row = element.querySelector("[data-chronicle-hit]");
	const mark = row?.querySelector("[data-chronicle-mark]") ?? row;
	if (!mark) return element.scrollHeight;
	return element.scrollTop + mark.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientHeight * LEAD;
}

type RowProps = { readonly message: PageMessage; readonly hit: boolean; readonly terms: readonly string[] };

/** 正文一律按纯文本显示，不解析 Markdown、HTML 和链接，也不加载图片。 */
const MessageRow = memo(function MessageRow({ message, hit, terms }: RowProps) {
	const { t } = useMessages(words);
	const { role, at, text } = message;
	const shared = {
		"data-chronicle-hit": hit ? "" : undefined,
		"data-chronicle-message": role,
		"data-scroll-anchor": keyOf(message),
	};
	const info = (
		<span className={styles.info}>
			{hit ? <span className={styles.hit}>{t("match")}</span> : null}
			<span>{t(role)}</span>
			<time dateTime={new Date(at).toISOString()}>{t("at", at)}</time>
		</span>
	);
	const body = (
		<div className={styles.text} dir="auto">
			<Marked terms={terms} text={text} />
		</div>
	);
	return (
		<Message.Root {...shared} className={styles.message} align={role === "user" ? "end" : "start"} aria-label={t(role)}>
			{info}
			{role === "user" ? <Message.Bubble className={styles.bubble}>{body}</Message.Bubble> : body}
		</Message.Root>
	);
});
