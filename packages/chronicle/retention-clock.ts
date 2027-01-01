// 永久收录的判定规则。全部为纯函数，不读时钟、不访问数据库，也不执行删除；调用方在同一事务中保存返回的状态并执行 effect。
// 只在来源设备上判定。无法证明时保留档案，既不删除，也不提前转为永久。

export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 3650;
export const DEFAULT_RETENTION_DAYS = 14;

const DAY = 24 * 60 * 60 * 1000;
/** 系统校时造成的小幅回拨不算时钟异常。 */
const SKEW = 5 * 60 * 1000;
/** Date 可表示的最大毫秒数。 */
const MAX_TIME = 8.64e15;

/** 单个会话的状态，只含标志和时间，可直接存为 JSON 或表中的一行。 */
export type RetentionState = {
	/**
	 * `active` 尚未永久收录。`permanent` 已永久收录，只有所有者手动删除才能改变。
	 * `unresolved` 原会话已删除，但无法证明当时未到期，档案保留，由所有者决定。
	 * `forgotten` 已决定删除并禁录，此处的事件都不能恢复。
	 */
	readonly phase: "active" | "permanent" | "unresolved" | "forgotten";
	/** 已完成首次完整扫描。在此之前不判断是否到期。 */
	readonly scanned: boolean;
	/** 已知最后一次活动的时间，没有时为 null。 */
	readonly last: number | null;
	/** 有过时间不明的活动，或可能漏过一次到期。此后不自动删除，仍可按 `last` 转为永久。 */
	readonly doubt: boolean;
	/** 时钟异常期间有活动。时钟恢复后，以恢复时的时间作为该活动时间的上限。 */
	readonly unplaced: boolean;
	/** 最近一次确认会话存在的时间，用于识别时钟回拨和过时的删除事件。 */
	readonly seen: number;
};

/** 一批活动的时间摘要，不含正文。`gap` 为相邻两次活动的最大间隔。 */
export type Activity = {
	readonly first: number;
	readonly last: number;
	readonly gap: number;
};

export type RetentionEvent =
	/**
	 * 采集到的一批活动，包括真人输入和助手最终回答，正文被过滤的也算。首次补录的批次同样上报。
	 * `continuous` 表示上次记录之后的所有活动都在这一批中。切换过主对话、暂停或共享后继续、游标回退时须为 false。
	 */
	| ({ readonly kind: "activity"; readonly continuous: boolean } & Activity)
	/** 一次完整扫描结束，扫描到的活动都已用 `activity` 上报。 */
	| { readonly kind: "scanned" }
	/**
	 * 启动时和定时检查。`archived` 指原会话在 Pi 中已归档，`unknown` 指宿主未就绪或读取失败。
	 * `current` 表示已确认 `last` 之后没有未扫描的活动。
	 */
	| { readonly kind: "check"; readonly presence: "live" | "archived" | "missing" | "unknown"; readonly current: boolean }
	/**
	 * 宿主通知原会话已彻底删除。`at` 为最近一次收到通知的时间，不能用处理时间代替，未知时为 null。
	 * `owned` 表示已确认该会话属于本设备当前绑定的档案，且宿主中已不存在。
	 */
	| { readonly kind: "removed"; readonly at: number | null; readonly owned: boolean }
	/** 所有者选择立即永久收录。 */
	| { readonly kind: "preserve" }
	/** 所有者手动删除档案。 */
	| { readonly kind: "forget" };

export type PastDays = { readonly days: number; readonly until: number };

export type RetentionFacts = {
	/** 当前时间，Unix 毫秒。 */
	readonly now: number;
	/** 所有者设置的天数。无效时不转为永久，也不自动删除。 */
	readonly days: number;
	/** 以前的天数设置，按时间先后排列，`until` 为改用下一个设置的时间。是否到期按当时生效的天数判断。 */
	readonly past?: readonly PastDays[];
	/** 本设备已有该会话的档案，含待发送的内容。处理 `activity` 时指这一批写入之前。 */
	readonly recorded: boolean;
};

/**
 * `none` 无须操作。`keep` 保留为永久档案。`forget` 删除档案并禁录。`review` 标为待核实，档案不变。
 * 都不涉及删除 Pi 原会话。
 */
