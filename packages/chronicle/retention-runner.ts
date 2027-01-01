// 永久收录的本机调度：恢复已确认的永久记录，处理原会话的删除通知，并为到期的会话重新读取活动时间。
// 只移除编年史中的档案，不涉及 Pi 原会话。无法核实时保留档案，稍后重试。

import { setTimeout as delay, setImmediate as yieldThread } from "node:timers/promises";
import {
	type Context,
	reportError,
	type SessionId,
	until,
	type WorkspaceId,
	withAbortSignal,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { type ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { soleMember } from "../core/personal.ts";
import type { Library } from "./library.ts";
import type { Retention, RetentionEntry } from "./retention-store.ts";
import { roamSessions, type Sessions } from "./sweep.ts";

/** 永久记录的跨设备通道中，调度所需的部分。 */
export type RetentionSync = {
	/** 交给发送队列，可重复调用。 */
	keep(session: string): void;
	/** 除 `unknown` 外，都表示本设备曾将该会话永久收录。只有 `confirmed` 表示服务端已保存。 */
	state(device: string, session: string): "unknown" | "local" | "pending" | "confirmed";
	/** 已取得完整的最新记录，可以确认不存在本机尚未恢复的永久记录。 */
	ready(): boolean;
};

/** 调度所需的 Roam 操作，测试时可替换。 */
export type RetentionSessions = Pick<Sessions, "personal" | "running" | "collect"> & {
	/** 现有会话是否已归档。已彻底删除的会话不在结果中。实例正在还原备份时无法判断，返回 undefined。 */
	archived(sessions: readonly string[], context: Context): Promise<ReadonlyMap<string, boolean> | undefined>;
	/** 实例只有一名成员。 */
	single(context: Context): Promise<boolean>;
};

export type RetentionRunnerOptions = {
	library: Library;
	/** 仅 Homes 模式提供。 */
	link?: RetentionSync;
	runtime: () => ServerRuntime;
	ctx: Context;
	/** 默认由 `runtime` 提供。 */
	sessions?: RetentionSessions;
};

const MINUTE = 60_000;
/** 没有其他事项时重新检查的间隔，也用于发现系统时间的改变。 */
const IDLE_MS = 10 * MINUTE;
const RESEND_MS = 5 * MINUTE;
const FIRST_RETRY_MS = MINUTE;
const MAX_RETRY_MS = 360 * MINUTE;
/** 由此启动的工作进程的名额。名额已满或正在补录时，隔一段时间再看。 */
const MAX_WORKERS = 2;
/**
 * 读取结束后继续占用名额的最长时间。采集端最多用约 30 秒确认空闲并退出，超过此时间仍在运行的通常正由用户使用，
 * 名额归还给其他会话，进程由 Roam 决定何时退出。
 */
const SLOT_MS = MINUTE;
const PAUSE_MS = 5000;
/** 两轮检查的间隔至少为上一轮用时的倍数，会话很多时不会连续占用服务端。 */
const REST_RATIO = 20;
const MIN_REST_MS = 50;
/** 收到删除通知后，原会话持续存在这么久才认为通知已过时。在此之前可能仍在清理。 */
const RETURN_MS = 10 * MINUTE;
const QUERY_SIZE = 200;
const QUERY_MS = 30_000;
const YIELD_EVERY = 100;

export function retentionSessions(runtime: () => ServerRuntime): RetentionSessions {
	const { personal, running, collect } = roamSessions(runtime);
	return {
		personal,
		running,
		collect,
		archived: (sessions, context) =>
			runtime().host.root(
				async (root) => {
					const things = await root.get(Things, {});
					const found = new Map<string, boolean>();
					const restoring = () => until(things.restoring, () => true, root);
					if (await restoring()) return undefined;
					// 还原可能在查询期间开始或完成，因此查不到的会话再查一次，每次查询后都确认没有在还原。
					for (let round = 0; round < 2; round++) {
						const missing = sessions.filter((session) => !found.has(session));
						for (let i = 0; i < missing.length; i += QUERY_SIZE) {
							const workspaces = missing.slice(i, i + QUERY_SIZE).map((session) => session as SessionId as WorkspaceId);
							for (const { workspace, archived } of await things.archivedOf({ workspaces }, root)) found.set(workspace, archived);
						}
						if (await restoring()) return undefined;
					}
					return found;
				},
				withAbortSignal(AbortSignal.timeout(QUERY_MS), context),
			),
		single: (context) => runtime().host.root(async (root) => (await soleMember(root)) !== undefined, context),
	};
}

type Retry = { at: number; wait: number; failed: boolean };

export class RetentionRunner {
	/** 等待处理的删除通知，以及无法确认删除时是否到期、需由所有者决定的会话数。 */
	pending = 0;
	/** 需要重新读取活动时间，但原会话已归档或不存在的会话数。归档的会话恢复后继续，其档案在此之前保留。 */
	waiting = 0;
	readonly #library: Library;
	readonly #retention: Retention;
	readonly #link?: RetentionSync;
	readonly #sessions: RetentionSessions;
	readonly #context: Context;
	readonly #cancel: () => void;
	readonly #unobserve: () => void;
	readonly #task: Promise<void>;
	#wake = Promise.withResolvers<void>();
	#woken = false;
	#failed = false;
	#restoring = false;
	/** 本轮检查没有完成，不知道原会话的状态。此时只按固定间隔或退避间隔重新检查。 */
	#blind = false;
	/** 有删除通知暂时不能处理的原因。 */
	#held = "";
	#wasReady = false;
	/** 下一个会话到期的时间。 */
	#due = Number.POSITIVE_INFINITY;
	/** 需要读取活动时间的会话，到 `#paused` 之后继续处理。 */
	#queue: string[] = [];
	#paused = 0;
	readonly #retries = new Map<string, Retry>();
	readonly #sent = new Map<string, number>();
	/** 由此启动的工作进程占用的名额，值为最迟归还的时间。 */
	readonly #slots = new Map<string, number>();
	/** 收到删除通知后仍存在的会话：首次查到的时间，以及当时收到通知的次数。 */
	readonly #present = new Map<string, { since: number; heard: number }>();

	constructor({ library, link, runtime, ctx, sessions = retentionSessions(runtime) }: RetentionRunnerOptions) {
		if (!library.retention) throw new Error("没有启用永久收录");
		this.#library = library;
		this.#retention = library.retention;
		this.#link = link;
		this.#sessions = sessions;
		const { context, cancel } = withCancel(ctx);
		this.#context = context;
		this.#cancel = cancel;
		this.#unobserve = this.#retention.observe(() => this.wake());
		this.#task = this.#run();
	}

	/** 安排一次检查后立即返回。多次调用合并为一次。 */
	wake(): void {
		this.#woken = true;
		this.#wake.resolve();
	}
	async stop(): Promise<void> {
		this.#unobserve();
		this.#cancel();
		await this.#task;
	}
	get problem(): string {
		if (this.#failed) return "暂时无法核实原会话或移除档案，档案已保留，稍后自动重试。";
		if (this.#held) return this.#held;
		if ([...this.#retries.values()].some(({ failed }) => failed)) return "部分会话未能读取最近的活动时间，稍后自动重试。";
		return "";
	}

	get #stopped() {
		return this.#context.abortSignal?.aborted === true;
	}
	/** 可以确认本机没有遗漏的永久记录。旧传输没有永久记录，以本机状态为准。 */
	#ready() {
		return this.#link ? this.#link.ready() : !this.#library.homes;
	}

	async #run(): Promise<void> {
		let failures = 0;
		while (!this.#stopped) {
			this.#woken = false;
			this.#wake = Promise.withResolvers();
			const began = performance.now();
			try {
				this.#failed = !(await this.#settle());
			} catch (error) {
				if (this.#stopped) return;
				this.#failed = true;
				this.#report(error);
			}
			failures = this.#failed ? failures + 1 : 0;
			const ended = performance.now();
			const rested = ended + Math.max(MIN_REST_MS, (ended - began) * REST_RATIO);
			let again = failures > 0 ? ended + Math.min(1000 * 2 ** failures, IDLE_MS) : Number.POSITIVE_INFINITY;
			if (this.#restoring) again = Math.min(again, ended + MINUTE);
			await this.#between(rested, again);
		}
	}
	/** 两轮检查之间逐个读取活动时间，直到被唤醒或到了下次检查的时间。 */
	async #between(rested: number, again: number): Promise<void> {
		const idle = performance.now() + IDLE_MS;
		while (!this.#stopped) {
			const now = performance.now();
			if (this.#woken && now >= rested) return;
			const session = now >= this.#paused ? this.#queue.shift() : undefined;
			if (session !== undefined) {
				await this.#refresh(session);
				continue;
			}
			let next = Math.min(idle, again);
			if (!this.#blind) {
				next = Math.min(next, now + this.#due - this.#retention.now());
				// 队列中的会话由 `#paused` 决定何时继续，其重试时间可能已过。
				const queued = new Set(this.#queue);
				for (const [session, { at }] of this.#retries) if (!queued.has(session)) next = Math.min(next, at);
			}
			next = this.#woken ? rested : Math.max(rested, next);
			if (now >= next) return;
			if (this.#queue.length > 0) next = Math.min(next, this.#paused);
			const timer = withCancel(this.#context);
			const timeout = delay(next - now, undefined, { signal: timer.context.abortSignal }).catch(() => {});
			await (this.#woken ? timeout : Promise.race([this.#wake.promise, timeout]));
			timer.cancel();
		}
	}

	/** 检查所有会话一次。有档案未能移除时返回 false。 */
	async #settle(): Promise<boolean> {
		this.#blind = true;
		this.#restoring = false;
		this.#queue = [];
		const ready = this.#ready();
		// 通道恢复后立即重新提交此前未能入队的记录。
		if (ready && !this.#wasReady) this.#sent.clear();
		this.#wasReady = ready;
		const now = this.#retention.now();
		const removed = new Set<string>();
		const undecided = new Set<string>();
		const stale = new Set<string>();
		let unresolved = 0;
		let due = Number.POSITIVE_INFINITY;
		let count = 0;
		for (const session of this.#retention.sessions()) {
			if (++count % YIELD_EVERY === 0) await yieldThread();
			if (this.#stopped) return true;
			this.#restore(session);
			const entry = this.#retention.entry(session);
			if (!entry) continue;
			if (entry.phase === "permanent") this.#publish(entry);
			if (entry.removed || entry.phase === "forgotten") removed.add(session);
			else if (entry.phase === "unresolved") undecided.add(session);
			else if (needsReading(entry, now)) stale.add(session);
			else if (entry.due !== null) due = Math.min(due, entry.due);
		}

		const heard = new Map([...removed, ...undecided].map((session) => [session, this.#retention.heard(session)]));
		const asked = [...heard.keys(), ...stale];
		const archived = asked.length > 0 ? await this.#sessions.archived(asked, this.#context) : new Map<string, boolean>();
		if (this.#stopped) return true;
		this.#restoring = archived === undefined;
		if (archived) this.#confirm(heard, archived);
		const settled = archived ? await this.#remove(removed, archived) : true;
		if (this.#stopped) return true;
		let open = false;
		for (const session of heard.keys()) {
			const entry = this.#retention.entry(session);
			if (!entry) continue;
			if (entry.phase === "permanent") this.#publish(entry);
			else if (entry.phase !== "active" || entry.removed) unresolved++;
			// 通知已过时，与其他会话一样核实活动。
			else if (needsReading(entry, now)) stale.add(session);
			else if (entry.due !== null) due = Math.min(due, entry.due);
			if (entry.phase === "forgotten" || (entry.phase === "active" && entry.removed)) open = true;
		}
		this.#due = due;
		this.pending = unresolved;
		this.#held = "";
		if (open && !archived) this.#held = "正在还原备份，暂时无法核实原会话是否已删除。档案已保留，还原结束后再处理。";
		else if (open && !this.#ready())
			this.#held = "尚未从 Homes 取得完整的永久收录记录。原会话已删除的档案暂时保留，取得记录后再处理。";
		// 还原结束后重新检查，在此之前不启动工作进程。
		if (!archived) return settled;

		const live = new Set([...stale].filter((session) => archived.get(session) === false));
		this.waiting = stale.size - live.size;
		// 已归档或不存在的会话不按重试时间检查，恢复后立即读取。
		for (const session of this.#retries.keys()) if (!live.has(session)) this.#retries.delete(session);
		this.#queue = [...live].filter((session) => (this.#retries.get(session)?.at ?? 0) <= performance.now());
		this.#blind = false;
		return settled;
	}

	/**
	 * 确认收到删除通知后仍存在的会话。Roam 先移除会话的工作区再发出通知，正常删除时不会再查到，已归档的也一样；
	 * 能持续查到，说明会话在通知之后又出现，例如数据已还原。`heard` 是查询之前收到通知的次数，其间有新通知时重新计时。
	 */
	#confirm(heard: ReadonlyMap<string, number>, archived: ReadonlyMap<string, boolean>): void {
		const now = performance.now();
		for (const session of this.#present.keys()) if (!heard.has(session)) this.#present.delete(session);
		for (const [session, count] of heard) {
			const present = this.#present.get(session);
			if (!archived.has(session) || this.#retention.heard(session) !== count) this.#present.delete(session);
			else if (present?.heard !== count) this.#present.set(session, { since: now, heard: count });
			else if (now - present.since >= RETURN_MS) {
				this.#retention.returned(session);
				this.#present.delete(session);
			}
		}
	}
	/** 处理删除通知。移除前重新核对永久记录，其间不再等待，因此不会漏掉刚取得的记录。 */
	async #remove(removed: ReadonlySet<string>, archived: ReadonlyMap<string, boolean>): Promise<boolean> {
		await this.#retention.replay(async (session) => {
			// 查询之后才收到的通知留待下一轮。
			if (!removed.has(session)) return this.#retention.entry(session) === undefined;
			return !archived.has(session) && (this.#ready() || this.#retention.canPublish(session));
		});
		let settled = true;
		for (const session of removed) {
			if (this.#stopped) return settled;
			this.#restore(session);
			const entry = this.#retention.entry(session);
			if (archived.has(session) || !this.#ready() || entry?.phase !== "forgotten" || entry.removed) continue;
			try {
				this.#library.forget(session);
			} catch (error) {
				settled = false;
				this.#report(error);
			}
		}
		return settled;
	}

	/** 本机状态丢失或回退后，按通道中的记录恢复。 */
	#restore(session: string): void {
		if (this.#retention.canPublish(session)) return;
		if (this.#link && this.#link.state(this.#library.device, session) !== "unknown") this.#retention.restore(session);
	}
	/** 提交尚未保存到服务端的永久记录。确认后不再提交。 */
	#publish({ session, action }: RetentionEntry): void {
		const state = this.#link?.state(this.#library.device, session);
		if (state === "confirmed" || !this.#library.homes) {
			this.#sent.delete(session);
			if (action === "keep") this.#retention.acknowledge(session, "keep");
			return;
		}
		const now = performance.now();
		if (state === undefined || state === "pending" || now < (this.#sent.get(session) ?? 0)) return;
		this.#sent.set(session, now + RESEND_MS);
		this.#link?.keep(session);
	}

	/** 由工作进程重新读取活动时间。只处理未归档且仍有归档权限的会话。 */
	async #refresh(session: string): Promise<void> {
		const context = this.#context;
		const needed = () => {
			const entry = this.#retention.entry(session);
			return entry?.phase === "active" && !entry.removed && needsReading(entry, this.#retention.now());
		};
		let failed = false;
		try {
			if (!needed()) return;
			// 补录也会读取活动时间。等它结束，避免重复启动工作进程。
			if (this.#library.progress.running) return this.#postpone(session);
			if (!(await this.#allowed(session))) return this.#retry(session, false);
			const running = await this.#sessions.running(context);
			const now = performance.now();
			for (const [id, until] of this.#slots) if (!running.has(id) || now >= until) this.#slots.delete(id);
			if (!running.has(session)) {
				if (this.#slots.size >= MAX_WORKERS) return this.#postpone(session);
				this.#slots.set(session, Number.POSITIVE_INFINITY);
			}
			// 不是由此启动，或名额已归还的进程，不要求它提前退出。
			const release = this.#slots.has(session);
			try {
				await this.#sessions.collect(session, release, context);
			} finally {
				if (release) this.#slots.set(session, performance.now() + SLOT_MS);
			}
			failed = needed();
		} catch (error) {
			failed = true;
			if (!this.#stopped) this.#report(error);
		}
		if (failed) this.#retry(session, true);
		else this.#retries.delete(session);
	}
	async #allowed(session: string): Promise<boolean> {
		const context = this.#context;
		if ((await this.#sessions.archived([session], context))?.get(session) !== false) return false;
		// 手动授权的会话由所有者决定，只要求单人实例。
		if (this.#library.surveyFrom(session) !== null) return this.#sessions.single(context);
		return this.#library.covers(session, "archive") && (await this.#sessions.personal(session, context));
	}
	/** 放到队尾，稍后继续。已有工作进程的会话不受名额限制，因此先处理其他会话。 */
	#postpone(session: string): void {
		this.#queue.push(session);
		this.#paused = performance.now() + PAUSE_MS;
	}
	#retry(session: string, failed: boolean): void {
		const wait = Math.min((this.#retries.get(session)?.wait ?? FIRST_RETRY_MS / 2) * 2, MAX_RETRY_MS);
		this.#retries.set(session, { at: performance.now() + wait, wait, failed });
	}
	/** 只记录错误类型，避免会话内容进入日志。 */
	#report(error: unknown): void {
		reportError("chronicle: retention failed", new Error(error instanceof Error ? error.name : "error"), this.#context);
	}
}

/** 尚未完成首次扫描，或按已知的最后活动已经到期，需要确认其后没有新的活动。 */
const needsReading = ({ scanned, due }: RetentionEntry, now: number) => !scanned || (due !== null && now >= due);
