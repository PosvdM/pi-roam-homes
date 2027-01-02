import { checkValue, int, obj, oneOf, opt, SessionId, str } from "@earendil-works/pi-roam/v1";
import { digest } from "../core/device.ts";
import type { Hub, MailUpdate, SessionPoint, StoredUpdate } from "../core/homes.ts";
import { boundary, Checklist, type Letter, type Send, type Step } from "./contract.ts";
import { HandoffBook } from "./handoff-book.ts";
import { ensure, type Item, keyPattern, type Offer, outcome, type Post, permits, validate } from "./post.ts";
import { originOf, type Row, titleOf } from "./topics.ts";

const common = {
	at: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	to: str({ min: 1, max: 40 }),
	text: str({ max: 6000 }),
	checklist: opt(Checklist),
};
const id = str({ min: 1, max: 110 });
const point = obj({ session: SessionId, ...boundary });
const Message = obj({
	permit: opt(obj({ consent: id, grant: id })),
	point: opt(point),
	...common,
	kind: oneOf("message", "help", "handoff"),
	topic: opt(id),
	title: opt(str({ min: 1, max: 80 })),
});
const Progress = obj({
	point: opt(point),
	...common,
	kind: oneOf("step"),
	letter: id,
	parent: id,
	action: oneOf("received", "reply", "decline", "ready", "release", "take", "return", "cancel"),
});

type Entry = { point?: SessionPoint; id: string; seq: number; parent: string; to: string; step: Step };
type Thread = { original?: Letter; offer?: Offer; seq: number; entries: Entry[] };
type Source = Hub<"courier"> & { onRejected?: (item: StoredUpdate<"courier">, status: number) => void };
type Projection = { letter: Letter; passed: Map<Step["action"], string> };

const advances = (action: Step["action"]) => action === "ready" || action === "release" || action === "take";
const stoppedText =
	"自动交接已停止：实例已有其他成员，或原会话已共享、归档或删除，待发的信件或步骤未再上传。先前的提交可能已到达服务端，核对双方进展前不要恢复已放行或待接手的工作。请先确认实例仅自己使用、原会话仍为私人会话，再取消、拒绝或退回原交接，需要时重新发起。点击“立即同步”可清除此提示。";
const hashed = (...parts: string[]) => digest(JSON.stringify(parts));
/**
 * 固定信箱沿用原幂等键。主题信的键与主题一起散列，不同任务可以使用相同的键。
 * 形似散列值的固定信箱键也要散列，避免与主题信或步骤的键重复。
 */
function wireKey(key: string, topic?: string) {
	if (topic) return hashed("letter", topic, key);
	return /^[a-f0-9]{64}$/.test(key) ? hashed("letter", "", key) : key;
}
function parentOf(letter: string, passed: Projection["passed"], action: Step["action"]) {
	if (action === "release") return passed.get("ready");
	if (action === "take" || action === "return") return passed.get("release");
	return letter;
}

