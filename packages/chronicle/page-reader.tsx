import { Button, Heading, IconButton, Marker, Message } from "@earendil-works/elanor-react";
import { ArrowBackIcon, ErrorLine, RowNote, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "./page.module.css";
import type { MessageCursor, MessagesPage, PageMessage } from "./page-kind.ts";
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
type Landing = { readonly to: "start" | "end" | "match" };
type Shown = MessagesPage & { readonly landing: Landing; readonly lost: boolean };
type Busy = "jump" | "older" | "newer";

const SETTLE_MS = 1000;
/** 命中位置上方留出的比例，便于看到前文。 */
const LEAD = 0.3;
const PERSON = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

const compare = (a: MessageCursor, b: MessageCursor) =>
	a.entry - b.entry || (a.conversation < b.conversation ? -1 : a.conversation > b.conversation ? 1 : 0);
const has = (messages: readonly PageMessage[], cursor: MessageCursor) => messages.some((message) => compare(message, cursor) === 0);
/** 宿主恢复位置时所需的消息，即滚动容器上次显示的第一条。 */
const wantedOf = (element: HTMLElement | null): MessageCursor | undefined => {
	const [, entry, conversation] = /^(\d{1,16})~(.{1,100})$/u.exec(element?.dataset.scrollWanted ?? "") ?? [];
	return entry === undefined || conversation === undefined ? undefined : { entry: Number(entry), conversation };
};

type ReaderProps = {
	readonly view: View;
	readonly curate: Curate | undefined;
	readonly refuse: () => void;
	readonly back: () => void;
	readonly device: string;
	readonly session: string;
	readonly cursor: MessageCursor | undefined;
};

/** 一个会话的原文。从搜索结果打开时定位到命中的消息，否则从最新消息开始。 */
export function Reader({ view, curate, refuse, back, device, session, cursor }: ReaderProps) {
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
	const keep = useKeepPlace(scroller, shown);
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
				next((direction, from) =>
					view.messages({ device, session, direction, limit: PAGE_SIZE, ...(from === undefined ? {} : { cursor: from }) }, ctx),
				),
			);
			if (version.current !== token) return;
			pending.current = false;
			setBusy(undefined);
			if (answer.kind === "failed") return setFailure(answer.error);
			setFailure(undefined);
			if (answer.value === undefined) return;
			if (answer.value.landing === latest.current?.landing) keep();
			setShown(answer.value);
		},
		[reading, view, device, session, keep],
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
				const page = await ask("older");
				const wanted = wantedOf(scroller.current);
				if (wanted !== undefined && !has(page.messages, wanted)) {
					const there = await ask("around", wanted);
					if (has(there.messages, wanted)) return { ...there, landing: { to: "end" }, lost: false };
				}
				return { ...page, landing: { to: "end" }, lost: match !== undefined };
			}),
		[read, match, branch],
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
			element.scrollTop = landing.to === "start" ? 0 : landing.to === "end" ? element.scrollHeight : matchTop(element);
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
								{messages.map((message, index) => {
									const before = messages[index - 1];
									const hit = cursor !== undefined && compare(message, cursor) === 0;
									return (
										<Fragment key={keyOf(message)}>
											{before !== undefined && before.conversation !== message.conversation ? (
												<Marker.Root data-chronicle-branch="">
													<Marker.Label>{t("branch")}</Marker.Label>
												</Marker.Root>
											) : null}
											<MessageRow hit={hit} message={message} terms={hit ? terms : NO_TERMS} />
										</Fragment>
									);
								})}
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

type Ask = (direction: "older" | "newer" | "around", cursor?: MessageCursor) => Promise<MessagesPage>;
const NO_TERMS: readonly string[] = [];

/** 用末条附近的最新内容更新已显示的消息。内容未变时返回 `undefined`，避免重画。 */
function merge(now: Shown, page: MessagesPage, last: PageMessage): Shown | undefined {
	const first = page.messages[0] as PageMessage;
	const top = now.messages[0] as PageMessage;
	const messages = [
		...now.messages.filter((message) => compare(message, first) < 0),
		// 已有更晚的消息未显示时，不在读者未操作时追加。
		...page.messages.filter((message) => compare(message, top) >= 0 && (!now.hasAfter || compare(message, last) <= 0)),
	];
	const hasAfter = now.hasAfter ? page.hasAfter || page.messages.some((message) => compare(message, last) > 0) : page.hasAfter;
	const same =
		hasAfter === now.hasAfter &&
		page.title === now.title &&
		JSON.stringify(page.retention) === JSON.stringify(now.retention) &&
		messages.length === now.messages.length &&
		messages.every((message, index) => {
			const old = now.messages[index];
			return old !== undefined && compare(old, message) === 0 && old.text === message.text;
		});
	return same ? undefined : { ...now, title: page.title, retention: page.retention, messages, hasAfter };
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
