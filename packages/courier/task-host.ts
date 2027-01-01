import type { DatabaseSync } from "node:sqlite";
import { forbidden } from "@earendil-works/pi-roam/v1";
import { sensitive } from "../core/policy.ts";
import { Backoff } from "./backoff.ts";
import type { TaskBook, TaskNotice, WorkItem } from "./task-book.ts";
import { WORK_NOTICES, WORK_TEXT_MAX, type WorkReport } from "./work-contract.ts";

const limitMs = 10 * 60_000;
const inspectMs = 30_000;
/** 发起会话归档期间，复查它是否已恢复的间隔。复查不启动会话。 */
const pausedMs = 30_000;
const parallel = 2;
const maxAttempts = 3;

type Round = Pick<WorkItem, "id" | "request">;
type Ending = "failed" | "stopped" | "refused";
/** 调度所需的账本操作。 */
export type Book = Pick<TaskBook, "suspend" | "bind" | "work" | "valid" | "report" | "notices" | "noticed">;
/** 对会话的操作。无法判断结果时抛错，稍后重试；返回 false 或 rejected 表示已明确不可用。 */
export interface Executor {
	create(title: string): Promise<string>;
	/** 本机是否允许执行任务。返回 false 表示已明确不允许，不再重试。 */
	allowed(): Promise<boolean>;
	/** 会话是否仍是隔离、私人且未归档的任务容器，本机是否仍允许使用子代理。 */
	check(session: string): Promise<boolean>;
	/** 在任务会话中显示任务卡片，不运行主代理。 */
	show(session: string, task: string): Promise<void>;
	submit(
		session: string,
		work: { task: string; round: string; title: string; text: string },
	): Promise<"accepted" | "known" | "rejected">;
	/** 会话已归档或删除时进程已结束，直接返回。 */
	stop(session: string, task: string): Promise<void>;
	inspect(session: string, task: string): Promise<"unknown" | "active" | "stopped" | "done">;
	/**
	 * 通知发起任务的会话。disabled 表示已停用，本次未投递；paused 表示会话已归档，或暂时无法确认是否存在，恢复后再投递；
	 * deleted 表示会话已删除。权限不符和临时故障时抛错。
	 */
	notify(notice: TaskNotice): Promise<"sent" | "disabled" | "paused" | "deleted">;
}

const notices: readonly Pick<WorkReport, "kind" | "text">[] = Object.values(WORK_NOTICES);
/** 回传给对方设备的说明。只用固定文字，不含本机路径、错误堆栈或执行环境的细节。 */
export const reasons = {
	stopped: "任务已停止。",
	refused: "接收设备拒绝执行该任务。",
	unavailable: "接收设备无法建立隔离的任务会话，任务未执行。",
	timeout: "任务运行超过 10 分钟，已停止。",
	changed: "任务会话的权限或设置已改变，任务已停止，结果未回传。",
	secretInput: "任务内容可能含有凭据，未执行。",
	secretOutput: "结果可能含有凭据，未回传。",
	tooLong: `结果超过 ${WORK_TEXT_MAX} 字上限，未回传。`,
	empty: "任务没有返回结果。",
	lost: WORK_NOTICES.interrupted.text,
} as const;

type Row = {
	task: string;
	session: string;
	attempts: number;
	/** 首次提交的时间。 */
	started: number;
	/** 会话进程已确认登记本轮。 */
	registered: number;
	ending: Ending | "";
	reason: string;
	settled: number;
	/** 最终回报的结论。 */
	outcome: string;
};

/**
 * 接收端的任务调度，以及向发起会话投递通知。账本决定哪些任务有效，此处负责会话、并发、时限和重试。
 * 启动分两步：先绑定会话并报告开始执行，服务端接受后才提交给会话进程，因此已被撤销或停止的任务不会执行。
 * 每轮的进度保存在 task_rounds 表中，重启后沿用原来的开始时间和尝试次数，已结束的轮次不再执行。
 */
export class TaskHost {
	readonly #book: Book;
	readonly #db: DatabaseSync;
	readonly #executor: Executor;
	readonly #enabled: () => boolean;
	readonly #now: () => number;
	/** 正在进行的操作。同一轮次的调度操作不并行，工作进程的 lease 和 report 不受其限制。 */
	readonly #busy = new Map<string, Promise<void>>();
	readonly #retries = new Backoff();
	readonly #inspected = new Map<string, number>();
	readonly #undelivered = new Set<string>();
	/** 暂停通知的会话，以及下次复查的时间。已删除的会话在本次运行中不再复查。 */
	readonly #paused = new Map<string, number>();
	#timer?: NodeJS.Timeout;
	#queued = false;
	#closed = false;
	#failed = false;

