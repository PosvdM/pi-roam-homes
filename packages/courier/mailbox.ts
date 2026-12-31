import { checkValue, forbidden, int, invalid, obj, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { type Event, Journal, type Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import { type Decision, type Letter, type List, type Overview, type Route, Send, Step } from "./contract.ts";

const Dispatch = obj({ at: int({ min: 0, max: Number.MAX_SAFE_INTEGER }), content: Send });
const Answer = obj({ id: str({ min: 1, max: 110 }), step: Step, parent: str({ min: 64, max: 64 }) });
const Packet = union([Dispatch, Answer]);
type Packet = Static<typeof Packet>;
type Thread = { original?: Letter; hash?: string; responses: { step: Step; hash: string; parent: string }[] };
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
	readonly journal: Journal;
	constructor(setup: Setup, peers: string[]) {
		this.#self = setup.codec.device;
		this.#peers = peers.filter((peer) => peer !== this.#self && setup.codec.trusts(peer));
		this.journal = new Journal(setup, (event) => this.#consume(event));
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS delivery (slot INTEGER PRIMARY KEY CHECK(slot=1),session TEXT NOT NULL,notify INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS noticed (session TEXT,change TEXT,PRIMARY KEY(session,change)) STRICT;`);
		this.journal.afterPull = () => this.#receive();
	}
	#consume({ device, data, hash }: Event) {
		ensure(checkValue(Packet, data) === undefined, "信件格式错误");
		const packet = data as Packet;
		if ("content" in packet) {
			const { key, to, ...rest } = packet.content;
			ensure(keyPattern.test(key) && to !== device, "信件地址错误");
			validate(packet.content);
			if (device !== this.#self && to !== this.#self) return () => {};
			const id = `${device}/${key}`;
			return () => {
				const thread = this.#threads.get(id) ?? { responses: [] };
				thread.hash ??= hash;
				thread.original ??= { ...rest, at: packet.at, from: device, id, to, state: "sent", steps: [] };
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
	#receive() {
		for (const thread of this.#threads.values()) {
			const letter = project(thread);
			if (letter?.to !== this.#self || letter.state !== "sent" || !thread.hash) continue;
			this.journal.publish({
				id: letter.id,
				parent: thread.hash,
				step: { action: "received", text: "", from: this.#self, at: Date.now() },
			} satisfies Packet);
		}
	}
	get route(): Route {
		const row = this.journal.db.prepare("SELECT session,notify FROM delivery").get();
		return { session: String(row?.session ?? ""), notify: !!row?.notify };
	}
	configure({ session, notify }: Route) {
		ensure(!session || sessionPattern.test(session), "请填写会话 UUID");
		const old = this.route;
		this.journal.db.prepare("INSERT OR REPLACE INTO delivery VALUES (1,?,?)").run(session, Number(!!session && notify));
		// 开启提醒或更换会话时，把本机已有的进展记为基线，避免旧信唤醒模型。
		if (notify && (!old.notify || old.session !== session)) this.notice()?.done();
		return this.status();
	}
	status(): Overview {
		return { ...this.journal.status(), peers: this.#peers, route: this.route };
	}
	authorize(session: string) {
		if (!session || session !== this.route.session) throw forbidden("这个会话无权收发信件");
	}
	#lookup(id: string) {
		const thread = this.#threads.get(id);
		return thread && project(thread);
	}
	list({ id, before, limit = 10 }: Static<typeof List>) {
		if (id) {
			const item = this.#lookup(id);
			return { letters: item ? [item] : [] };
		}
		const found = [...this.#threads.values()].map(project).filter((m): m is Letter => !!m);
		const time = (m: Letter) => Math.max(m.at, ...m.steps.map((step) => step.at));
		const letters = found
			.filter((m) => before === undefined || time(m) < before)
			.sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id))
			.slice(0, limit);
		// 单封信始终完整。过长的历史分多次查询。
		while (letters.length > 1 && Buffer.byteLength(JSON.stringify(letters)) > 256 * 1024) letters.pop();
		return { letters };
	}
	send(args: Send) {
		ensure(this.#peers.includes(args.to), "请指定另一台受信设备");
		ensure(keyPattern.test(args.key), "幂等键只接受英文字母、数字、下划线和短横线");
		validate(args);
		const id = `${this.#self}/${args.key}`;
		const known = this.#lookup(id);
		if (known) {
			ensure(
				known.kind === args.kind && known.text === args.text && known.to === args.to && same(known.checklist, args.checklist),
				"该幂等键已用于另一封信",
			);
			return known;
		}
		this.journal.publish({ at: Date.now(), content: args } satisfies Packet);
		const result = this.#lookup(id);
		ensure(result, "找不到已写入的信件");
		return result;
	}
	respond({ id, action, text, checklist }: Decision) {
		const letter = this.#lookup(id);
		ensure(letter, "找不到原信");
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
		const thread = this.#threads.get(id);
		const parent = thread && parentOf(thread, action);
		ensure(parent, "缺少上一条确认记录");
		this.journal.publish({ id, step, parent } satisfies Packet);
		const result = this.#lookup(id);
		ensure(result, "找不到已写入的信件");
		return result;
	}
	/** 只发送提醒，不把正文、设备名或其他不受信数据拼进模型提示。 */
	notice() {
		const { session, notify } = this.route;
		if (!session || !notify) return;
		const db = this.journal.db;
		const sent = db.prepare("SELECT 1 FROM noticed WHERE session=? AND change=?");
		const changes: string[] = [];
		for (const thread of this.#threads.values()) {
			const letter = project(thread);
			if (!letter) continue;
			const last = letter.steps.filter((s) => s.action !== "received").at(-1);
			if ((last?.from ?? letter.from) === this.#self) continue;
			const change = `${letter.id}:${last?.action ?? "arrived"}`;
			if (!sent.get(session, change)) changes.push(change);
		}
		if (!changes.length) return;
		return {
			session,
			changes: changes.sort(),
			done: () =>
				this.journal.atomic(() => {
					const insert = db.prepare("INSERT OR IGNORE INTO noticed VALUES (?,?)");
					for (const id of changes) insert.run(session, id);
				}),
		};
	}
}
function same(first: Letter["checklist"], second: Letter["checklist"]) {
	if (!first || !second) return first === second;
	return (Object.keys(first) as Array<keyof typeof first>).every((key) => first[key] === second[key]);
}
