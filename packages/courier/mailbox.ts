import { forbidden, type Static } from "@earendil-works/pi-roam/v1";
import type { Hub } from "../core/homes.ts";
import type { Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import type { Decision, Letter, Link, List, Overview, Route, Send, Step, Topic } from "./contract.ts";
import { HomesPost } from "./homes-post.ts";
import { ensure, type Item, keyPattern, type Post, permits, validate } from "./post.ts";
import { SignedPost } from "./signed-post.ts";
import { Topics, titleOf } from "./topics.ts";

const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// noticed 表原有的 session 列也存主题 ID。此标记记录启用主题模式前已收到的进展，不为它们自动建会话。
const dormant = "topics";

export class Mailbox {
	readonly #topics: Topics;
	readonly journal: Post;
	/** peers 只用于旧模式。Homes 模式的设备名单来自服务端。 */
	constructor(source: Setup | Hub<"courier">, peers: string[] = []) {
		this.journal = "channel" in source ? new HomesPost(source) : new SignedPost(source, peers);
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS delivery (slot INTEGER PRIMARY KEY CHECK(slot=1),session TEXT NOT NULL,notify INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS noticed (session TEXT,change TEXT,PRIMARY KEY(session,change)) STRICT;
   CREATE TABLE IF NOT EXISTS card_baseline (slot INTEGER PRIMARY KEY CHECK(slot=1)) STRICT;`);
		this.#topics = new Topics(this.journal.db);
		this.journal.afterPull = () => this.#receive();
	}
	#receive() {
		let failure: unknown;
		for (const { letter, latest, verified, via } of this.journal.items()) {
			if (!verified) continue;
			// 一封信的回执写入失败时，继续处理其他任务，最后再报告错误。
			try {
				if (letter.topic && letter.title && via !== undefined && !this.#topics.get(letter.topic))
					this.#topics.add({ id: letter.topic, title: letter.title, session: "", via });
				if (letter.to === this.journal.device && latest.state === "sent")
					this.journal.respond(letter.id, { action: "received", text: "", from: this.journal.device, at: Date.now() });
			} catch (error) {
				failure ??= error;
			}
		}
		if (failure) throw failure;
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
			// 切换模式、开启提醒或更换会话时，把本机已有的进展记为基线，旧信不唤醒模型，也不补发卡片。
			const incoming = this.#incoming();
			if (topics) {
				for (const [topic, changes] of incoming) {
					if (!topic) continue;
					if (!old.topics) this.#mark(dormant, changes);
					if (!old.topics || (notify && !old.notify)) this.#mark(topic, changes);
				}
			} else if (session && ((notify && !old.notify) || old.session !== session)) this.#mark(session, incoming.get("") ?? []);
		});
		return this.status();
	}
	/**
	 * 首次使用会话卡片时，把关闭提醒期间积累的信件记为基线，不补发旧信的卡片。须在回放本地数据后调用一次。
	 * 已开启提醒时不做标记，尚未提醒的信照常提醒。
	 */
	baseline() {
		if (this.journal.db.prepare("SELECT 1 FROM card_baseline").get()) return;
		this.journal.atomic(() => {
			if (!this.route.notify) for (const { scope, changes } of this.#targets()) this.#mark(scope, changes);
			this.journal.db.exec("INSERT INTO card_baseline VALUES (1)");
		});
	}
	status(): Overview {
		return { ...this.journal.status(), peers: this.journal.peers, route: this.route, topics: this.topics() };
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
	#visible(session?: string): (item: Item) => boolean {
		if (session === undefined) return () => true;
		this.authorize(session);
		if (!this.#topics.enabled) return ({ letter }) => !letter.topic;
		const topic = this.#topics.of(session)?.id;
		return ({ letter, verified }) => !!topic && letter.topic === topic && verified;
	}
	list({ id, before, limit = 10 }: Static<typeof List>, session?: string) {
		const visible = this.#visible(session);
		if (id) {
			const item = this.journal.get(id);
			return { letters: item && visible(item) ? [item.letter] : [] };
		}
		const found = this.journal
			.items()
			.filter(visible)
			.map(({ letter }) => letter);
		const time = (m: Letter) => Math.max(m.at, ...m.steps.map((step) => step.at));
		const letters = found
			.filter((m) => before === undefined || time(m) < before)
			.sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id))
			.slice(0, limit);
		// 单封信始终完整。过长的历史分多次查询。
		while (letters.length > 1 && Buffer.byteLength(JSON.stringify(letters)) > 256 * 1024) letters.pop();
		return { letters };
	}
	/** 会话当前可以查看的一封信，供卡片显示。 */
	card(id: string, session: string): Letter | undefined {
		const { topics, session: only } = this.route;
		if (!sessionPattern.test(session) || (!topics && session !== only)) return;
		return this.list({ id }, session).letters[0];
	}
	send(args: Send, session?: string) {
		if (session !== undefined) this.authorize(session);
		ensure(this.journal.peers.includes(args.to), "请指定另一台受信设备");
		ensure(keyPattern.test(args.key), "幂等键只接受英文字母、数字、下划线和短横线");
		ensure(!sensitive(args.key), "幂等键可能含有凭据，请更换后再发送");
		validate(args);
		const { title, ...content } = args;
		const named = title === undefined ? undefined : titleOf(title);
		const enabled = this.#topics.enabled;
		ensure(!enabled || session, "按任务会话通信时，请在任务会话中发信");
		const bound = enabled && session ? this.#topics.of(session) : undefined;
		const topic = enabled && session ? (bound ?? this.#topics.create(this.journal.device, session, named)) : undefined;
		const id = this.journal.idOf(args.key, topic?.id);
		const known = this.journal.get(id)?.letter;
		if (known) {
			ensure(
				known.kind === args.kind && known.text === args.text && known.to === args.to && same(known.checklist, args.checklist),
				"该幂等键已用于另一封信",
			);
			return known;
		}
		// 主题绑定与首封信在同一个事务中写入，重试不会另建主题。
		this.journal.send(content, topic, topic && !bound ? () => this.#topics.add(topic) : undefined);
		return this.#written(id);
	}
	#written(id: string) {
		const letter = this.journal.get(id)?.letter;
		ensure(letter, "找不到已写入的信件");
		return letter;
	}
	respond({ id, action, text, checklist }: Decision, session?: string) {
		const visible = this.#visible(session);
		const item = this.journal.get(id);
		ensure(item && visible(item), "找不到原信");
		ensure(item.verified, "无法核实该信的主题来源，不能处理");
		const { latest } = item;
		const sending = latest.from === this.journal.device;
		ensure(this.journal.peers.includes(sending ? latest.to : latest.from), "对方设备已不受信，不能再处理交接");
		const existing = latest.steps.find((s) => s.from === this.journal.device && s.action === action);
		if (existing) {
			ensure(existing.text === text && same(existing.checklist, checklist), "该步骤已确认，不能改写");
			return item.letter;
		}
		ensure(permits(latest, action, sending), "当前设备或交接状态不允许该操作");
		const step: Step = { from: this.journal.device, at: Date.now(), action, text, ...(checklist ? { checklist } : {}) };
		validate(step);
		this.journal.respond(id, step);
		return this.#written(id);
	}
	/** 按主题汇总对方的进展。单一信箱的信件归入空字符串。 */
	#incoming() {
		const found = new Map<string, string[]>();
		for (const { latest: letter, verified } of this.journal.items()) {
			if (!verified) continue;
			const last = letter.steps.filter((s) => s.action !== "received").at(-1);
			if ((last?.from ?? letter.from) === this.journal.device) continue;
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
	/** 已绑定会话的收信范围，以及各自的全部进展。 */
	#targets() {
		const { session, topics } = this.route;
		const incoming = this.#incoming();
		const bound = topics ? this.topics().map((t) => ({ session: t.session, topic: t.id })) : [{ session, topic: "" }];
		return bound
			.filter(({ session }) => session)
			.map(({ session, topic }) => ({ session, scope: topic || session, changes: incoming.get(topic) ?? [] }));
	}
	/** 各会话尚未显示的进展，不论是否开启提醒。不含正文、设备名或其他不受信数据，调用方不能把它们拼进模型提示。 */
	arrivals(): Notice[] {
		return this.#targets().flatMap(({ session, scope, changes: all }) => {
			const changes = this.#unseen(scope, all);
			if (!changes.length) return [];
			// 信件按收到的顺序排列。幂等键和设备名都不含冒号。
			const letters = [...new Set(all.filter((c) => changes.includes(c)).map((c) => c.slice(0, c.lastIndexOf(":"))))];
			return [{ session, changes, letters, done: () => this.journal.atomic(() => this.#mark(scope, changes)) }];
		});
	}
	/** 需要提醒模型的进展。关闭提醒时为空。 */
	notices(): Notice[] {
		return this.route.notify ? this.arrivals() : [];
	}
	/** 单一信箱的提醒。 */
	notice(): Notice | undefined {
		return this.#topics.enabled ? undefined : this.notices()[0];
	}
}
export type Notice = { session: string; changes: string[]; letters: string[]; done: () => void };
function same(first: Letter["checklist"], second: Letter["checklist"]) {
	if (!first || !second) return first === second;
	return (Object.keys(first) as Array<keyof typeof first>).every((key) => first[key] === second[key]);
}