/** Homes 模式。服务端核实设备身份、主题成员和交接顺序，本机按服务端序号还原进展。 */
export class HomesPost implements Post {
	readonly #hub: Source;
	readonly #threads = new Map<string, Thread>();
	readonly book: HandoffBook;
	/** confirmed 为 true 时要求原信已获服务端确认。personal 返回 false 表示持有交接的会话已不再仅所有者自己使用。 */
	constructor(
		hub: Source,
		enabled: () => boolean,
		authorized: (id: string, confirmed: boolean) => boolean,
		personal?: (id: string, confirmed: boolean) => Promise<boolean>,
	) {
		this.book = new HandoffBook(hub, enabled);
		hub.beforePush = ({ id, data }) => {
			if (data.kind === "handoffPolicy") return this.book.canPush(id, data);
			if (data.kind !== "step") return !data.permit || authorized(id, false);
			if (!advances(data.action)) return true;
			const thread = this.#threads.get(data.letter);
			if (!thread?.original) return false;
			if (!thread.offer) return !data.point && (data.action === "ready" || !thread.original.topic || authorized(data.letter, true));
			const current = this.#project(thread, false);
			return !!current && permits(current.letter, data.action, hub.device === current.letter.from) && authorized(data.letter, true);
		};
		if (personal)
			hub.confirmPush = async ({ id, data }) => {
				if (data.kind === "handoffPolicy") return true;
				const step = data.kind === "step";
				const letter = step ? data.letter : id;
				if ((step && !advances(data.action)) || !this.#threads.get(letter)?.offer) return true;
				if (await personal(letter, step)) return true;
				this.stop(letter);
				return false;
			};
		this.#hub = hub;
		hub.db.exec(`CREATE TABLE IF NOT EXISTS refused_receipts (letter TEXT PRIMARY KEY) STRICT;
 CREATE TABLE IF NOT EXISTS handoff_stopped (letter TEXT PRIMARY KEY,shown INTEGER NOT NULL) STRICT;`);
		hub.onRejected = ({ id, data }, status) => {
			if (data.kind === "handoffPolicy") return this.book.rejected(id, data, status);
			this.#withdraw(id, data);
			if (data.kind === "step" && data.action === "take") this.book.continued(data.letter);
			// 回执由插件自动生成。记下被服务端拒绝的回执，避免每轮接收后重复提交。status 为 0 表示本地入队失败，下轮重试。
			if (status && data.kind === "step" && data.action === "received")
				hub.db.prepare("INSERT OR IGNORE INTO refused_receipts VALUES (?)").run(data.letter);
		};
	}
	get db() {
		return this.#hub.db;
	}
	get device() {
		return this.#hub.device;
	}
	get peers() {
		return this.#hub
			.devices()
			.map(({ device }) => device)
			.filter((device) => device !== this.device);
	}
	set afterPull(run: () => void) {
		this.#hub.afterPull = () => {
			this.book.recover();
			run();
		};
	}
	async start(_interval: number, signal?: AbortSignal) {
		await this.#hub.start((update) => this.#consume(update), signal);
		this.book.recover();
	}
	/** 由所有者手动同步，同时清除已停止交接的提示。停止状态不受影响。 */
	sync() {
		this.#hub.db.exec("UPDATE handoff_stopped SET shown=0 WHERE shown");
		return this.#hub.sync();
	}
	close() {
		return this.#hub.close();
	}
	atomic(fn: () => void) {
		this.#hub.atomic(fn);
	}
	status() {
		const info = this.#hub.status();
		const stopped = this.#stopped();
		const status = stopped && info.status === "ready" ? ("error" as const) : info.status;
		return { ...info, status, problem: info.problem + stopped, transport: "homes" as const, devices: this.#hub.devices() };
	}
	/**
	 * 会话不再仅所有者自己使用时，停止这封信的自动交接。先于移出队列写入，中途退出后待发内容也不会再上传。
	 * 会话恢复私人使用后不能继续，因为先前的提交可能已经到达服务端，双方进展须由所有者核对。
	 */
	stop(letter: string) {
		this.#hub.atomic(() => {
			this.book.block(letter);
			this.#hub.db.prepare("INSERT OR REPLACE INTO handoff_stopped VALUES(?,1)").run(letter);
		});
	}
	/** 交接结束后不再提示。本机接手获得确认时仍要提示，因为会话不会自动接续。 */
	#stopped() {
		const count = this.#hub.db
			.prepare("SELECT letter FROM handoff_stopped WHERE shown")
			.all()
			.filter(({ letter }) => {
				const thread = this.#threads.get(String(letter));
				const current = thread && this.#project(thread, false)?.letter;
				if (!current) return true;
				if (current.state === "taken") return current.to === this.device;
				return !["returned", "cancelled", "declined"].includes(current.state);
			}).length;
		return count ? `有 ${count} 项${stoppedText}` : "";
	}
	/** 数据无效时抛出错误。Hub 跳过这一条并计入同步问题，不影响其他任务。 */
	#consume({ id, device, seq, data }: StoredUpdate<"courier">) {
		ensure(Number.isSafeInteger(seq) && seq >= 0 && (seq > 0 || device === this.device), "信件序号无效");
		if (data.kind === "handoffPolicy") return this.book.consume(device, id, seq, data);
		ensure(checkValue(data.kind === "step" ? Progress : Message, data) === undefined, "信件格式错误");
		ensure(data.to !== device && (device === this.device || data.to === this.device), "信件地址错误");
		const { at, to, text, checklist } = data;
		const body = { at, text, ...(checklist ? { checklist } : {}) };
		if (data.kind === "step") {
			ensure(!data.point || data.action === "take", "只有接管记录可以附接手位置");
			const step: Step = { ...body, from: device, action: data.action };
			validate(step);
			const thread = this.#thread(data.letter);
			const known = thread.entries.find((entry) => entry.id === id);
			// 本机先以 seq 0 入队，服务端确认后再次收到同一条记录。
			if (known) known.seq = Math.max(known.seq, seq);
			else thread.entries.push({ id, seq, parent: data.parent, to, step, ...(data.point ? { point: data.point } : {}) });
			return;
		}
		ensure((data.topic === undefined) === (data.title === undefined), "信件主题不完整");
		ensure(
			(!data.permit && !data.point) || (data.kind === "handoff" && data.topic && data.permit && data.point),
			"自动交接信息不完整",
		);
		validate({ kind: data.kind, ...body });
		if (data.topic) originOf(data.topic);
		const topical = data.topic && data.title ? { topic: data.topic, title: titleOf(data.title) } : {};
		const thread = this.#thread(id);
		thread.seq = Math.max(thread.seq, seq);
		if (data.permit && data.point) thread.offer = { permit: data.permit, point: data.point };
		thread.original ??= { ...body, ...topical, kind: data.kind, id, from: device, to, state: "sent", steps: [] };
	}
	/** 撤回入队失败或被服务端永久拒绝的临时记录。已确认的记录不受影响。 */
	#withdraw(id: string, data: MailUpdate) {
		if (data.kind !== "step") {
			const thread = this.#threads.get(id);
			if (thread && !thread.seq) this.#threads.delete(id);
			return;
		}
		const thread = this.#threads.get(data.letter);
		if (thread) thread.entries = thread.entries.filter((entry) => entry.id !== id || entry.seq > 0);
	}
	#thread(id: string) {
		const thread = this.#threads.get(id) ?? { seq: 0, entries: [] };
		this.#threads.set(id, thread);
		return thread;
	}
	#project({ original, entries, offer, seq: origin }: Thread, includePending: boolean): Projection | undefined {
		if (!original) return;
		const letter: Letter = { ...original, steps: [] };
		const passed: Projection["passed"] = new Map();
		const order = ({ seq }: Entry) => seq || Number.MAX_SAFE_INTEGER;
		for (const { id, seq, parent, to, step, point } of entries.toSorted((a, b) => order(a) - order(b))) {
			// 离线提交的交接步骤可能被服务端拒绝。确认前不显示为已生效，避免两台设备同时执行任务。
			if (!seq && !includePending && letter.kind === "handoff" && (offer || step.action !== "received")) continue;
			if (offer && seq > 0 && (!origin || seq <= origin)) continue;
			if (step.action === "take" && !!point !== !!offer) continue;
			const sending = step.from === letter.from;
			if (!sending && step.from !== letter.to) continue;
			if (to !== (sending ? letter.to : letter.from)) continue;
			if (parent !== parentOf(letter.id, passed, step.action) || !permits(letter, step.action, sending)) continue;
			letter.steps.push(step);
			letter.state = outcome[step.action];
			passed.set(step.action, id);
		}
		return { letter, passed };
	}
	#item(thread: Thread): Item | undefined {
		const confirmed = this.#project(thread, false);
		const letter = confirmed?.letter;
		const latest = this.#project(thread, true)?.letter;
		const take = confirmed?.passed.get("take");
		const taken = take && thread.entries.find((entry) => entry.id === take)?.seq;
		const offer = thread.offer && { ...thread.offer, seq: thread.seq };
		return (
			letter && latest && { letter, latest, verified: true, via: "", ...(offer ? { offer } : {}), ...(taken ? { taken } : {}) }
		);
	}
	items() {
		return [...this.#threads.values()].map((thread) => this.#item(thread)).filter((item) => item !== undefined);
	}
	get(id: string) {
		const thread = this.#threads.get(id);
		return thread && this.#item(thread);
	}
	idOf(key: string, topic?: string) {
		return `${this.device}/${wireKey(key, topic)}`;
	}
	send({ key, to, kind, text, checklist }: Omit<Send, "title">, topic?: Row, commit?: () => void, offer?: Offer) {
		ensure(keyPattern.test(key), "幂等键格式错误");
		// 先前的提交可能已到达服务端，沿用原键会与它冲突。
		ensure(
			!this.#hub.db.prepare("SELECT 1 FROM handoff_stopped WHERE letter=?").get(this.idOf(key, topic?.id)),
			"使用该幂等键的自动交接已停止，请核对双方进展后换用新的幂等键",
		);
		const data: MailUpdate = {
			at: Date.now(),
			to,
			kind,
			text,
			...(checklist ? { checklist } : {}),
			...(topic ? { topic: topic.id, title: topic.title } : {}),
			...offer,
		};
		this.#hub.publish({ key: wireKey(key, topic?.id), data }, commit);
	}
	respond(id: string, { from, at, action, text, checklist }: Step, point?: SessionPoint, commit?: () => void) {
		if (action === "received" && this.#hub.db.prepare("SELECT 1 FROM refused_receipts WHERE letter=?").get(id)) return;
		const thread = this.#threads.get(id);
		const current = thread && this.#project(thread, true);
		const parent = current && parentOf(id, current.passed, action);
		ensure(parent, "缺少上一条确认记录");
		const to = current.letter.from === from ? current.letter.to : current.letter.from;
		const data: MailUpdate = {
			at,
			to,
			text,
			...(checklist ? { checklist } : {}),
			kind: "step",
			letter: id,
			parent,
			action,
			...(point ? { point } : {}),
		};
		// 每台设备对一封信的同一操作只有一个键。重启或重试不会产生第二条步骤。
		this.#hub.publish({ key: hashed("step", id, action), data }, commit);
	}
}
