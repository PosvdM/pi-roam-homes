// 永久收录的本机状态。与归档保存在同一个数据库中，该数据库只能由创建它的设备和服务打开。
// 这里只记录证据和结论。删除档案由调用方执行，Pi 原会话不受影响。

import type { DatabaseSync } from "node:sqlite";
import {
	type Activity,
	DEFAULT_RETENTION_DAYS,
	dueAt,
	isRetentionDays,
	NEW_RETENTION,
	type PastDays,
	type RetentionDecision,
	type RetentionEffect,
	type RetentionEvent,
	type RetentionState,
	retentionDecision,
} from "./retention-clock.ts";

/** 下次读取活动时间的起点：只读编号大于 `after` 的条目，只汇总晚于 `since` 的活动。 */
export type SurveyFrom = { after: number; since: number };
/**
 * 一次读取的结果。`through` 是开始读取时会话内所有对话的最大条目编号，会话数据还原到较早的状态后可能小于 `after`。
 * `activity` 为 null 表示没有活动。
 */
export type Survey = SurveyFrom & { through: number; activity: Activity | null };

export type RetentionAction = Exclude<RetentionEffect, "none">;
export type RetentionEntry = {
	session: string;
	phase: RetentionState["phase"];
	last: number | null;
	/** 此后一直没有活动时的到期时间。已有结论或尚未完成首次扫描时为 null。 */
	due: number | null;
	doubt: boolean;
	/** 已完成首次扫描。 */
	scanned: boolean;
	/** 已收到原会话的删除通知，尚未处理。 */
	removed: boolean;
	/** 尚未执行或确认的操作。 */
	action: RetentionEffect;
};

type Host = {
	readonly db: DatabaseSync;
	atomic(fn: () => void): void;
	/** 本设备有该会话的档案，且没有禁录。含待发送的内容。 */
	recorded(session: string): boolean;
	/** 本设备可能有档案的会话，须再用 `recorded` 确认。 */
	sessions(): Iterable<string>;
	now(): number;
};

const weight: Record<RetentionEffect, number> = { none: 0, review: 1, keep: 2, forget: 3 };
const stronger = (a: RetentionEffect, b: RetentionEffect) => (weight[b] > weight[a] ? b : a);

export class Retention {
	readonly #host: Host;
	#listener = () => {};
	/** 本次运行中各会话收到删除通知的次数。 */
	readonly #heard = new Map<string, number>();
	constructor(host: Host) {
		this.#host = host;
		// `known` 是已读取活动时间的最大条目编号，-1 表示须从授权起点重新读取。`action` 是尚未执行或确认的操作。
		host.db.exec(`CREATE TABLE IF NOT EXISTS retention(session TEXT PRIMARY KEY,state TEXT NOT NULL,known INTEGER NOT NULL,action TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS retention_removals(session TEXT PRIMARY KEY,at INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS retention_days(slot INTEGER PRIMARY KEY CHECK(slot=1),days INTEGER NOT NULL,past TEXT NOT NULL) STRICT;`);
	}

	now() {
		return this.#host.now();
	}
	/** 出现待处理的操作、删除通知或天数改动时调用 `listener`，返回取消函数。只支持一个监听者。 */
	observe(listener: () => void): () => void {
		this.#listener = listener;
		return () => {
			if (this.#listener === listener) this.#listener = () => {};
		};
	}

	#rules(): { days: number; past: PastDays[] } {
		const row = this.#host.db.prepare("SELECT days,past FROM retention_days").get();
		return row ? { days: Number(row.days), past: JSON.parse(String(row.past)) } : { days: DEFAULT_RETENTION_DAYS, past: [] };
	}
	get days() {
		return this.#rules().days;
	}
	/** 修改天数只影响之后的判断。此前是否到期仍按当时的天数计算。 */
	setDays(days: number) {
		if (!isRetentionDays(days)) throw new Error("保留天数无效");
		const rules = this.#rules();
		if (rules.days === days) return;
		const now = this.#host.now();
		// 系统时钟曾经超前时，以前的时间可能晚于现在。
		const past = [...rules.past, { days: rules.days, until: now }].map((rule) => ({ ...rule, until: Math.min(rule.until, now) }));
		this.#host.db.prepare("INSERT OR REPLACE INTO retention_days VALUES(1,?,?)").run(days, JSON.stringify(past));
		this.#listener();
	}