export type RetentionEffect = "none" | "keep" | "forget" | "review";
export type RetentionDecision = { readonly state: RetentionState; readonly effect: RetentionEffect };

/** 没有记录的会话从此状态开始，包括升级前已有档案的会话。 */
export const NEW_RETENTION: RetentionState = Object.freeze({
	phase: "active",
	scanned: false,
	last: null,
	doubt: false,
	unplaced: false,
	seen: 0,
});

const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= MAX_TIME;

export const isRetentionDays = (value: unknown): value is number =>
	Number.isSafeInteger(value) && Number(value) >= MIN_RETENTION_DAYS && Number(value) <= MAX_RETENTION_DAYS;

const limitOf = (days: number) => (isRetentionDays(days) ? days * DAY : undefined);

/**
 * 汇总一批活动的时间，顺序不限：排队的输入可能在较晚的回答之后入库。没有活动时返回 undefined。
 * 含无效时间时各项均为 0，由 `retentionDecision` 按时间不明处理。
 */
export function activityOf(times: readonly number[]): Activity | undefined {
	if (times.length === 0) return undefined;
	if (!times.every(isTime)) return { first: 0, last: 0, gap: 0 };
	const sorted = times.toSorted((a, b) => a - b);
	let gap = 0;
	for (let i = 1; i < sorted.length; i++) gap = Math.max(gap, sorted[i] - sorted[i - 1]);
	return { first: sorted[0], last: sorted[sorted.length - 1], gap };
}

const isActivity = ({ first, last, gap }: Activity) =>
	isTime(first) && isTime(last) && first <= last && Number.isSafeInteger(gap) && gap >= 0 && gap <= last - first;

/** 可信的当前时间。时间无效或明显早于上次确认的时间时返回 undefined。 */
const clockOf = ({ seen }: RetentionState, now: number) => (isTime(now) && now >= seen - SKEW ? Math.max(now, seen) : undefined);

/** 确认会话在 `clock` 时存在。 */
const seenAt = (state: RetentionState, clock: number): RetentionState => ({
	...state,
	seen: clock,
	...(state.unplaced ? { last: clock, unplaced: false } : {}),
});

/** 标为存疑，仅首次需要提示。 */
const doubted = (state: RetentionState, more: Partial<RetentionState> = {}): RetentionDecision => ({
	state: { ...state, ...more, doubt: true },
	effect: state.doubt ? "none" : "review",
});

const permanent = (state: RetentionState): RetentionDecision => ({ state: { ...state, phase: "permanent" }, effect: "keep" });

/** 从 `last` 起一直没有活动时到期的时间。天数改动过时，取其中最早满足当时设置的时间。 */
export function dueAt(last: number, { days, past = [] }: Pick<RetentionFacts, "days" | "past">): number | undefined {
	let since = last;
	for (const rule of past) {
		const due = Math.max(last + rule.days * DAY, since);
		if (due < rule.until) return due;
		since = Math.max(since, rule.until);
	}
	const limit = limitOf(days);
	return limit === undefined ? undefined : Math.max(last + limit, since);
}

/** `from` 到 `to` 期间生效过的各个时限中最短和最长的。无效的设置按最不利的情况计算。 */
function limitsBetween(from: number, to: number, { days, past = [] }: RetentionFacts) {
	const used = past.filter(({ until }, i) => until > from && (past[i - 1]?.until ?? 0) <= to).map((rule) => rule.days * DAY);
	const current = limitOf(days);
	if ((past.at(-1)?.until ?? 0) <= to) used.push(current ?? DAY);
	return { shortest: Math.min(...used), longest: current === undefined ? Number.POSITIVE_INFINITY : Math.max(...used) };
}

/** 按最后一次活动到 `clock` 的时长判断是否到期。调用方须已确认其间没有其他活动。 */
function ripen(state: RetentionState, clock: number, facts: RetentionFacts): RetentionDecision {
	const due = state.scanned && facts.recorded && state.last !== null ? dueAt(state.last, facts) : undefined;
	return due !== undefined && clock >= due ? permanent(state) : { state, effect: "none" };
}

