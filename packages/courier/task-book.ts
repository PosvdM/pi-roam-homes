import { randomUUID } from "node:crypto";
import { digest } from "../core/device.ts";
import type { Hub, StoredUpdate, TaskUpdate } from "../core/homes.ts";
import { sensitive } from "../core/policy.ts";
import { ensure, keyPattern } from "./post.ts";
import { continues, type Entry, type OutcomeKind, type Request, type Task, TaskLog, taskLimits } from "./task-book-log.ts";
import type { Followup, PeerPolicy, Spawn, StopTask, TaskAccess, TaskList, TaskView, TaskViews } from "./task-schema.ts";
import { titleOf } from "./topics.ts";

export { taskLimits } from "./task-book-log.ts";

/**
 * 对方派给本机、尚未结束的当前一轮。cancel 为真时须停止执行并回报。
 * 执行端先报告 running，等 confirmed 和 fresh 都为真后才能首次提交给模型。
 */
export type WorkItem = {
	id: string;
	request: string;
	from: string;
	title: string;
	text: string;
	session?: string;
	expires: number;
	cancel: boolean;
	/** 本轮已报告 running，包括尚待服务端确认的。不表示模型已经开始执行。 */
	started: boolean;
	/** 服务端已接受本轮的 running。 */
	confirmed: boolean;
	/** 本机缓存是最新的，可以启动新的一轮。断线时为假，已提交给模型的一轮不受影响。 */
	fresh: boolean;
};
/** event 唯一标识一次通知。结果和失败的正文须另行读取。 */
export type TaskNotice = {
	id: string;
	request: string;
	session: string;
	event: string;
	kind: OutcomeKind | "expired";
};

/**
 * 无法从服务端事件还原的本机状态，按请求编号保存。
 * 执行端：running 和 outcome 表示该报告未被接受或在发送前撤回，还需收尾；closed 表示收尾也被拒绝。
 * 发起端：cancelled 表示派发仍在队列中，已要求取消；withdrawn 表示取消后未发送；
 * unsent 表示授权变更后未发送；rejected 表示被服务端拒绝。
 * expired 表示已按过期结束，两端都使用。
 */
type LocalState = "running" | "outcome" | "closed" | "cancelled" | "withdrawn" | "unsent" | "rejected" | "expired";
type Local = { state: LocalState; at: number };
type Reason = "stopped" | "revoked" | "expired" | "clock" | "lost" | "denied";

const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const isClosing = (kind: string) => kind === "stopped" || kind === "refused";
const hashed = (...parts: string[]) => digest(JSON.stringify(parts));
const reasons: Record<Reason, string> = {
	stopped: "任务已停止。",
	revoked: "设备授权已变更，任务已终止。",
	expired: "任务已超过有效期，已终止。",
	clock: "两台设备的时钟相差过大，任务未执行。",
	lost: "本机缺少此前的执行记录，任务已终止。",
	denied: "Homes 服务未接受执行报告，任务已终止。",
};
/** 请求未送达时，在卡片中补充的说明。 */
const undelivered: Partial<Record<LocalState, { kind: "failed" | "stopped"; text: string }>> = {
	rejected: { kind: "failed", text: "Homes 服务未接受该请求，任务未送达。双方授权或任务状态可能已变更。" },
	unsent: { kind: "failed", text: "设备授权已变更，请求未发送。" },
	withdrawn: { kind: "stopped", text: "任务在发送前已取消。" },
};
const disabledText = "请先在信使设置中开启按任务分信和新来信提醒";

/** 跨设备任务的账本。会话绑定、授权设置和通知记录只存本机，服务端事件不能创建或修改它们。 */
export class TaskBook {
	readonly #hub: Hub<"tasks">;
	readonly #log: TaskLog;
	readonly #changed: () => void;
	readonly #enabled: () => boolean;
	readonly #local = new Map<string, Local>();
	/** 本次运行中停用策略被拒的设备，以及停止请求被拒的任务。不再自动提交，避免反复被拒。 */
	readonly #refused = new Set<string>();
	#touched = false;
	#closed = false;
	#publishing = false;