	#row(session: string) {
		const row = this.#host.db.prepare("SELECT state,known,action FROM retention WHERE session=?").get(session);
		return row
			? { state: JSON.parse(String(row.state)) as RetentionState, known: Number(row.known), action: row.action as RetentionEffect }
			: { state: NEW_RETENTION, known: 0, action: "none" as RetentionEffect };
	}
	/** 依次处理事件并保存。须在事务中调用。 */
	#apply(session: string, events: readonly RetentionEvent[], known?: number) {
		const row = this.#row(session);
		const facts = { ...this.#rules(), now: this.#host.now(), recorded: this.#host.recorded(session) };
		let { state, action } = row;
		for (const event of events) {
			const decision: RetentionDecision = retentionDecision(state, event, facts);
			state = decision.state;
			action = stronger(action, decision.effect);
		}
		this.#host.db
			.prepare("INSERT OR REPLACE INTO retention VALUES(?,?,?,?)")
			.run(session, JSON.stringify(state), known ?? row.known, action);
	}

	/** `start` 是授权的起始编号，此前的条目不读取。没有档案或已有结论的会话返回 null。 */
	surveyFrom(session: string, start: number): SurveyFrom | null {
		if (!this.#host.recorded(session)) return null;
		const { state, known } = this.#row(session);
		return state.phase === "active" ? { after: Math.max(start, known), since: state.last ?? 0 } : null;
	}
	/** 保存一次读取的结果。起点与当前状态不符时不保存，返回 false，下次从新的起点读取。 */
	surveyed(session: string, start: number, { after, since, through, activity }: Survey): boolean {
		let saved = false;
		let acted = false;
		this.#host.atomic(() => {
			const from = this.surveyFrom(session, start);
			if (from === null || from.after !== after || from.since !== since) return;
			const { state, known, action } = this.#row(session);
			const events: RetentionEvent[] = [];
			// 授权起点越过了未读的条目，或条目编号变小后可能重复使用。无法确认遗漏的活动在何时，按时间不明处理。
			if (state.scanned && ((known >= 0 && after > known) || through < after))
				events.push({ kind: "activity", first: 0, last: 0, gap: 0, continuous: false });
			else if (activity !== null) events.push({ kind: "activity", ...activity, continuous: true });
			this.#apply(session, [...events, { kind: "scanned" }], through);
			saved = true;
			acted = this.#row(session).action !== action;
		});
		if (acted) this.#listener();
		return saved;
	}

	/**
	 * 不启动工作进程的检查，只处理完成过首次扫描的会话。只有确认最后一次活动之后没有遗漏时，`current` 才能为 true。
	 * 本机调度不使用：Roam 无法确认已归档会话的最后活动，这类会话等恢复后再读取。
	 */
	check(session: string, { presence, current }: Omit<Extract<RetentionEvent, { kind: "check" }>, "kind">) {
		this.#host.atomic(() => {
			if (this.#row(session).state.scanned) this.#apply(session, [{ kind: "check", presence, current }]);
		});
	}
	/** 立即永久收录，返回是否已是永久档案。没有档案，或已决定删除时返回 false。 */
	preserve(session: string): boolean {
		this.#host.atomic(() => {
			if (this.#host.recorded(session)) this.#apply(session, [{ kind: "preserve" }]);
		});
		this.#listener();
		return this.canPublish(session);
	}
	/** 本机仍有档案，且已永久收录、没有禁录。 */
	canPublish(session: string): boolean {
		return this.#host.recorded(session) && this.#row(session).state.phase === "permanent";
	}
	/**
	 * 本机状态丢失或回退后，按另外保存的永久记录恢复，返回是否有改变。
	 * 已决定但尚未执行的自动删除也一并取消：这份记录说明该决定有误。已禁录的会话不能恢复。
	 */
	restore(session: string): boolean {
		let restored = false;
		this.#host.atomic(() => {
			const { state, known } = this.#row(session);
			if (!this.#host.recorded(session) || state.phase === "permanent") return;
			this.#host.db
				.prepare("INSERT OR REPLACE INTO retention VALUES(?,?,?,'none')")
				.run(session, JSON.stringify({ ...state, phase: "permanent" } satisfies RetentionState), known);
			restored = true;
		});
		return restored;
	}

	/**
	 * 记下宿主的删除通知，只写本机，可重复调用。没有档案的会话不记录。
	 * 通知只有会话编号，再次收到时无法区分是清理重试，还是会话还原后又被删除，因此以最近一次的时间为准：
	 * 此时仍未到期，则每次删除时都未到期。这里不下结论，由 `replay` 确认后处理。
	 */
	receive(session: string) {
		if (!this.#host.recorded(session)) return;
		this.#host.db
			.prepare("INSERT INTO retention_removals VALUES(?,?) ON CONFLICT(session) DO UPDATE SET at=max(at,excluded.at)")
			.run(session, this.#host.now());
		this.#heard.set(session, this.heard(session) + 1);
		this.#listener();
	}
	/** 本次运行中收到该会话删除通知的次数，用于发现核实期间的新通知。 */
	heard(session: string): number {
		return this.#heard.get(session) ?? 0;
	}
	/**
	 * 收到删除通知之后，已确认宿主中仍有该会话，例如数据已还原。此前的通知、尚未执行的删除和待核实的结论都失效，
	 * 重新核实活动。还原后的条目可能重复使用原来的编号，因此从授权起点重新读取。永久收录和禁录不受影响。
	 */
	returned(session: string) {
		this.#host.atomic(() => {
			this.#host.db.prepare("DELETE FROM retention_removals WHERE session=?").run(session);
			if (!this.#host.recorded(session) || this.#row(session).state.phase === "permanent") return;
			this.#reopen(session);
			this.#apply(session, [{ kind: "check", presence: "live", current: false }], -1);
		});
	}
	/** 撤销尚未执行的删除或待核实的结论。须在事务中调用。 */
	#reopen(session: string) {
		const { state, known } = this.#row(session);
		this.#host.db
			.prepare("INSERT OR REPLACE INTO retention VALUES(?,?,?,?)")
			.run(session, JSON.stringify({ ...state, phase: "active" } satisfies RetentionState), known, state.doubt ? "review" : "none");
	}
	/** 处理记下的删除通知。`gone` 确认宿主中已没有该会话；返回 false 或失败时保留通知，留待下次。 */
	async replay(gone: (session: string) => Promise<boolean>) {
		for (const { session: id } of this.#host.db.prepare("SELECT session FROM retention_removals ORDER BY at,session").all()) {
			const session = String(id);
			if (!(await gone(session).catch(() => false))) continue;
			this.#host.atomic(() => {
				const removal = this.#host.db.prepare("SELECT at FROM retention_removals WHERE session=?").get(session);
				if (!removal) return;
				if (this.#host.recorded(session)) {
					// 决定删除后又收到通知，按新的时间重新判断。
					if (this.#row(session).state.phase === "forgotten") this.#reopen(session);
					this.#apply(session, [{ kind: "removed", at: Number(removal.at), owned: true }]);
				}
				this.#host.db.prepare("DELETE FROM retention_removals WHERE session=?").run(session);
			});
		}
	}

	/** 本设备有档案且没有禁录的会话，包括尚无状态的会话。 */
	*sessions(): Generator<string> {
		for (const session of [...this.#host.sessions()]) if (this.#host.recorded(session)) yield session;
	}
	/** 单个会话的状态。没有档案或已禁录时返回 undefined。 */
	entry(session: string): RetentionEntry | undefined {
		if (!this.#host.recorded(session)) return undefined;
		const { state, action } = this.#row(session);
		const { phase, last, scanned, doubt } = state;
		const due = phase === "active" && scanned && last !== null ? (dueAt(last, this.#rules()) ?? null) : null;
		const removed = !!this.#host.db.prepare("SELECT 1 FROM retention_removals WHERE session=?").get(session);
		return { session, phase, last, due, doubt, scanned, removed, action };
	}
	/** 已有状态的各会话。已禁录的会话不列出。 */
	entries(): RetentionEntry[] {
		return this.#rows().flatMap(({ session }) => this.entry(session) ?? []);
	}
	/**
	 * 尚未执行或确认的操作，重启后仍在。`forget` 由 `Library.forget` 执行，成功后自动移除，因此可重复执行。
	 * `keep` 和 `review` 处理后用 `acknowledge` 移除。
	 */
	actions(): { session: string; action: RetentionAction }[] {
		return this.#rows().flatMap(({ session, action }) => (action === "none" ? [] : [{ session, action }]));
	}
	acknowledge(session: string, action: "keep" | "review") {
		this.#host.db.prepare("UPDATE retention SET action='none' WHERE session=? AND action=?").run(session, action);
	}
	#rows() {
		const rows = this.#host.db.prepare("SELECT session,state,action FROM retention ORDER BY session").all();
		return rows
			.map((row) => ({
				session: String(row.session),
				state: JSON.parse(String(row.state)) as RetentionState,
				action: row.action as RetentionEffect,
			}))
			.filter(({ session }) => this.#host.recorded(session));
	}
	/** 档案已删除并禁录。须在写入禁录标记的事务中调用。 */
	clear(session: string) {
		this.#host.db.prepare("DELETE FROM retention WHERE session=?").run(session);
		this.#host.db.prepare("DELETE FROM retention_removals WHERE session=?").run(session);
		this.#heard.delete(session);
	}
}