function onActivity(
	state: RetentionState,
	event: Activity & { readonly continuous: boolean },
	facts: RetentionFacts,
): RetentionDecision {
	const clock = clockOf(state, facts.now);
	if (clock === undefined) return doubted(state, { unplaced: true });
	const before = seenAt(state, clock);
	// 时间不明的活动不会晚于现在，按现在计算只会推迟到期。
	if (!isActivity(event) || event.last > clock + SKEW) return doubted(before, { last: clock });
	const { first, last, gap } = event;
	const next = { ...before, last: Math.max(before.last ?? 0, Math.min(last, clock)) };
	// 首次补录只看最后一次活动，不计历史中的间隔。没有档案时也没有可以永久收录的内容。
	if (!before.scanned || before.last === null || !facts.recorded) return { state: next, effect: "none" };

	const due = dueAt(before.last, facts);
	// 摘要只给出最大间隔的长度，不知道它在何时，因此天数改动过时须满足期间的每个设置才算到期。
	const { shortest, longest } = limitsBetween(first, last, facts);
	// 这一批可能含早于 `before.last` 的活动，最大间隔中只有其后的部分有效。
	const inside = gap + Math.min(first - before.last, 0);
	if (event.continuous && ((due !== undefined && first >= due) || inside >= longest)) return permanent(next);
	// 间隔足够长但证据不全：可能已到期，也可能有未采集的活动。
	const possible = first >= (due ?? before.last + DAY) || Math.min(gap, last - before.last) >= shortest;
	return possible ? doubted(next) : { state: next, effect: "none" };
}

function onRemoved(
	state: RetentionState,
	{ at, owned }: { readonly at: number | null; readonly owned: boolean },
	facts: RetentionFacts,
): RetentionDecision {
	const { now, recorded } = facts;
	if (state.phase === "permanent") return { state, effect: "keep" };
	if (state.phase !== "active" || !recorded) return { state, effect: "none" };
	// 收到通知之后又确认过会话存在，说明通知已过时或时钟被回拨。
	if (isTime(at) && at < state.seen - SKEW) return { state, effect: "review" };
	const due = state.last === null ? undefined : dueAt(state.last, facts);
	// 通知不会早于实际删除。收到时未到期，删除时也一定未到期；收到时已到期，则无法得知删除时是否到期。
	const early =
		owned &&
		isTime(at) &&
		isTime(now) &&
		at <= now + SKEW &&
		state.scanned &&
		!state.doubt &&
		due !== undefined &&
		Math.max(at, state.seen) < due;
	// 结论保存在状态中，之后修改天数或重复收到通知都不会改判。
	return early
		? { state: { ...state, phase: "forgotten" }, effect: "forget" }
		: { state: { ...state, phase: "unresolved" }, effect: "review" };
}

/** 根据一个事件给出会话的下一状态和应执行的操作。同一会话的事件须按发生顺序逐个处理。 */
export function retentionDecision(state: RetentionState, event: RetentionEvent, facts: RetentionFacts): RetentionDecision {
	const unchanged = (effect: RetentionEffect): RetentionDecision => ({ state, effect });
	if (state.phase === "forgotten") return unchanged("none");
	if (event.kind === "forget") return { state: { ...state, phase: "forgotten" }, effect: "forget" };
	if (event.kind === "removed") return onRemoved(state, event, facts);
	if (state.phase === "permanent") return unchanged("none");
	if (event.kind === "preserve") return facts.recorded ? permanent(state) : unchanged("none");
	if (state.phase === "unresolved") return unchanged("none");
	if (event.kind === "activity") return onActivity(state, event, facts);

	if (event.kind === "check") {
		if (event.presence === "missing") return unchanged("review");
		if (event.presence === "unknown") return unchanged("none");
	}
	const clock = clockOf(state, facts.now);
	if (clock === undefined) return unchanged("review");
	const next = seenAt(state, clock);
	if (event.kind === "scanned") return ripen({ ...next, scanned: true }, clock, facts);
	return event.current ? ripen(next, clock, facts) : { state: next, effect: "none" };
}