	constructor(book: Book, db: DatabaseSync, executor: Executor, enabled: () => boolean, now = Date.now) {
		this.#book = book;
		this.#db = db;
		this.#executor = executor;
		this.#enabled = enabled;
		this.#now = now;
		db.exec(`CREATE TABLE IF NOT EXISTS task_rounds (request TEXT PRIMARY KEY,task TEXT NOT NULL DEFAULT '',session TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,
   started INTEGER NOT NULL DEFAULT 0,registered INTEGER NOT NULL DEFAULT 0,ending TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',settled INTEGER NOT NULL DEFAULT 0,outcome TEXT NOT NULL DEFAULT '') STRICT;`);
	}
	/** 时间到期和连接恢复都没有回调，因此定时检查。 */
	start() {
		this.#timer ??= setInterval(() => this.wake(), 3000);
		this.wake();
	}
	/** 合并同一时刻的多次变更。 */
	wake() {
		if (this.#queued || this.#closed) return;
		this.#queued = true;
		queueMicrotask(() => {
			this.#queued = false;
			if (this.#closed) return;
			try {
				this.#tick();
				this.#failed = false;
			} catch {
				this.#failed = true;
			}
		});
	}
	/** 不停止已提交的任务。会话进程独立运行，下次启动后继续核对。 */
	async close() {
		this.#closed = true;
		clearInterval(this.#timer);
		await this.idle();
	}
	/** 等待当前操作结束。 */
	async idle() {
		while (this.#queued || this.#busy.size) await Promise.all([Promise.resolve(), ...this.#busy.values()]);
	}
	get problem() {
		if (this.#failed) return "无法处理跨设备任务，请检查本机缓存和磁盘空间。";
		return this.#undelivered.size ? "任务进展未送达，请检查发起任务的会话是否可用、是否仅自己使用。" : "";
	}

	#row(request: string) {
		return this.#db
			.prepare("SELECT task,session,attempts,started,registered,ending,reason,settled,outcome FROM task_rounds WHERE request=?")
			.get(request) as Row | undefined;
	}
	/** 任务的某一轮已失败、停止或被拒绝。此后不再接受新的轮次。 */
	#over(task: string) {
		return !!this.#db
			.prepare("SELECT 1 FROM task_rounds WHERE task=? AND settled=1 AND outcome IN ('failed','stopped','refused')")
			.get(task);
	}
	#set(request: string, values: Partial<Row>) {
		const names = Object.keys(values);
		this.#db
			.prepare(
				`INSERT INTO task_rounds (request,${names}) VALUES (?,${names.map(() => "?")})
     ON CONFLICT(request) DO UPDATE SET ${names.map((name) => `${name}=excluded.${name}`)}`,
			)
			.run(request, ...Object.values(values));
	}
	#current({ id, request }: WorkItem) {
		return !this.#closed && this.#enabled() && this.#book.valid(id, request);
	}
	/** 等待期间授权和连接都可能变化，启动的每一步之前重新读取。不能继续时返回 undefined。 */
	#startable({ id, request }: Round, session: string) {
		const item = this.#book.work().find((each) => each.id === id && each.request === request);
		return item?.fresh && !item.cancel && item.session === session && this.#current(item) ? item : undefined;
	}