	/** enabled 返回本机当前是否允许使用任务，不反映连接状态和服务能力。返回 false 时不启动任务，也不发送待发的任务正文。 */
	constructor(hub: Hub<"tasks">, changed: () => void, enabled: () => boolean) {
		this.#hub = hub;
		this.#changed = changed;
		this.#enabled = enabled;
		this.#log = new TaskLog(hub.device);
		hub.db.exec(`CREATE TABLE IF NOT EXISTS task_policies (peer TEXT PRIMARY KEY,revision TEXT NOT NULL,send INTEGER NOT NULL,receive INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS task_origins (task TEXT PRIMARY KEY,session TEXT NOT NULL,muted INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS task_origin ON task_origins(session);
CREATE TABLE IF NOT EXISTS task_workers (task TEXT PRIMARY KEY,session TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE IF NOT EXISTS task_local (request TEXT PRIMARY KEY,state TEXT NOT NULL,at INTEGER NOT NULL,data TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS task_noticed (event TEXT PRIMARY KEY) STRICT;`);
	}

	async start(signal?: AbortSignal) {
		for (const row of this.#hub.db.prepare("SELECT request,state,at,data FROM task_local").all()) {
			this.#local.set(String(row.request), { state: row.state as LocalState, at: Number(row.at) });
			// Hub 不保留被拒的内容，须从本机记录还原，发起会话才能继续查看。
			if (row.data) this.#log.add(JSON.parse(String(row.data)));
		}
		this.#hub.onRejected = (item, status) => this.#rejected(item, status);
		this.#hub.afterPull = () => this.#touch();
		this.#hub.beforePush = (item) => this.#sendable(item);
		await this.#hub.start((update) => {
			this.#log.add(update);
			this.#touch();
		}, signal);
	}
	async close() {
		this.#closed = true;
		await this.#hub.close();
	}

	/** Hub 在一批事件写入后逐条回放。等同步代码和外层事务结束后再通知，多次变化合并为一次。 */
	#touch() {
		if (this.#touched) return;
		this.#touched = true;
		queueMicrotask(() => {
			this.#touched = false;
			if (this.#closed) return;
			for (const run of [() => this.#settle(), this.#changed]) {
				try {
					run();
				} catch {
					// 定时调用 work 和 notices 时会再次处理。
				}
			}
		});
	}
	get #supported() {
		return this.#hub.supportsTasks?.() === true;
	}
	/** Hub 不提供 live 时不启动任务。 */
	#live() {
		return this.#supported && this.#hub.live?.() === true;
	}

	#row(peer: string) {
		return this.#hub.db.prepare("SELECT revision,send,receive FROM task_policies WHERE peer=?").get(peer) as
			| { revision: string; send: number; receive: number }
			| undefined;
	}
	/** 本机设置须与最新策略事件一致才有效。缓存重建、恢复旧缓存或策略被拒时，一律视为关闭。 */
	#mine(peer: string) {
		const row = this.#row(peer);
		const latest = this.#log.policy(this.#hub.device, peer);
		return row && latest?.id === row.revision ? latest : undefined;
	}
	/**
	 * 启用须经服务端确认，停用立即生效。设备被服务端撤销后，此前的策略和派发仍会留在历史中，
	 * 因此还须核对它仍在设备名单内。断线时沿用上次的名单。
	 */
	#permits(peer: string) {
		const mine = this.#mine(peer);
		const theirs = this.#log.policy(peer, this.#hub.device);
		const registered = this.#hub.devices().some(({ device }) => device === peer);
		const ready = registered && mine && mine.seq > 0 && theirs;
		return {
			send: !!ready && mine.data.send && theirs.data.receive,
			receive: !!ready && mine.data.receive && theirs.data.send,
		};
	}
	access(enabled: boolean, peers: string[]): TaskAccess {
		const supported = this.#supported;
		const usable = supported && enabled && this.#enabled();
		return {
			supported,
			enabled,
			peers: peers.map((peer) => {
				const mine = this.#mine(peer)?.data;
				const permits = this.#permits(peer);
				return {
					peer,
					send: mine?.send ?? false,
					receive: mine?.receive ?? false,
					revision: this.#row(peer)?.revision ?? "",
					canSend: usable && permits.send,
					canReceive: usable && permits.receive,
				};
			}),
		};
	}
	policy({ peer, send, receive, revision }: PeerPolicy): void {
		ensure(revision === (this.#row(peer)?.revision ?? ""), "任务授权已在别处修改，请刷新后重试");
		const mine = this.#mine(peer)?.data;
		if (mine && mine.send === send && mine.receive === receive) return;
		// 无法确认服务是否支持任务时，只接受停用。
		const expands = (send && !mine?.send) || (receive && !mine?.receive);
		ensure(!expands || this.#enabled(), disabledText);
		ensure(!expands || this.#supported, "Homes 服务不支持跨设备任务，或尚未连接");
		this.#setPolicy(peer, send, receive);
	}
	/**
	 * 停用任务时调用，须在 start 之后。关闭本机的全部授权，并停止通知已有任务。
	 * 重新开启会产生新的策略编号，旧任务不能恢复。断线时先在本机生效，连接后再同步。
	 * 可以重复调用，已经停用时不写入任何内容。
	 */
	suspend(): void {
		if (this.#hub.db.prepare("SELECT 1 FROM task_origins WHERE muted=0").get())
			this.#hub.atomic(() => this.#hub.db.exec("UPDATE task_origins SET muted=1 WHERE muted=0"));
		let failure: unknown;
		for (const peer of this.#log.granted()) {
			const row = this.#row(peer);
			// 停用请求被服务端拒绝时，本机仍保持停用，下次运行再提交。
			if (row && !row.send && !row.receive && this.#refused.has(peer)) continue;
			try {
				this.#setPolicy(peer, false, false);
			} catch (error) {
				failure ??= error;
			}
		}
		if (failure) throw failure;
	}
	#setPolicy(peer: string, send: boolean, receive: boolean) {
		const key = randomUUID();
		this.#publish(key, { to: peer, at: Date.now(), kind: "policy", send, receive }, () =>
			this.#hub.db
				.prepare("INSERT OR REPLACE INTO task_policies VALUES (?,?,?,?)")
				.run(peer, this.#id(key), Number(send), Number(receive)),
		);
	}

	#id(key: string) {
		return `${this.#hub.device}/${key}`;
	}
	#publish(key: string, data: TaskUpdate, commit?: () => void) {
		this.#publishing = true;
		try {
			this.#hub.publish({ key, data }, commit);
		} finally {
			this.#publishing = false;
		}
	}
	/**
	 * 内容入队后，停用、撤权、停止或过期都可能使它失效，因此上传前须再次核对。
	 * 已经开始上传的内容无法撤回。收尾、停止和全部关闭的策略始终可以发送。
	 */
	#sendable({ id, data }: StoredUpdate<"tasks">): boolean {
		if (data.kind === "stop" || isClosing(data.kind)) return true;
		if (data.kind === "policy") {
			if (!data.send && !data.receive) return true;
			return this.#enabled() && this.#row(data.to)?.revision === id;
		}
		const task = this.#log.get(data.kind === "dispatch" ? id : data.task);
		if (!task || task.stop || !this.#authorized(task)) return false;
		const { request, running, outcome } = task.round;
		const expired = Date.now() >= request.data.expires;
		if (data.kind === "dispatch" || data.kind === "followup") return request.id === id && !expired && !this.#local.has(id);
		if (this.#local.has(request.id) || (data.kind !== "failed" && !this.#worker(task.id))) return false;
		// running 经服务端确认后才会开始执行。确认前已过期的不再启动，确认后才过期的仍可回报结果。
		if (data.kind === "running") return running?.id === id && !expired;
		return outcome?.id === id && (!expired || !!running?.seq);
	}

	#origin(task: string) {
		const row = this.#hub.db.prepare("SELECT session FROM task_origins WHERE task=?").get(task);
		return row && String(row.session);
	}
	#worker(task: string) {
		const row = this.#hub.db.prepare("SELECT session FROM task_workers WHERE task=?").get(task);
		return row && String(row.session);
	}
	isWorker(session: string): boolean {
		return !!this.#hub.db.prepare("SELECT 1 FROM task_workers WHERE session=?").get(session);
	}
	#owned(session: string, id: string): Task {
		const task = this.#origin(id) === session ? this.#log.get(id) : undefined;
		ensure(task, "找不到该任务");
		return task;
	}
	/** 本机的授权设置也须一致。双方策略变动后，旧任务不能恢复。 */
	#authorized(task: Task) {
		if (!this.#enabled()) return false;
		const incoming = task.to === this.#hub.device;
		const permits = this.#permits(incoming ? task.from : task.to);
		return (incoming ? permits.receive : permits.send) && this.#log.paired(task);
	}

	spawn(session: string, { key, to, title, text }: Spawn): TaskView {
		ensure(sessionPattern.test(session) && !this.isWorker(session), "这个会话不能派发任务");
		this.#checkKey(key);
		const named = titleOf(title);
		ensure(named.length <= taskLimits.title, `任务名不能超过 ${taskLimits.title} 字`);
		this.#checkText(text);
		const wire = hashed("dispatch", session, key);
		const id = this.#id(wire);
		if (this.#log.has(id, id)) {
			const known = this.#owned(session, id);
			ensure(known.to === to && known.dispatch.title === named && known.dispatch.text === text, "该幂等键已用于另一项任务");
			return this.#view(known);
		}
		ensure(this.#enabled(), disabledText);
		ensure(this.#supported, "Homes 服务不支持跨设备任务，或尚未连接");
		const consent = this.#mine(to);
		const grant = this.#log.policy(to, this.#hub.device);
		ensure(consent && grant && this.#permits(to).send, "双方设备尚未同时允许派发任务，请由所有者在信使设置中开启");
		const open = this.#log.all().filter((task) => task.from === this.#hub.device && !this.#settled(task)).length;
		ensure(open < taskLimits.outgoing, `本机最多同时派出 ${taskLimits.outgoing} 项任务，请等待已有任务结束`);
		const at = Date.now();
		this.#publish(
			wire,
			{
				to,
				at,
				kind: "dispatch",
				grant: grant.id,
				consent: consent.id,
				title: named,
				text,
				expires: at + taskLimits.lifetime,
			},
			() => this.#hub.db.prepare("INSERT OR REPLACE INTO task_origins VALUES (?,?,0)").run(id, session),
		);
		return this.#view(this.#owned(session, id));
	}
	followup(session: string, { key, id, after, text }: Followup): TaskView {
		const task = this.#owned(session, id);
		this.#checkKey(key);
		this.#checkText(text);
		const wire = hashed("followup", id, key);
		const known = this.#log.event(id, this.#id(wire))?.data;
		if (known) {
			ensure(known.kind === "followup" && known.after === after && known.text === text, "该幂等键已用于另一次追问");
			return this.#view(task);
		}
		const { outcome, request } = task.round;
		ensure(!task.stop && !this.#ended(request) && continues(outcome), "任务尚未返回结果或已经结束，不能追问");
		ensure(outcome?.id === after, "任务已有更新的进展，请重新查看后再追问");
		ensure(task.rounds < taskLimits.rounds, `每项任务最多 ${taskLimits.rounds} 轮，请另派新任务`);
		ensure(this.#authorized(task), "双方的任务授权已变更，请另派新任务");
		const at = Date.now();
		this.#publish(wire, { to: task.to, at, kind: "followup", task: id, after, text, expires: at + taskLimits.lifetime });
		return this.#view(this.#owned(session, id));
	}
	/**
	 * 授权停用后仍可停止。已有结果的任务保留结果，只关闭后续追问。
	 * 派发尚未确认送达时只在本机取消，不另发停止请求。取消前已经送达的，确认后再补发。
	 */
	stop(session: string, { id }: StopTask): TaskView {
		const task = this.#owned(session, id);
		const { request, outcome } = task.round;
		if (!task.stop && !this.#ended(request) && (!outcome || continues(outcome))) {
			if (request.seq || request.id !== id) this.#stop(task);
			else if (!this.#local.has(id)) this.#record(id, "cancelled");
		}
		return this.#view(this.#owned(session, id));
	}
	#stop({ id, to }: Task) {
		this.#publish(hashed("stop", id), { to, at: Date.now(), kind: "stop", task: id });
	}
	#checkKey(key: string) {
		ensure(keyPattern.test(key), "幂等键只接受英文字母、数字、下划线和短横线");
		ensure(!sensitive(key), "幂等键可能含有凭据，请更换后再发送");
	}
	#checkText(text: string) {
		ensure(text.trim(), "正文不能为空");
		ensure(text.length <= taskLimits.text, `正文不能超过 ${taskLimits.text} 字`);
		ensure(!sensitive(text), "正文可能含有凭据，请去除后再发送");
	}

	list(session: string, { id }: TaskList): TaskViews {
		if (id) {
			const task = this.#origin(id) === session ? this.#log.get(id) : undefined;
			return { tasks: task ? [this.#view(task)] : [] };
		}
		const recent = (task: Task) => Math.max(...task.events.map(({ seq }) => seq || Number.MAX_SAFE_INTEGER));
		const found = this.#hub.db
			.prepare("SELECT task FROM task_origins WHERE session=? ORDER BY rowid DESC")
			.all(session)
			.map(({ task }) => this.#log.get(String(task)))
			.filter((task) => task !== undefined)
			.sort((a, b) => recent(b) - recent(a));
		// 单项任务始终完整。超出总量的较早任务可按编号查询。
		const tasks: TaskView[] = [];
		let size = 0;
		for (const task of found) {
			const view = this.#view(task);
			size += Buffer.byteLength(JSON.stringify(view)) + 1;
			if (tasks.length && size > taskLimits.listBytes) break;
			tasks.push(view);
		}
		return { tasks };
	}
	/** 发起会话和专用执行会话都可以查看。调用方须另行核对查看者的身份。 */
	card(session: string, id: string): TaskView | null {
		const task = session && [this.#origin(id), this.#worker(id)].includes(session) ? this.#log.get(id) : undefined;
		return task ? this.#view(task) : null;
	}
	#view(task: Task): TaskView {
		const { id, from, to, dispatch, events, round } = task;
		const shown: TaskView["events"] = events.map(({ id, device, data }) => ({
			id,
			from: device,
			at: data.at,
			kind: data.kind as TaskView["events"][number]["kind"],
			text: "text" in data ? data.text : "",
		}));
		const local = this.#local.get(round.request.id);
		const note = this.#ended(round.request) && local && undelivered[local.state];
		if (local && note) shown.push({ id: `${round.request.id}#${note.kind}`, from, at: local.at, ...note });
		return { id, from, to, title: dispatch.title, state: this.#state(task), events: shown };
	}
	#state(task: Task): TaskView["state"] {
		const { request, running, outcome } = task.round;
		const ended = this.#ended(request);
		if (ended === "expired") return "expired";
		const note = ended && undelivered[ended];
		if (note) return note.kind;
		if (outcome) return outcome.data.kind === "question" && task.stop ? "stopped" : outcome.data.kind;
		if (ended) return "stopped";
		if (task.stop || this.#recalled(request) || !this.#authorized(task)) return "stopping";
		if (!request.seq) return "queued";
		return running ? "running" : "sent";
	}

	/** 本机已按结束处理，此后收到的报告只供查看。 */
	#ended(request: Request) {
		const state = this.#local.get(request.id)?.state;
		return state === "running" || state === "outcome" || this.#recalled(request) ? undefined : state;
	}
	/** 已要求取消，但结果未定：请求仍在队列中，或撤回前其实已经送达。 */
	#recalled({ id, seq }: Request) {
		const state = this.#local.get(id)?.state;
		return state === "cancelled" || (seq > 0 && (state === "withdrawn" || state === "unsent"));
	}
	#settled({ round }: Task) {
		return !!round.outcome || !!this.#ended(round.request);
	}
	#record(request: string, state: LocalState, data = "") {
		const at = Date.now();
		this.#hub.atomic(() =>
			this.#hub.db.prepare("INSERT OR REPLACE INTO task_local VALUES (?,?,?,?)").run(request, state, at, data),
		);
		this.#local.set(request, { state, at });
	}
	/** status 为 0 时，publish 期间表示未能入队，调用方会收到错误；其他时候表示上传前被撤回，不再重试。 */
	#rejected(item: StoredUpdate<"tasks">, status: number) {
		this.#log.withdraw(item);
		this.#touch();
		if (this.#publishing) return;
		const { data } = item;
		if (data.kind === "policy") {
			if (status && !data.send && !data.receive) this.#refused.add(data.to);
		} else if (data.kind === "stop") this.#refused.add(data.task);
		else if (data.kind === "dispatch" || data.kind === "followup") {
			// 追问尚未送达就已停止时，任务保留上一轮的结果。
			if (data.kind === "followup" && this.#log.get(data.task)?.stop) return;
			const cancelled = this.#local.get(item.id)?.state === "cancelled";
			const state = cancelled ? "withdrawn" : Date.now() >= data.expires ? "expired" : status ? "rejected" : "unsent";
			const saved = { ...item, seq: 0 };
			this.#record(item.id, state, JSON.stringify(saved));
			this.#log.add(saved);
		} else {
			this.#record(data.request, isClosing(data.kind) ? "closed" : data.kind === "running" ? "running" : "outcome");
		}
	}

	#incoming() {
		return this.#log
			.all()
			.filter((task) => task.to === this.#hub.device && !this.#settled(task) && !this.#reported(task.id, task.round.request.id));
	}
	/**
	 * 每轮最多提交一个终态，待服务端确认期间也视为已回报。执行结果与收尾使用不同的键：
	 * 结果被服务端明确拒绝并撤回后，才能另行收尾。
	 */
	#reported(task: string, request: string): Entry | undefined {
		return (
			this.#log.event(task, this.#id(hashed("outcome", request))) ?? this.#log.event(task, this.#id(hashed("closing", request)))
		);
	}
	/** 当前一轮不能执行的原因。 */
	#reason(task: Task, now = Date.now()): Reason | undefined {
		const { request } = task.round;
		if (now >= request.data.expires) return "expired";
		if (task.stop) return "stopped";
		if (!this.#authorized(task)) return "revoked";
		if (request.data.at > now + taskLimits.skew) return "clock";
		// 缓存重建或恢复旧缓存后，任务可能已经执行过，不能在新会话中重新执行。
		if ((task.round.running || task.rounds > 1) && !this.#worker(task.id)) return "lost";
		return this.#local.has(request.id) ? "denied" : undefined;
	}
	/** 缓存不是最新时，不判定任务过期，也不代为回报。 */
	#settle() {
		if (!this.#live()) return;
		const now = Date.now();
		for (const task of this.#log.all()) {
			const { request } = task.round;
			// 尚未送达的请求由 Hub 在上传前核对。
			if (task.from !== this.#hub.device || this.#settled(task) || !request.seq) continue;
			if (now >= request.data.expires) {
				this.#record(request.id, "expired");
				this.#touch();
			} else if (this.#recalled(request) && !task.stop && !this.#refused.has(task.id)) this.#stop(task);
		}
		for (const task of this.#incoming()) {
			const request = task.round.request.id;
			const reason = this.#reason(task, now);
			// 已建专用会话的任务由执行端停止后回报。结果被拒时执行已经结束，可以直接收尾。
			if (!reason || (this.#worker(task.id) && this.#local.get(request)?.state !== "outcome")) continue;
			// 从未启动的过期任务由发起设备自行判定，不再回报。
			if (reason === "expired" && !this.#worker(task.id)) {
				this.#record(request, "expired");
				this.#touch();
			} else this.#close(task, reason);
		}
	}
	#close(task: Task, reason: Reason) {
		const kind = reason === "stopped" || this.#worker(task.id) ? "stopped" : "refused";
		this.#outcome(task, kind, reasons[reason]);
	}
	#outcome(task: Task, kind: OutcomeKind, text: string) {
		const request = task.round.request.id;
		this.#publish(hashed(isClosing(kind) ? "closing" : "outcome", request), {
			to: task.from,
			at: Date.now(),
			kind,
			task: task.id,
			request,
			text,
		});
	}

	/** 按服务端顺序返回，取消项在前。重启后再次返回执行中的任务，调用方须避免重复执行。 */
	work(): WorkItem[] {
		this.#settle();
		const live = this.#live();
		const cancelled: WorkItem[] = [];
		const active: WorkItem[] = [];
		const waiting: WorkItem[] = [];
		for (const task of this.#incoming().sort((a, b) => a.round.request.seq - b.round.request.seq)) {
			const { request, running } = task.round;
			const session = this.#worker(task.id);
			const cancel = !!this.#reason(task);
			const item: WorkItem = {
				id: task.id,
				request: request.id,
				from: task.from,
				title: task.dispatch.title,
				text: request.data.text,
				...(session ? { session } : {}),
				expires: request.data.expires,
				cancel,
				started: !!running,
				confirmed: !!running?.seq,
				fresh: live,
			};
			if (cancel) {
				if (session) cancelled.push(item);
			} else if (running) {
				// 断线不影响已开始的一轮。已有绑定但本轮尚未开始的，仍须等待连接恢复。
				active.push(item);
			} else if (live) waiting.push(item);
		}
		return [...cancelled, ...active, ...waiting.slice(0, taskLimits.waiting)];
	}
	#current(id: string, request: string) {
		const task = this.#log.get(id);
		if (task?.to !== this.#hub.device || task.round.request.id !== request) return;
		return this.#settled(task) || this.#reported(id, request) ? undefined : task;
	}
	/** 不检查连接状态。执行中的任务在断线期间仍然有效。 */
	valid(id: string, request: string): boolean {
		const task = this.#current(id, request);
		return !!task && !this.#reason(task);
	}
	/** 一项任务只能绑定一个专用会话，后续追问沿用。重复绑定同一会话返回 true。 */
	bind(id: string, session: string): boolean {
		const task = this.#log.get(id);
		if (!sessionPattern.test(session) || !task || !this.#live() || !this.valid(id, task.round.request.id)) return false;
		const known = this.#worker(id);
		if (known) return known === session;
		if (this.isWorker(session) || this.#hub.db.prepare("SELECT 1 FROM task_origins WHERE session=?").get(session)) return false;
		this.#hub.atomic(() => this.#hub.db.prepare("INSERT INTO task_workers VALUES (?,?)").run(id, session));
		return true;
	}
	/**
	 * 相同报告可以重复提交。过长或为空的结果改报失败，可能含有凭据的改报拒绝，都不截断。
	 * 失败和收尾只接受简短说明，不合要求时换成固定文字。
	 * 任务已停止或撤权时，只回报固定的终止说明。服务端确认开始后才过期的任务，仍可回报结果。
	 */
	report(id: string, request: string, kind: "running" | OutcomeKind, text: string): void {
		const safe = this.#safe(kind, text);
		const prior = this.#reported(id, request)?.data;
		if (prior) {
			const same = prior.kind === safe.kind && (isClosing(prior.kind) || ("text" in prior && prior.text === safe.text));
			// 收尾已代替执行结果时，迟到的结果直接丢弃。
			ensure(kind === "running" || same || isClosing(prior.kind), "本轮已经结束，不能改写结果");
			return;
		}
		const round = this.#log.get(id)?.round.request;
		if (round?.id === request && this.#ended(round)) return;
		const task = this.#current(id, request);
		ensure(task, "找不到执行中的任务");
		const reason = this.#reason(task);
		if (kind === "running") {
			ensure(!text, "开始执行的报告不能包含正文");
			ensure(this.#worker(id), "任务尚未绑定专用会话");
			ensure(!reason, reason ? reasons[reason] : "");
			if (!task.round.running)
				this.#publish(hashed("running", request), { to: task.from, at: Date.now(), kind, task: id, request, text: "" });
			return;
		}
		ensure(isClosing(kind) || kind === "failed" || this.#worker(id), "任务尚未绑定专用会话");
		const late = reason === "expired" && task.round.running?.seq && !isClosing(kind) && !task.stop && this.#authorized(task);
		if (!reason || late) this.#outcome(task, safe.kind as OutcomeKind, safe.text);
		else this.#close(task, reason);
	}
	#safe(kind: "running" | OutcomeKind, text: string): { kind: "running" | OutcomeKind; text: string } {
		if (kind === "running") return { kind, text };
		if (kind !== "result" && kind !== "question") {
			const safe = text.trim() && text.length <= taskLimits.reason && !sensitive(text);
			return { kind, text: safe ? text : kind === "failed" ? "执行失败。" : "任务已终止。" };
		}
		if (!text.trim()) return { kind: "failed", text: "执行结束，但没有可发送的文字。" };
		if (text.length > taskLimits.text)
			return { kind: "failed", text: `执行结果超过 ${taskLimits.text} 字，未发送。请缩小任务范围后重新派发。` };
		if (sensitive(text)) return { kind: "refused", text: "执行结果可能含有凭据，未发送。" };
		return { kind, text };
	}

	/** 只通知真正的发起会话，并且只通知当前一轮的终态。 */
	notices(): TaskNotice[] {
		if (!this.#enabled()) return [];
		this.#settle();
		const seen = this.#hub.db.prepare("SELECT 1 FROM task_noticed WHERE event=?");
		const notices: TaskNotice[] = [];
		for (const row of this.#hub.db.prepare("SELECT task,session FROM task_origins WHERE muted=0 ORDER BY rowid").all()) {
			const task = this.#log.get(String(row.task));
			if (!task || !this.#settled(task)) continue;
			const { outcome } = task.round;
			const request = task.round.request.id;
			const ended = this.#ended(task.round.request);
			// 发起会话自己停止了待回答的任务，不必再通知。
			if (!ended && task.stop && outcome?.data.kind === "question") continue;
			const kind = ended === "expired" ? ended : ended ? (undelivered[ended]?.kind ?? "failed") : outcome?.data.kind;
			const event = ended ? `${request}#${kind}` : outcome?.id;
			if (kind && event && !seen.get(event)) notices.push({ id: task.id, request, session: String(row.session), event, kind });
		}
		return notices;
	}
	noticed(event: string): void {
		this.#hub.atomic(() => this.#hub.db.prepare("INSERT OR IGNORE INTO task_noticed VALUES (?)").run(event));
	}
}
