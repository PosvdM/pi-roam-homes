// 会话工作进程的采集端：把当前主对话中人类输入的文字和助手的最终回答上报给服务端。
// 提交通知只用来触发扫描，扫描起点始终取自服务端游标，因此重启、断线和漏掉的通知都不影响续读。

import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	awaitWithContext,
	type Context,
	constant,
	contribute,
	deny,
	type FacetHost,
	isChordError,
	type PiRoamPrincipal,
	type Reference,
	type RegistryValue,
	reportError,
	until,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	INPUT_ENTRY,
	inputAuthor,
	saidParts,
} from "@earendil-works/pi-roam/v1/harness";
import {
	AssistantEntry,
	type Conversation,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	type TextContent,
	WorkerBusy,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { ActivityFeed, type Batch, Feed, type Opening, oneLine, Scan } from "./feed.ts";
import { chronicle } from "./plugin.ts";
import { activityOf } from "./retention-clock.ts";

type FeedReference = Reference<typeof Feed>;
type ActivityReference = Reference<typeof ActivityFeed>;
type HarnessValue = RegistryValue<OpenHarness | undefined>;
type SettingsValue = RegistryValue<SessionSettings | null | undefined>;
type Message = Batch["messages"][number];

// 每页最多产生 32 条消息，低于 Batch 的 64 条上限。条目可能带图片和工具结果，页面过大会占用较多内存。
const PAGE_SIZE = 32;
const MAX_TEXT = 131_072;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_OPENING = 200;
// 连续失败时依次等待 1、2、4、8、16 秒，之后等待新的提交或重连。不限次数的重试会使空闲的工作进程无法退出。
const MAX_RETRIES = 5;
// 连续三次检查都空闲才退出；约 30 秒内没有空下来就放弃。
const LEAVE_INTERVAL = 500;
const LEAVE_CHECKS = 60;

const INTERRUPTED = new Error("chronicle: capture interrupted");
const STALE = new Error("chronicle: the cursor moved");

/** 在会话工作进程中注册采集。 */
export function capture(host: FacetHost<PiRoamPrincipal>): void {
	let active: Collector | undefined;
	let started = Promise.withResolvers<Collector>();
	host.serve(
		Scan,
		(_params, _principal, _admission, self) => {
			const harness = self.registry(SessionHarness);
			const runtime = self.registry(WorkerRuntime);
			const busy = self.registry(WorkerBusy);
			return {
				// Durable 的条目编号在会话内递增。记录所有分支的上界，切换主对话也不会补入授权前的文字。
				boundary: async (_, ctx) => {
					const open = await until(harness, (value) => value !== undefined, ctx);
					if (!open) throw INTERRUPTED;
					await open.ready(ctx);
					return open.durable.commit(async (tx) => {
						let cursor: Cursor | undefined;
						let last = 0;
						do {
							const page = await tx.scanConversations({}, 64, cursor);
							for (const record of page.items) last = Math.max(last, (await tx.latestEntryId(record.id)) ?? 0);
							cursor = page.next;
						} while (cursor !== undefined);
						return last;
					}, ctx);
				},
				refresh: async () => {
					active?.refresh();
					return null;
				},
				collect: async ({ release }, ctx) => {
					// 工作进程刚启动时，Scan 可能先于采集端就绪。
					const collector = active ?? (await awaitWithContext(started.promise, ctx));
					try {
						return await collector.collect(ctx);
					} finally {
						if (release) collector.leaveWhenIdle(runtime.value, busy);
					}
				},
			};
		},
		{ admit: (_, principal) => constant(principal.kind === "server" ? allow({}) : deny("仅限服务端触发补录")) },
	);
	contribute(host, chronicle.id("capture"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const busy = self.writable(0);
		self.contribute(WorkerBusy, busy);
		self.onLive(async (context) => {
			// 使用 hold：服务端未就绪时采集等待，会话照常工作。
			const feed = runtime.value.host.hold(Feed, {}, context);
			const activity = runtime.value.host.hold(ActivityFeed, {}, context);
			const collector = new Collector(feed, activity, harness, settings, (count) => busy.set(count));
			try {
				active = collector;
				started.resolve(collector);
				await collector.follow(context);
			} catch (error) {
				if (!context.abortSignal?.aborted) throw error;
			} finally {
				if (active === collector) {
					active = undefined;
					started = Promise.withResolvers();
				}
				feed.release();
				activity.release();
			}
		});
	});
}

/** 待扫描的范围：仅主对话，或主对话及其分支来源。 */
type Scope = "none" | "main" | "lineage";

/** 同一时间只运行一次扫描。扫描期间的通知合并为下一次扫描。 */
class Collector {
	readonly #feed: FeedReference;
	readonly #activity: ActivityReference;
	readonly #harness: HarnessValue;
	readonly #settings: SettingsValue;
	readonly #busy: (count: number) => void;
	#pending: Scope = "none";
	#wake = Promise.withResolvers<void>();
	#pass: ReturnType<typeof withCancel> | undefined;
	#observation: { detach(): void } | undefined;
	/** 等待完整扫描的调用。扫描被中断或还会重试时，留给下一次扫描。 */
	#waiting: PromiseWithResolvers<boolean>[] = [];
	#context: Context | undefined;

	constructor(
		feed: FeedReference,
		activity: ActivityReference,
		harness: HarnessValue,
		settings: SettingsValue,
		busy: (count: number) => void,
	) {
		this.#feed = feed;
		this.#activity = activity;
		this.#harness = harness;
		this.#settings = settings;
		this.#busy = busy;
	}

	refresh() {
		this.#request("lineage");
	}
	/** 等待一次在调用之后开始的完整扫描，返回服务端是否开启采集。重试次数用完时抛出错误。 */
	async collect(context: Context): Promise<boolean> {
		const waiter = Promise.withResolvers<boolean>();
		waiter.promise.catch(() => {});
		this.#waiting.push(waiter);
		this.#request("lineage");
		try {
			return await awaitWithContext(waiter.promise, context);
		} finally {
			this.#waiting = this.#waiting.filter((item) => item !== waiter);
		}
	}
	/**
	 * 只为补录启动的工作进程在空闲后退出，避免逐个等待 Roam 的空闲时限而积累大量进程。
	 * 空闲条件与 Roam 的 runner 相同；期间有人使用时放弃，由 runner 决定何时退出。
	 */
	leaveWhenIdle(runtime: WorkerRuntime, busy: RegistryValue<number>): void {
		const context = this.#context;
		if (!context) return;
		void (async () => {
			let quiet = 0;
			for (let i = 0; i < LEAVE_CHECKS && quiet < 3; i++) {
				await delay(LEAVE_INTERVAL, undefined, { signal: context.abortSignal });
				const { references, calls, jobs, lingering } = runtime.host.activity.value;
				quiet = references + calls + jobs + lingering + busy.value === 0 ? quiet + 1 : 0;
			}
			if (quiet >= 3 && !runtime.ending) runtime.close();
		})().catch(() => {});
	}
	async follow(context: Context): Promise<void> {
		const stops: (() => Promise<unknown>)[] = [];
		this.#context = context;
		try {
			const opened = await this.#harness.watch(context);
			stops.push(() => opened.stop());
			opened.start(async () => this.#attach());
			this.#attach();

			const choices = await this.#settings.watch(context);
			stops.push(() => choices.stop());
			let main = this.#main();
			choices.start(async () => {
				const next = this.#main();
				if (next === main) return;
				main = next;
				this.#interrupt();
				this.#request("lineage");
			});

			const connected = await this.#feed.state.watch(context);
			stops.push(() => connected.stop());
			connected.start(async (call) => {
				if (call.kind !== "value") return;
				this.#interrupt();
				if (call.value.kind === "live") this.#request("lineage");
			});

			// 可能晚于 Feed 连接，也可能一直没有。连接后补读活动时间，不中断正在进行的扫描。
			const surveying = await this.#activity.state.watch(context);
			stops.push(() => surveying.stop());
			surveying.start(async (call) => {
				if (call.kind === "value" && call.value.kind === "live") this.#request("main");
			});

			await this.#run(context);
		} finally {
			this.#observation?.detach();
			for (const waiter of this.#waiting) waiter.reject(INTERRUPTED);
			await Promise.all(stops.map((stop) => stop()));
		}
	}

	/** 当前主对话；设置未知或会话已结束时没有。 */
	#main(): ConversationKey | undefined {
		const settings = this.#settings.value;
		return settings?.known && !settings.ended ? settings.main : undefined;
	}

	#attach(): void {
		this.#interrupt();
		this.#observation?.detach();
		// 观察者在提交过程中同步调用，只能记录，不能读取 Durable。工具结果等条目留到下一条可采集消息时一并跳过。
		this.#observation = this.#harness.value?.durable.observeCommits({
			advance: ({ changes }) => {
				const main = this.#main();
				for (const change of changes) {
					if (
						change.type === "entry" &&
						conversationKey(change.value.conversationId) === main &&
						messageOf(change.value) !== undefined
					)
						this.#request("main");
				}
			},
			end: () => this.#interrupt(),
		});
		this.#request("lineage");
	}

	#request(scope: "main" | "lineage"): void {
		this.#keep(scope);
		this.#wake.resolve();
	}

	/** 保留待扫描的范围，但不唤醒。 */
	#keep(scope: "main" | "lineage"): void {
		if (this.#pending !== "lineage") this.#pending = scope;
	}

	#interrupt(): void {
		this.#pass?.cancel(INTERRUPTED);
	}

	async #run(context: Context): Promise<void> {
		let failures = 0;
		for (;;) {
			await this.#next(failures, context);
			// 重试次数用完后由通知唤醒，重新计数。
			if (failures > MAX_RETRIES) failures = 0;
			this.#wake = Promise.withResolvers();
			const open = this.#harness.value;
			const main = this.#main();
			const scope = this.#pending;
			if (scope === "none" || open === undefined || open.closing || main === undefined || this.#feed.state.value.kind !== "live") {
				// 条件恢复时的通知会再次唤醒，待扫描的范围保留到那时。
				failures = 0;
				continue;
			}

			this.#pending = "none";
			// 只有完整扫描能答复等待者。扫描期间到达的调用留给下一次。
			const waiting = scope === "lineage" ? this.#waiting.splice(0) : [];
			const pass = withCancel(context);
			this.#pass = pass;
			this.#busy(1);
			try {
				const enabled = await collect(this.#feed, open.durable, main, scope === "lineage", pass.context);
				// 未开启时保留完整范围，开启后的首次扫描可以补录分支来源。
				if (!enabled) this.#keep("lineage");
				else await this.#survey(open.durable, pass.context);
				for (const waiter of waiting) waiter.resolve(enabled);
				failures = 0;
			} catch (error) {
				this.#keep(scope);
				if (pass.context.abortSignal?.aborted) {
					failures = 0;
					this.#waiting.push(...waiting);
				} else {
					failures += 1;
					if (failures > MAX_RETRIES) for (const waiter of waiting) waiter.reject(new Error("chronicle: scan failed"));
					else this.#waiting.push(...waiting);
					if (error !== STALE && !open.closing) report(error, context);
				}
			} finally {
				this.#pass = undefined;
				pass.cancel();
				if (!context.abortSignal?.aborted) this.#busy(0);
			}
		}
	}

	/** 读取活动时间。失败时不影响采集，下次扫描从同一起点重读。 */
	async #survey(harness: Harness, context: Context): Promise<void> {
		if (this.#activity.state.value.kind !== "live") return;
		try {
			await survey(this.#activity, harness, context);
		} catch (error) {
			if (context.abortSignal?.aborted) throw error;
			report(error, context);
		}
	}

	/** 等待下一次通知；上次扫描失败且还有重试次数时，到退避时间也返回。 */
	async #next(failures: number, context: Context): Promise<void> {
		if (failures === 0 || failures > MAX_RETRIES) return awaitWithContext(this.#wake.promise, context);
		const timer = withCancel(context);
		try {
			await Promise.race([this.#wake.promise, delay(1000 * 2 ** (failures - 1), undefined, { signal: timer.context.abortSignal })]);
		} finally {
			timer.cancel();
		}
	}
}

/** 只记录错误代码，避免请求或对话内容进入日志。 */
function report(error: unknown, context: Context): void {
	reportError("chronicle: capture failed", new Error(isChordError(error) ? error.code : "scan failed"), context);
}

/**
 * 采集主对话；`lineage` 为真时沿分支来源向上补录。继承的条目归属原对话，每条只上报一次，来源对话只读到分支点。
 * 服务端未开启采集时返回 `false`。
 */
async function collect(
	feed: FeedReference,
	harness: Harness,
	main: ConversationKey,
	lineage: boolean,
	context: Context,
): Promise<boolean> {
	let id = conversationId(main);
	let last: EntryId | undefined;
	let openings: Promise<Opening[]> | undefined;
	const opened = () => {
		openings ??= openingsOf(harness, conversationId(main), context);
		return openings;
	};
	for (;;) {
		const current = id;
		const record = await harness.commit((tx) => tx.conversation(current), context);
		if (record === undefined) return true;
		// 有 owner 的是子代理对话，不采集。
		if (record.owner === undefined) {
			const conversation = conversationKey(id);
			// 先取游标再读条目：游标为 null 表示未开启，此时不读取历史。
			const through = await feed.cursor({ conversation }, context);
			if (through === null) return false;
			const transcript = await harness.conversation(id, context);
			if (transcript === undefined) return true;
			const range = { after: record.parent?.at ?? 0, last };
			const parent = record.parent && { conversation: conversationKey(record.parent.conversationId), entry: record.parent.at };
			await upload(feed, transcript, { conversation, parent }, through, range, opened, context);
		}
		if (!lineage || record.parent === undefined) return true;
		const { conversationId: parent, at } = record.parent;
		last = last === undefined || at < last ? at : last;
		id = parent;
	}
}

/**
 * 汇总会话内所有非子代理对话的活动时间。切换主对话前后的活动都在其中，因此能确认期间没有遗漏。
 * 编号不超过 `after` 的条目已读过，或在授权之前，不再读取。
 */
async function survey(feed: ActivityReference, harness: Harness, context: Context): Promise<void> {
	const from = await feed.from({}, context);
	if (from === null) return;
	const { after, since } = from;
	const { through, unread } = await harness.commit(async (tx) => {
		const unread: { id: ConversationId; first: EntryId }[] = [];
		let through = 0;
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanConversations({}, 64, cursor);
			for (const record of page.items) {
				const last = (await tx.latestEntryId(record.id)) ?? 0;
				through = Math.max(through, last);
				// 继承的条目在来源对话中读取。
				const first = Math.max(after, record.parent?.at ?? 0) + 1;
				if (record.owner === undefined && last >= first) unread.push({ id: record.id, first: first as EntryId });
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return { through, unread };
	}, context);
	const times: number[] = [];
	for (const { id, first } of unread) {
		const transcript = await harness.conversation(id, context);
		let cursor: Cursor | undefined;
		do {
			context.abortSignal?.throwIfAborted();
			const range = { minEntryId: first, maxEntryId: through as EntryId, order: "ascending" } as const;
			const page = await transcript?.entries(range, PAGE_SIZE, cursor, context);
			for (const entry of page?.items ?? []) {
				const at = activityAt(entry);
				if (at !== undefined && (at === 0 || at > since)) times.push(at);
			}
			cursor = page?.next;
		} while (cursor !== undefined);
	}
	await feed.report({ after, since, through, activity: activityOf(times) ?? null }, context);
}

/** 一个对话及其分叉点。根对话没有分叉点。 */
type Branch = { readonly conversation: ConversationKey; readonly parent: Batch["parent"] };

/** 从游标 `through` 起逐页上报，每批确认后才继续读取。 */
async function upload(
	feed: FeedReference,
	transcript: Conversation,
	branch: Branch,
	through: number,
	range: { readonly after: number; readonly last: EntryId | undefined },
	opened: () => Promise<Opening[]>,
	context: Context,
): Promise<void> {
	const { after, last } = range;
	for (;;) {
		context.abortSignal?.throwIfAborted();
		// 查询边界包含两端，条目编号是整数。
		const first = (Math.max(through, after) + 1) as EntryId;
		if (last !== undefined && first > last) return;
		const page = await transcript.entries(
			{ minEntryId: first, ...(last === undefined ? {} : { maxEntryId: last }), order: "ascending" },
			PAGE_SIZE,
			undefined,
			context,
		);
		if (page.items.length > 0) through = await uploadPage(feed, branch, through, page.items, await opened(), context);
		if (page.next === undefined) return;
	}
}

/** 上报一页并返回新游标。没有可采集消息的页面也上报，使游标越过这些条目。 */
async function uploadPage(
	feed: FeedReference,
	{ conversation, parent }: Branch,
	cursor: number,
	entries: readonly EntryRecord[],
	openings: Opening[],
	context: Context,
): Promise<number> {
	// 按编号的最大位数预留批次外层的字节数。
	const widest = Number.MAX_SAFE_INTEGER;
	const fixed = { conversation, ...(parent === undefined ? {} : { parent }), openings };
	const envelope = jsonBytes({ ...fixed, after: widest, through: widest, messages: [] } satisfies Batch);
	let after = cursor;
	let through = cursor;
	let messages: Message[] = [];
	let bytes = envelope;
	const flush = async () => {
		context.abortSignal?.throwIfAborted();
		const acknowledged = await feed.append({ ...fixed, after, through, messages }, context);
		// 游标冲突或采集被关闭：放弃本页，下次扫描重新取游标。
		if (acknowledged === null || acknowledged < through) throw STALE;
		after = acknowledged;
		through = acknowledged;
		messages = [];
		bytes = envelope;
	};
	for (const entry of entries) {
		// 确认的游标可能已越过本页的部分条目。
		if (entry.id <= through) continue;
		const message = messageOf(entry);
		if (message !== undefined) {
			const size = jsonBytes(message) + 1;
			// 单独成批仍超限的消息整条跳过。
			if (envelope + size <= MAX_BATCH_BYTES) {
				if (bytes + size > MAX_BATCH_BYTES) await flush();
				if (entry.id <= through) continue;
				messages.push(message);
				bytes += size;
			}
		}
		through = entry.id;
	}
	if (through > after) await flush();
	return through;
}

/** 当前主对话和根对话的第一条输入。会话名称可能取自其中一条，切换主对话后仍以根对话为准。 */
async function openingsOf(harness: Harness, main: ConversationId, context: Context): Promise<Opening[]> {
	const found = new Map<EntryId, Opening>();
	const root = await harness.root(context);
	for (const id of new Set([main, root.id])) {
		const transcript = await harness.conversation(id, context);
		let cursor: Cursor | undefined;
		do {
			const page = await transcript?.entries({ order: "ascending" }, 8, cursor, context);
			const first = page?.items.find((entry) => inputAuthor(entry) !== undefined);
			if (first !== undefined) {
				const opening = openingOf(first);
				if (opening !== undefined) found.set(first.id, opening);
				break;
			}
			cursor = page?.next;
		} while (cursor !== undefined);
	}
	return [...found.values()];
}

function openingOf(entry: EntryRecord): Opening | undefined {
	const content = entry.model?.[0]?.content;
	if (content === undefined || typeof content === "string") return undefined;
	const [said] = saidParts<{ readonly type: string }>(content, entry);
	const text =
		said?.type === "text"
			? oneLine((said as TextContent).text)
					.slice(0, MAX_OPENING)
					.toWellFormed()
			: "";
	if (text === "") return undefined;
	const author = messageOf(entry)?.author;
	return { text, ...(author === undefined ? {} : { author }) };
}

function jsonBytes(value: Batch | Message): number {
	return Buffer.byteLength(JSON.stringify(value));
}

/** 条目中可采集的消息。其他作者的输入、插件条目、工具调用、中间步骤、空文本和超长文本都返回 `undefined`。 */
function messageOf(entry: EntryRecord): Message | undefined {
	const message = entry.model?.[0];
	let parts: readonly { readonly type: string }[];
	let author: Message["author"];
	if (entry.kind === INPUT_ENTRY && message?.role === "user") {
		const by = inputAuthor(entry);
		if (by?.kind !== "person" || typeof message.content === "string") return undefined;
		author = by.person;
		// 按位置去掉发送者信息、聊天摘要和提及展开的内容。
		parts = saidParts(message.content, entry);
	} else if (AssistantEntry.is(entry) && message?.role === "assistant") {
		if (message.stopReason !== "stop" || message.content.some((part) => part.type === "toolCall")) return undefined;
		parts = message.content.filter((part) => part.type === "text" && !isCommentary(part));
	} else {
		return undefined;
	}
	const text = parts.flatMap((part) => (part.type === "text" ? [(part as TextContent).text] : [])).join("\n\n");
	if (text.trim() === "" || text.length > MAX_TEXT) return undefined;
	return {
		entry: entry.id,
		role: message.role,
		at: timeOf(message.timestamp),
		text,
		...(author === undefined ? {} : { author }),
	};
}

/** 时间无效时记为 0：不合契约的批次会被拒绝，使游标停在该条目。 */
function timeOf(timestamp: unknown): number {
	const at = Math.round(Number(timestamp));
	return Number.isSafeInteger(at) && at >= 0 ? at : 0;
}

/** 真人输入或助手最终回答的时间。不看正文，因此不会收录的消息也算活动。其他条目返回 `undefined`。 */
function activityAt(entry: EntryRecord): number | undefined {
	const message = entry.model?.[0];
	if (entry.kind === INPUT_ENTRY) return inputAuthor(entry)?.kind === "person" ? timeOf(message?.timestamp) : undefined;
	if (!AssistantEntry.is(entry) || message?.role !== "assistant") return undefined;
	const final = message.stopReason === "stop" && !message.content.some((part) => part.type === "toolCall");
	return final ? timeOf(message.timestamp) : undefined;
}

/** OpenAI Responses 在文本签名中标出过程说明（`commentary`），它不属于最终回答。 */
function isCommentary({ textSignature }: TextContent): boolean {
	if (!textSignature?.startsWith("{")) return false;
	try {
		return (JSON.parse(textSignature) as { phase?: unknown }).phase === "commentary";
	} catch {
		return false;
	}
}
