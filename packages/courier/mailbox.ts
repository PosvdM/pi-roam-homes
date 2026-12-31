import { checkValue, forbidden, int, invalid, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { type Event, Journal, type Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import {
	Checklist,
	type Decision,
	type Letter,
	type Link,
	type List,
	type Overview,
	type Route,
	type Send,
	Step,
	type Topic,
} from "./contract.ts";
import { letterId, originOf, Provenance, Topics, titleOf } from "./topics.ts";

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
const keyPattern = /^[\w-]{1,64}$/;
const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function ensure(ok: unknown, message: string): asserts ok {
	if (!ok) throw invalid("args", message);
}
// noticed 表原有的 session 列也存主题 ID。此标记记录启用主题模式前已收到的进展，不为它们自动建会话。
const dormant = "topics";
function validate(args: Send | Step) {
	const checklist = "kind" in args ? args.kind === "handoff" : ["ready", "release", "take"].includes(args.action);
	ensure(
		!checklist || (args.checklist && Object.values(args.checklist).every((v) => v.trim())),
		"交接前必须核对授权、进度、版本、未提交修改和所需文件",
	);
	ensure(("action" in args && args.action === "received") || args.text.trim(), "正文不能为空");
	ensure(
		![args.text, ...Object.values(args.checklist ?? {}), ...("key" in args ? [args.key] : [])].some(sensitive),
		"信件可能含有凭据，请去除后再发送",
	);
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

export class Mailbox {
	readonly #threads = new Map<string, Thread>();
	readonly #self: string;
	readonly #peers: string[];
	readonly #topics: Topics;
	readonly #provenance = new Provenance();
	readonly journal: Journal;
	constructor(setup: Setup, peers: string[]) {
		this.#self = setup.codec.device;
		this.#peers = peers.filter((peer) => peer !== this.#self && setup.codec.trusts(peer));
		this.journal = new Journal(setup, (event) => this.#consume(event));
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS delivery (slot INTEGER PRIMARY KEY CHECK(slot=1),session TEXT NOT NULL,notify INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS noticed (session TEXT,change TEXT,PRIMARY KEY(session,change)) STRICT;`);
		this.#topics = new Topics(this.journal.db);
		this.journal.afterPull = () => this.#receive();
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
			const involved = device === this.#self || to === this.#self;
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
	#verified({ original, hash }: Thread) {
		return !original?.topic || original.from === this.#self || (!!hash && this.#provenance.valid(hash));
	}
	#receive() {
		for (const thread of this.#threads.values()) {
			const letter = project(thread);
			if (!letter || !this.#verified(thread)) continue;
			if (letter.topic && letter.title && thread.hash && this.#provenance.valid(thread.hash) && !this.#topics.get(letter.topic)) {
				// 本机继续发信时，用这封来信证明自己已加入主题。
				const via = originOf(letter.topic) === this.#self ? "" : letter.to === this.#self ? thread.hash : (thread.via ?? "");
				this.#topics.add({ id: letter.topic, title: letter.title, session: "", via });
			}
			if (letter.to !== this.#self || letter.state !== "sent" || !thread.hash) continue;
			this.journal.publish({
				id: letter.id,
				parent: thread.hash,
				step: { action: "received", text: "", from: this.#self, at: Date.now() },
			} satisfies Packet);
		}
	}
	get route(): Route {
		const row = this.journal.db.prepare("SELECT session,notify FROM delivery").get();
		return { session: String(row?.session ?? ""), notify: !!row?.notify, topics: this.#topics.enabled };
	}
	configure({ session, notify, topics = false }: Route) {
		ensure(!topics || !session, "按任务会话通信时不能指定单一会话");
		ensure(!session || sessionPattern.test(session), "请填写会话 UUID");
		const old = this.route;
		this.journal.atomic(() => {
			this.journal.db
				.prepare("INSERT OR REPLACE INTO delivery VALUES (1,?,?)")
				.run(session, Number((topics || !!session) && notify));
			this.#topics.enabled = topics;
			// 切换模式、开启提醒或更换会话时，把本机已有的进展记为基线，避免旧信唤醒模型。
			const incoming = this.#incoming();
			if (topics) {
				for (const [topic, changes] of incoming) {
					if (!topic) continue;
					if (!old.topics) this.#mark(dormant, changes);
					if (!old.topics || (notify && !old.notify)) this.#mark(topic, changes);
				}
			} else if (session && notify && (!old.notify || old.session !== session)) this.#mark(session, incoming.get("") ?? []);
		});
		return this.status();
	}
	status(): Overview {
		return { ...this.journal.status(), peers: this.#peers, route: this.route, topics: this.topics() };
	}
	topics(): Topic[] {
		return this.#topics.all();
	}
	/** 需要自动建会话的主题：尚未绑定，且启用主题模式后收到过新进展。 */
	autoTopics(): Topic[] {
		if (!this.#topics.enabled) return [];
		const incoming = this.#incoming();
		return this.topics().filter(({ id, session }) => !session && this.#unseen(dormant, incoming.get(id)).length > 0);
	}
	/** 所有者手动转交主题。已有进展不会唤醒新会话。 */
	link({ topic, session }: Static<typeof Link>) {
		const known = this.#linkable(topic, session);
		if (known.session !== session)
			this.journal.atomic(() => {
				this.#topics.bind(topic, session);
				this.#mark(topic, this.#incoming().get(topic) ?? []);
			});
		return this.status();
	}
	/** 自动建会话后首次绑定。主题已绑定其他会话时返回 false，不覆盖原绑定；未提醒的新信仍会提醒。 */
	autoLink(topic: string, session: string): boolean {
		if (!this.#topics.enabled) return false;
		const known = this.#linkable(topic, session);
		if (!known.session) this.#topics.bind(topic, session);
		return !known.session || known.session === session;
	}
	#linkable(topic: string, session: string) {
		ensure(this.#topics.enabled, "请先启用按任务会话通信");
		ensure(sessionPattern.test(session), "请填写会话 UUID");
		const known = this.#topics.get(topic);
		ensure(known, "找不到该主题");
		const current = this.#topics.of(session);
		ensure(!current || current.id === topic, "该会话已绑定其他主题");
		return known;
	}
	/** 主题模式下未绑定的会话可以首次发信，读取和回应范围由 #visible 限定。 */
	authorize(session: string) {
		const { topics, session: only } = this.route;
		if (topics ? !sessionPattern.test(session) : !session || session !== only) throw forbidden("这个会话无权收发信件");
	}
	/** 不传 session 时供所有者浏览全部信件。会话只能看到自己的主题，单一信箱看不到主题信。 */
	#visible(session?: string): (thread: Thread) => boolean {
		if (session === undefined) return () => true;
		this.authorize(session);
		if (!this.#topics.enabled) return (thread) => !thread.original?.topic;
		const topic = this.#topics.of(session)?.id;
		return (thread) => !!topic && thread.original?.topic === topic && this.#verified(thread);
	}
	#lookup(id: string) {
		const thread = this.#threads.get(id);
		return thread && project(thread);
	}
	list({ id, before, limit = 10 }: Static<typeof List>, session?: string) {
		const visible = this.#visible(session);
		if (id) {
			const thread = this.#threads.get(id);
			const item = thread && visible(thread) && project(thread);
			return { letters: item ? [item] : [] };
		}
		const found = [...this.#threads.values()]
			.filter(visible)
			.map(project)
			.filter((m): m is Letter => !!m);
		const time = (m: Letter) => Math.max(m.at, ...m.steps.map((step) => step.at));
		const letters = found
			.filter((m) => before === undefined || time(m) < before)
			.sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id))
			.slice(0, limit);
		// 单封信始终完整。过长的历史分多次查询。
		while (letters.length > 1 && Buffer.byteLength(JSON.stringify(letters)) > 256 * 1024) letters.pop();
		return { letters };
	}
	send(args: Send, session?: string) {
		if (session !== undefined) this.authorize(session);
		ensure(this.#peers.includes(args.to), "请指定另一台受信设备");
		ensure(keyPattern.test(args.key), "幂等键只接受英文字母、数字、下划线和短横线");
		validate(args);
		const { title, ...content } = args;
		const named = title === undefined ? undefined : titleOf(title);
		const enabled = this.#topics.enabled;
		ensure(!enabled || session, "按任务会话通信时，请在任务会话中发信");
		const bound = enabled && session ? this.#topics.of(session) : undefined;
		const topic = enabled && session ? (bound ?? this.#topics.create(this.#self, session, named)) : undefined;
		const id = topic ? letterId(this.#self, topic.id, args.key) : `${this.#self}/${args.key}`;
		const known = this.#lookup(id);
		if (known) {
			ensure(
				known.kind === args.kind && known.text === args.text && known.to === args.to && same(known.checklist, args.checklist),
				"该幂等键已用于另一封信",
			);
			return known;
		}
		const at = Date.now();
		if (topic) {
			const packet: Packet = { at, letter: content, topic: topic.id, title: topic.title, ...(topic.via ? { via: topic.via } : {}) };
			// 主题绑定与首封信在同一个事务中写入，重试不会另建主题。
			this.journal.publish(packet, undefined, () => {
				if (!bound) this.#topics.add(topic);
			});
		} else this.journal.publish({ at, content } satisfies Packet);
		const result = this.#lookup(id);
		ensure(result, "找不到已写入的信件");
		return result;
	}
	respond({ id, action, text, checklist }: Decision, session?: string) {
		const visible = this.#visible(session);
		const thread = this.#threads.get(id);
		const letter = thread && visible(thread) && project(thread);
		ensure(letter, "找不到原信");
		ensure(this.#verified(thread), "无法核实该信的主题来源，不能处理");
		ensure(this.#peers.includes(letter.from === this.#self ? letter.to : letter.from), "对方设备已不受信，不能再处理交接");
		const existing = letter.steps.find((s) => s.from === this.#self && s.action === action);
		if (existing) {
			ensure(existing.text === text && same(existing.checklist, checklist), "该步骤已确认，不能改写");
			return letter;
		}
		const { state, kind } = letter;
		const sending = letter.from === this.#self;
		const pending = state === "sent" || state === "received";
		const handoff = kind === "handoff";
		const permitted = {
			reply: !sending && pending && !handoff,
			decline: !sending && pending,
			ready: !sending && pending && handoff,
			release: sending && state === "ready",
			take: !sending && state === "released",
			return: !sending && state === "released",
			cancel: sending && handoff && (pending || state === "ready"),
		};
		ensure(permitted[action], "当前设备或交接状态不允许该操作");
		const step: Step = { from: this.#self, at: Date.now(), action, text, ...(checklist ? { checklist } : {}) };
		validate(step);
		const parent = parentOf(thread, action);
		ensure(parent, "缺少上一条确认记录");
		this.journal.publish({ id, step, parent } satisfies Packet);
		const result = this.#lookup(id);
		ensure(result, "找不到已写入的信件");
		return result;
	}
	/** 按主题汇总对方的进展。单一信箱的信件归入空字符串。 */
	#incoming() {
		const found = new Map<string, string[]>();
		for (const thread of this.#threads.values()) {
			const letter = project(thread);
			if (!letter || !this.#verified(thread)) continue;
			const last = letter.steps.filter((s) => s.action !== "received").at(-1);
			if ((last?.from ?? letter.from) === this.#self) continue;
			const topic = letter.topic ?? "";
			const changes = found.get(topic) ?? [];
			changes.push(`${letter.id}:${last?.action ?? "arrived"}`);
			found.set(topic, changes);
		}
		return found;
	}
	#unseen(scope: string, changes: string[] = []) {
		const seen = this.journal.db.prepare("SELECT 1 FROM noticed WHERE session=? AND change=?");
		return changes.filter((change) => !seen.get(scope, change)).sort();
	}
	#mark(scope: string, changes: string[]) {
		const insert = this.journal.db.prepare("INSERT OR IGNORE INTO noticed VALUES (?,?)");
		for (const change of changes) insert.run(scope, change);
	}
	/** 只发送提醒，不把正文、设备名或其他不受信数据拼进模型提示。 */
	notices(): Notice[] {
		const { session, notify, topics } = this.route;
		if (!notify) return [];
		const incoming = this.#incoming();
		const targets = topics ? this.topics().map((t) => ({ session: t.session, topic: t.id })) : [{ session, topic: "" }];
		return targets.flatMap(({ session, topic }) => {
			const scope = topic || session;
			const changes = session ? this.#unseen(scope, incoming.get(topic)) : [];
			if (!changes.length) return [];
			return [{ session, changes, done: () => this.journal.atomic(() => this.#mark(scope, changes)) }];
		});
	}
	/** 单一信箱的提醒。 */
	notice(): Notice | undefined {
		return this.#topics.enabled ? undefined : this.notices()[0];
	}
}
type Notice = { session: string; changes: string[]; done: () => void };
function same(first: Letter["checklist"], second: Letter["checklist"]) {
	if (!first || !second) return first === second;
	return (Object.keys(first) as Array<keyof typeof first>).every((key) => first[key] === second[key]);
}