	#tick() {
		// 停用后撤销授权，重新启用也不会补跑旧任务。
		if (!this.#enabled()) this.#book.suspend();
		const waiting: WorkItem[] = [];
		let running = 0;
		for (const item of this.#book.work()) {
			let row = this.#row(item.request);
			// 已提交的结论在送出前被撤回，例如期间停用了任务。执行已经结束，只补报停止，不重新执行。
			if (row?.settled) {
				this.#set(item.request, { settled: 0, outcome: "", ending: "stopped", reason: reasons.stopped });
				row = this.#row(item.request);
			}
			// 等待服务端确认的任务也占用名额。
			if (item.started || row?.started || this.#busy.has(item.request)) running++;
			if (row?.ending) this.#run(item.request, () => this.#end(item, row?.ending as Ending, row?.reason ?? ""));
			else if (item.cancel) {
				// 从未绑定会话的任务由账本自行回报。
				if (item.session) this.#run(item.request, () => this.#end(item, "stopped", reasons.stopped));
			} else if (row?.started) this.#run(item.request, () => this.#supervise(item, row?.started ?? 0));
			else if (this.#over(item.id)) this.#run(item.request, () => this.#end(item, "refused", reasons.refused));
			else if (item.started) {
				if (item.confirmed && item.fresh) this.#run(item.request, () => this.#begin(item));
			} else if (item.fresh && !this.#busy.has(item.request)) waiting.push(item);
		}
		for (const item of waiting) {
			if (running >= parallel || !this.#enabled()) break;
			if (this.#run(item.request, () => this.#launch(item))) running++;
		}
		const sessions = new Map<string, TaskNotice[]>();
		for (const notice of this.#book.notices()) sessions.set(notice.session, [...(sessions.get(notice.session) ?? []), notice]);
		for (const session of this.#undelivered) if (!sessions.has(session)) this.#undelivered.delete(session);
		for (const session of this.#paused.keys()) if (!sessions.has(session)) this.#paused.delete(session);
		for (const [session, notices] of sessions) {
			if ((this.#paused.get(session) ?? 0) > this.#now()) continue;
			this.#run(
				session,
				async () => {
					for (const notice of notices) {
						if (this.#closed) return;
						const state = await this.#executor.notify(notice);
						if (state === "disabled") return;
						if (state !== "sent") {
							// 不标记为已通知。会话恢复后，仍有效的通知会补投。
							this.#paused.set(session, state === "deleted" ? Number.POSITIVE_INFINITY : this.#now() + pausedMs);
							break;
						}
						this.#book.noticed(notice.event);
					}
					this.#undelivered.delete(session);
				},
				() => this.#undelivered.add(session),
			);
		}
	}
	/** 同一 key 的操作依次执行，失败后按退避时间重试。返回是否已开始。 */
	#run(key: string, action: () => Promise<void>, failed?: () => void) {
		if (this.#busy.has(key) || this.#retries.waiting(key, 0, this.#now())) return false;
		const task = action()
			.then(
				() => this.#retries.clear(key),
				() => {
					this.#retries.failed(key, 0, this.#now());
					failed?.();
				},
			)
			.finally(() => {
				this.#busy.delete(key);
			});
		this.#busy.set(key, task);
		return true;
	}

	/** 本机明确不允许执行时立即拒绝，不等待重试。返回是否应结束本次启动。 */
	async #barred(item: WorkItem) {
		if (await this.#executor.allowed()) return false;
		if (this.#current(item)) this.#finish(item, "refused", reasons.refused);
		return true;
	}
	/** 建立并绑定会话，然后报告开始执行。此时不提交，等服务端接受报告。 */
	async #launch(item: WorkItem) {
		const { id, request, title, text } = item;
		if (!this.#current(item)) return;
		if (sensitive(title) || sensitive(text)) return this.#finish(item, "refused", reasons.secretInput);
		// 先记录次数再建会话。反复中断时也不会无限建立会话。
		const attempts = (this.#row(request)?.attempts ?? 0) + 1;
		if (attempts > maxAttempts) return this.#finish(item, "refused", reasons.unavailable);
		this.#set(request, { attempts });
		if (await this.#barred(item)) return;
		if (!this.#current(item)) return;
		let { session } = item;
		if (!session) {
			session = await this.#executor.create(title);
			if (!this.#current(item)) return;
			if (!this.#book.bind(id, session)) throw new Error("任务未能绑定会话");
		}
		await this.#executor.show(session, id);
		if (!(await this.#executor.check(session))) {
			// 启动期间设置可能刚被关闭。
			if (await this.#barred(item)) return;
			throw new Error("任务会话未通过隔离检查");
		}
		if (this.#startable(item, session)) this.#book.report(id, request, "running", "");
	}
	/** 服务端已接受开始执行的报告，首次提交。 */
	async #begin(item: WorkItem) {
		const { session } = item;
		if (!session) return;
		if (!(await this.#executor.check(session))) return this.#end(item, "failed", reasons.changed);
		await this.#submit(item, session);
	}
	async #submit({ id, request }: Round, session: string) {
		const item = this.#startable({ id, request }, session);
		if (!item?.confirmed) return;
		// 工作进程在 submit 返回前就会查询 lease，因此先记录开始时间。
		if (!this.#row(request)?.started) this.#set(request, { session, started: this.#now() });
		const { title, text } = item;
		const state = await this.#executor.submit(session, { task: id, round: request, title, text });
		if (state === "rejected") return this.#finish(item, "refused", reasons.refused);
		this.#set(request, { registered: 1 });
	}
	/** 核对已提交的轮次，断线时照常进行。inspect 会启动被中断的会话进程，结果只以 report 为准。 */
	async #supervise(item: WorkItem, started: number) {
		const { id, request, session } = item;
		if (!session) return;
		if (this.#now() - started >= limitMs) return this.#end(item, "failed", reasons.timeout);
		if (this.#now() - (this.#inspected.get(request) ?? 0) < inspectMs) return;
		this.#inspected.set(request, this.#now());
		if (!(await this.#executor.check(session))) return this.#end(item, "failed", reasons.changed);
		const state = await this.#executor.inspect(session, id);
		const row = this.#row(request);
		if (state === "active" || !row || row.settled || row.ending) return;
		// inspect 针对整个任务。本轮未确认登记时，done 可能指上一轮，须重新提交；相同轮次不会重复执行。
		if (!row.registered) return this.#submit(item, session);
		// 会话进程在回传之后才结束本轮。已登记却没有结论，说明不会再有回传。
		return this.#end(item, "failed", reasons.lost);
	}
	/** 先保存结论再停止。停止过程中工作进程也会回报，不能覆盖这里的结论；停止失败时稍后重试。 */
	async #end(item: WorkItem, ending: Ending, reason: string) {
		const row = this.#row(item.request);
		if (row?.settled) return;
		if (!row?.ending) this.#set(item.request, { ending, reason });
		const session = item.session ?? row?.session;
		if (session && (row?.started || item.started)) await this.#executor.stop(session, item.id);
		this.#finish(item, ending, reason);
	}
	#finish({ id, request }: WorkItem, kind: WorkReport["kind"], text: string) {
		if (this.#row(request)?.settled) return;
		this.#book.report(id, request, kind, text);
		this.#set(request, { task: id, settled: 1, outcome: kind });
		this.#inspected.delete(request);
		this.wake();
	}

	#leased(session: string, task: string, round: string) {
		const row = this.#row(round);
		if (!row?.started || row.ending || row.settled || row.session !== session || this.#now() - row.started >= limitMs) return;
		const item = this.#book.work().find(({ id, request }) => id === task && request === round);
		return item?.confirmed && !item.cancel && item.session === session && this.#current(item) ? item : undefined;
	}
	/** 本轮此刻能否继续执行。返回 false 后工作进程会终止本轮，暂时无法核对时抛错。 */
	async lease(session: string, task: string, round: string): Promise<boolean> {
		if (this.#closed) throw new Error("任务服务正在关闭");
		return !!this.#leased(session, task, round) && (await this.#executor.check(session)) && !!this.#leased(session, task, round);
	}
	/** 接受工作进程的结论。已结束、正在停止的轮次不再写入，直接返回。 */
	async report(session: string, { task, round, kind, text }: WorkReport): Promise<void> {
		if (this.#closed) throw new Error("任务服务正在关闭");
		const row = this.#row(round);
		if (!row?.started || row.session !== session) throw forbidden("该会话没有执行这一轮任务");
		if (row.settled) return;
		const item = this.#leased(session, task, round);
		if (!item) return this.wake();
		if (kind !== "result") {
			// 固定文案之外的说明可能含有本机信息。
			if (!notices.some((each) => each.kind === kind && each.text === text)) throw forbidden("回报内容不在允许的文案中");
			return this.#finish(item, kind, text);
		}
		if (!text.trim()) return this.#finish(item, "failed", reasons.empty);
		if (text.length > WORK_TEXT_MAX) return this.#finish(item, "failed", reasons.tooLong);
		if (sensitive(text)) return this.#finish(item, "refused", reasons.secretOutput);
		const isolated = await this.#executor.check(session);
		if (!this.#leased(session, task, round)) return this.wake();
		if (isolated) this.#finish(item, kind, text);
		else {
			this.#set(round, { ending: "failed", reason: reasons.changed });
			this.wake();
		}
	}
}
