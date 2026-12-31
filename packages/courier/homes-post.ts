import { checkValue, int, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import { digest } from "../core/device.ts";
import type { Hub, MailUpdate, StoredUpdate } from "../core/homes.ts";
import { Checklist, type Letter, type Send, type Step } from "./contract.ts";
import { ensure, type Item, keyPattern, outcome, type Post, permits, validate } from "./post.ts";
import { originOf, type Row, titleOf } from "./topics.ts";

const common = {
	at: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	to: str({ min: 1, max: 40 }),
	text: str({ max: 6000 }),
	checklist: opt(Checklist),
};
const id = str({ min: 1, max: 110 });
const Message = obj({
	...common,
	kind: oneOf("message", "help", "handoff"),
	topic: opt(id),
	title: opt(str({ min: 1, max: 80 })),
});
const Progress = obj({
	...common,
	kind: oneOf("step"),
	letter: id,
	parent: id,
	action: oneOf("received", "reply", "decline", "ready", "release", "take", "return", "cancel"),
});

type Entry = { id: string; seq: number; parent: string; to: string; step: Step };
type Thread = { original?: Letter; seq: number; entries: Entry[] };
type Source = Hub<"courier"> & { onRejected?: (item: StoredUpdate<"courier">, status: number) => void };
type Projection = { letter: Letter; passed: Map<Step["action"], string> };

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
	constructor(hub: Source) {
		this.#hub = hub;
		hub.db.exec("CREATE TABLE IF NOT EXISTS refused_receipts (letter TEXT PRIMARY KEY) STRICT;");
		hub.onRejected = ({ id, data }, status) => {
			this.#withdraw(id, data);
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
		this.#hub.afterPull = run;
	}
	start(_interval: number, signal?: AbortSignal) {
		return this.#hub.start((update) => this.#consume(update), signal);
	}
	sync() {
		return this.#hub.sync();
	}
	close() {
		return this.#hub.close();
	}
	atomic(fn: () => void) {
		this.#hub.atomic(fn);
	}
	status() {
		return { ...this.#hub.status(), transport: "homes" as const, devices: this.#hub.devices() };
	}
	/** 数据无效时抛出错误。Hub 跳过这一条并计入同步问题，不影响其他任务。 */
	#consume({ id, device, seq, data }: StoredUpdate<"courier">) {
		ensure(checkValue(data.kind === "step" ? Progress : Message, data) === undefined, "信件格式错误");
		ensure(data.to !== device && (device === this.device || data.to === this.device), "信件地址错误");
		const { at, to, text, checklist } = data;
		const body = { at, text, ...(checklist ? { checklist } : {}) };
		if (data.kind === "step") {
			const step: Step = { ...body, from: device, action: data.action };
			validate(step);
			const thread = this.#thread(data.letter);
			const known = thread.entries.find((entry) => entry.id === id);
			// 本机先以 seq 0 入队，服务端确认后再次收到同一条记录。
			if (known) known.seq = Math.max(known.seq, seq);
			else thread.entries.push({ id, seq, parent: data.parent, to, step });
			return;
		}
		ensure((data.topic === undefined) === (data.title === undefined), "信件主题不完整");
		validate({ kind: data.kind, ...body });
		if (data.topic) originOf(data.topic);
		const topical = data.topic && data.title ? { topic: data.topic, title: titleOf(data.title) } : {};
		const thread = this.#thread(id);
		thread.seq = Math.max(thread.seq, seq);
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
	#project({ original, entries }: Thread, includePending: boolean): Projection | undefined {
		if (!original) return;
		const letter: Letter = { ...original, steps: [] };
		const passed: Projection["passed"] = new Map();
		const order = ({ seq }: Entry) => seq || Number.MAX_SAFE_INTEGER;
		for (const { id, seq, parent, to, step } of entries.toSorted((a, b) => order(a) - order(b))) {
			// 离线提交的交接步骤可能被服务端拒绝。确认前不显示为已生效，避免两台设备同时执行任务。
			if (!seq && !includePending && letter.kind === "handoff" && step.action !== "received") continue;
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
		const letter = this.#project(thread, false)?.letter;
		const latest = this.#project(thread, true)?.letter;
		return letter && latest && { letter, latest, verified: true, via: "" };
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
	send({ key, to, kind, text, checklist }: Omit<Send, "title">, topic?: Row, commit?: () => void) {
		ensure(keyPattern.test(key), "幂等键格式错误");
		const data: MailUpdate = {
			at: Date.now(),
			to,
			kind,
			text,
			...(checklist ? { checklist } : {}),
			...(topic ? { topic: topic.id, title: topic.title } : {}),
		};
		this.#hub.publish({ key: wireKey(key, topic?.id), data }, commit);
	}
	respond(id: string, { from, at, action, text, checklist }: Step) {
		if (action === "received" && this.#hub.db.prepare("SELECT 1 FROM refused_receipts WHERE letter=?").get(id)) return;
		const thread = this.#threads.get(id);
		const current = thread && this.#project(thread, true);
		const parent = current && parentOf(id, current.passed, action);
		ensure(parent, "缺少上一条确认记录");
		const to = current.letter.from === from ? current.letter.to : current.letter.from;
		const data: MailUpdate = { at, to, text, ...(checklist ? { checklist } : {}), kind: "step", letter: id, parent, action };
		// 每台设备对一封信的同一操作只有一个键。重启或重试不会产生第二条步骤。
		this.#hub.publish({ key: hashed("step", id, action), data });
	}
}
