import { checkValue, int, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { type Event, Journal, type Setup } from "../core/journal.ts";
import { Checklist, type Letter, type Send, Step } from "./contract.ts";
import { ensure, type Item, keyPattern, type Post, validate } from "./post.ts";
import { letterId, originOf, Provenance, type Row, titleOf } from "./topics.ts";

// 传输格式独立于 Send。Dispatch 与 0.1.1 相同；0.1.1 会拒收 Topical，不会把主题信放进单一信箱。
const Content = obj({
	key: str({ min: 1, max: 64 }),
	to: str({ min: 1, max: 40 }),
	kind: oneOf("message", "help", "handoff"),
	text: str({ min: 1, max: 6000 }),
	checklist: opt(Checklist),
});
const time = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const hash = str({ min: 64, max: 64 });
const Dispatch = obj({ at: time, content: Content });
const Topical = obj({
	at: time,
	letter: Content,
	topic: str({ min: 1, max: 110 }),
	title: str({ min: 1, max: 80 }),
	via: opt(hash),
});
const Answer = obj({ id: str({ min: 1, max: 110 }), step: Step, parent: hash });
const Packet = union([Dispatch, Topical, Answer]);
type Packet = Static<typeof Packet>;
type Thread = { original?: Letter; hash?: string; via?: string; responses: { step: Step; hash: string; parent: string }[] };
// release 必须引用本次 ready 的密文，take 必须引用本次 release 的密文。
function parentOf(thread: Thread, action: Step["action"]): string | undefined {
	const { original, hash, responses } = thread;
	if (!original) return;
	if (action !== "release" && action !== "take" && action !== "return") return hash;
	const ready = responses.find((r) => r.step.action === "ready" && r.step.from === original.to && r.parent === hash)?.hash;
	if (!ready || action === "release") return ready;
	return responses.find((r) => r.step.action === "release" && r.step.from === original.from && r.parent === ready)?.hash;
}

// 只认原信指明的两个签名者。回执和后续确认可能先于原信到达，不能按下载顺序推进交接。
function project(thread: Thread): Letter | undefined {
	const { original, responses } = thread;
	if (!original) return;
	const letter: Letter = { ...original, steps: [] };
	const apply = (action: Step["action"], state: Letter["state"], sender = original.to) => {
		const parent = parentOf(thread, action);
		const step = responses.find((r) => r.step.action === action && r.step.from === sender && r.parent === parent)?.step;
		if (!step) return false;
		letter.steps.push(step);
		letter.state = state;
		return true;
	};
	apply("received", "received");
	if (letter.kind !== "handoff") {
		if (!apply("decline", "declined")) apply("reply", "replied");
	} else if (!apply("cancel", "cancelled", original.from) && !apply("decline", "declined")) {
		if (apply("ready", "ready") && apply("release", "released", original.from)) {
			if (!apply("take", "taken")) apply("return", "returned");
		}
	}
	return letter;
}

/** 0.1.1 起的 GitHub 与共享文件夹模式：收发签名密文，由客户端核对来源和交接顺序。 */
export class SignedPost implements Post {
	readonly #journal: Journal;
	readonly #threads = new Map<string, Thread>();
	readonly #provenance = new Provenance();
	readonly device: string;
	readonly peers: string[];
	constructor(setup: Setup, peers: string[]) {
		this.device = setup.codec.device;
		this.peers = peers.filter((peer) => peer !== this.device && setup.codec.trusts(peer));
		this.#journal = new Journal(setup, (event) => this.#consume(event));
	}
	get db() {
		return this.#journal.db;
	}
	set afterPull(run: () => void) {
		this.#journal.afterPull = run;
	}
	start(interval: number, signal?: AbortSignal) {
		return this.#journal.start(interval, signal);
	}
	sync() {
		return this.#journal.sync();
	}
	close() {
		return this.#journal.close();
	}
	atomic(fn: () => void) {
		this.#journal.atomic(fn);
	}
	status() {
		return this.#journal.status();
	}
	#consume({ device, data, hash }: Event) {
		ensure(checkValue(Packet, data) === undefined, "信件格式错误");
		const packet = data as Packet;
		if (!("step" in packet)) {
			const topical = "letter" in packet ? { topic: packet.topic, title: titleOf(packet.title) } : undefined;
			const content = "letter" in packet ? packet.letter : packet.content;
			const { key, to, ...rest } = content;
			ensure(keyPattern.test(key) && to !== device, "信件地址错误");
			validate(content);
			if (topical) originOf(topical.topic);
			const via = "letter" in packet ? packet.via : undefined;
			const involved = device === this.device || to === this.device;
			if (!involved && !topical) return () => {};
			const id = topical ? letterId(device, topical.topic, key) : `${device}/${key}`;
			return () => {
				// 其他设备之间的主题信只用来核对来源，不保留正文。
				if (topical) this.#provenance.add(hash, { topic: topical.topic, from: device, to, via });
				if (!involved) return;
				const thread = this.#threads.get(id) ?? { responses: [] };
				if (!thread.original) {
					thread.hash = hash;
					thread.via = via;
					thread.original = { ...rest, ...topical, at: packet.at, from: device, id, to, state: "sent", steps: [] };
				}
				this.#threads.set(id, thread);
			};
		}
		const { id, step, parent } = packet;
		ensure(step.from === device, "签名设备与发件人不符");
		validate(step);
		return () => {
			const thread: Thread = this.#threads.get(id) ?? { responses: [] };
			if (!thread.responses.some((r) => r.step.from === device && r.step.action === step.action && r.parent === parent))
				thread.responses.push({ step, parent, hash });
			this.#threads.set(id, thread);
		};
	}
	#item(thread: Thread): Item | undefined {
		const letter = project(thread);
		if (!letter || !thread.hash) return;
		const proven = !!letter.topic && this.#provenance.valid(thread.hash);
		const verified = !letter.topic || letter.from === this.device || proven;
		if (!letter.topic || !proven) return { letter, latest: letter, verified };
		// 本机继续发信时，用这封来信证明自己已加入主题。
		const via = originOf(letter.topic) === this.device ? "" : letter.to === this.device ? thread.hash : (thread.via ?? "");
		return { letter, latest: letter, verified, via };
	}
	items() {
		return [...this.#threads.values()].map((thread) => this.#item(thread)).filter((item) => item !== undefined);
	}
	get(id: string) {
		const thread = this.#threads.get(id);
		return thread && this.#item(thread);
	}
	idOf(key: string, topic?: string) {
		return topic ? letterId(this.device, topic, key) : `${this.device}/${key}`;
	}
	send(content: Omit<Send, "title">, topic?: Row, commit?: () => void) {
		const at = Date.now();
		const packet: Packet = topic
			? { at, letter: content, topic: topic.id, title: topic.title, ...(topic.via ? { via: topic.via } : {}) }
			: { at, content };
		this.#journal.publish(packet, undefined, commit);
	}
	respond(id: string, step: Step) {
		const thread = this.#threads.get(id);
		const parent = thread && parentOf(thread, step.action);
		ensure(parent, "缺少上一条确认记录");
		this.#journal.publish({ id, step, parent } satisfies Packet);
	}
}
