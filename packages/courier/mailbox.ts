import { forbidden, type Static } from "@earendil-works/pi-roam/v1";
import type { Hub, SessionPoint } from "../core/homes.ts";
import type { Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import type { Decision, Handoff, HandoffStatus, Letter, Link, List, Overview, Route, Send, Step, Topic } from "./contract.ts";
import type { HandoffBook } from "./handoff-book.ts";
import { HomesPost } from "./homes-post.ts";
import { ensure, type Item, keyPattern, type Post, permits, validate } from "./post.ts";
import { SignedPost } from "./signed-post.ts";
import type { PeerPolicy, TaskAccess } from "./task-schema.ts";
import { Topics, titleOf } from "./topics.ts";

const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// noticed 表原有的 session 列也存主题 ID。此标记记录启用主题模式前已收到的进展，不为它们自动建会话。
const dormant = "topics";

export class Mailbox {
	readonly #topics: Topics;
	readonly journal: Post;
	readonly #book?: HandoffBook;
	readonly #waiting = new Set<string>();
	/**
	 * peers 只用于旧模式。Homes 模式的设备名单来自服务端。
	 * personal 查询会话是否仅所有者自己使用，抛错表示暂时无法判断。未提供时不核对。
	 */
	constructor(
		source: Setup | Hub<"courier">,
		peers: string[] = [],
		single: () => boolean = () => true,
		personal?: (session: string) => Promise<boolean>,
	) {
		if ("channel" in source) {
			/** 这封自动交接绑定的本机会话，不表示当前有权推进。换绑后的交接不再属于任何会话。 */
			const holder = (item: Item, confirmed: boolean) => {
				const session = item.letter.topic && this.#topics.get(item.letter.topic)?.session;
				return session && this.#assigned(item, session, confirmed) ? session : undefined;
			};
			const journal = new HomesPost(
				source,
				() => single() && !!this.route.topics && this.route.notify,
				(id, confirmed) => {
					const item = this.journal.get(id);
					if (!item) return false;
					if (!item.offer) return this.#current(item);
					if (!holder(item, confirmed)) return false;
					// 查询通过后仍可能有人加入。此时也已失去私人资格，只拦下本次提交会在对方离开后恢复交接。
					if (!single()) {
						journal.stop(id);
						return false;
					}
					return this.fresh() && this.#permitted(item.letter, item.offer) && this.#current(item);
				},
				personal &&
					(async (id, confirmed) => {
						const item = this.journal.get(id);
						const session = item && holder(item, confirmed);
						// 只核对私人资格，授权由随后的同步核对处理。实例有其他成员时授权也会失效，须先查询，否则会漏掉停止。
						// 一封信只绑定一次会话，等待期间换绑会使交接失效，不会由新会话沿用查询结果。
						return !session || (await personal(session));
					}),
			);
			this.journal = journal;
			this.#book = journal.book;
		} else this.journal = new SignedPost(source, peers);
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS delivery (slot INTEGER PRIMARY KEY CHECK(slot=1),session TEXT NOT NULL,notify INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS noticed (session TEXT,change TEXT,PRIMARY KEY(session,change)) STRICT;
   CREATE TABLE IF NOT EXISTS card_baseline (slot INTEGER PRIMARY KEY CHECK(slot=1)) STRICT;`);
		this.#topics = new Topics(this.journal.db);
		this.journal.afterPull = () => this.#receive();
	}
	#receive() {
		let failure: unknown;
		for (const { letter, latest, verified, via, offer } of this.journal.items()) {
			if (!verified) continue;
			// 一封信的回执写入失败时，继续处理其他任务，最后再报告错误。
			try {
				if (letter.topic && letter.title && via !== undefined && !this.#topics.get(letter.topic))
					this.#topics.add({ id: letter.topic, title: letter.title, session: "", via });
				if (offer && letter.topic && letter.to === this.journal.device) {
					const session = this.#topics.get(letter.topic)?.session;
					if (session) this.#book?.bind(letter.id, session);
				}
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
		if (!topics || !notify || !old.topics || !old.notify) this.#book?.suspend();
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
	/** 在本机数据回放完毕后、投递前建立基线。基线标记和投递记录在同一事务中写入。 */
	baseline() {
		this.journal.atomic(() => {
			const { db, device } = this.journal;
			const mark = db.prepare("INSERT OR IGNORE INTO noticed VALUES (?,?)");
			if (!mark.run("baseline", "arrived").changes) return;
			const { session, notify } = this.route;
			// 首次使用卡片时，不补发关闭提醒期间积累的信件。
			if (db.prepare("INSERT OR IGNORE INTO card_baseline VALUES (1)").run().changes && !notify)
				for (const { scope, changes } of this.#targets()) this.#mark(scope, changes);
			// 0.2.2 和 0.3.0 换绑或开启分信时只记录最后一步。已有实质进展的原信不补主卡，也不据此建会话。
			// 仅标记原信，未提醒的放行、取消等步骤仍单独投递。空回执不算进展。
			for (const { latest, verified } of this.journal.items()) {
				if (!verified || latest.to !== device || !latest.steps.some((step) => step.action !== "received")) continue;
				const arrived = `${latest.id}:arrived`;
				const scope = latest.topic ?? session;
				if (scope) mark.run(scope, arrived);
				if (latest.topic) mark.run(dormant, arrived);
			}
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
				for (const { offer, letter } of this.journal.items()) if (offer && letter.topic === topic) this.#book?.block(letter.id);
				this.#topics.bind(topic, session);
				this.#mark(topic, this.#incoming().get(topic) ?? []);
			});
		return this.status();
	}
	/** 自动建会话后首次绑定。主题已绑定其他会话时返回 false，不覆盖原绑定；未提醒的新信仍会提醒。 */
	autoLink(topic: string, session: string): boolean {
		if (!this.#topics.enabled) return false;
		const known = this.#linkable(topic, session);
		if (!known.session)
			this.journal.atomic(() => {
				this.#topics.bind(topic, session);
				for (const { offer, letter } of this.journal.items())
					if (offer && letter.topic === topic && letter.to === this.journal.device) this.#book?.bind(letter.id, session);
			});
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
	handoffAccess(): TaskAccess {
		return this.#book?.access(this.journal.peers) ?? { supported: false, enabled: false, peers: [] };
	}
	handoffPolicy(args: PeerPolicy) {
		ensure(this.#book, "自动交接需要 Homes 服务");
		this.#book.policy(args);
		return this.handoffAccess();
	}
	fresh() {
		return this.#book?.fresh === true;
	}
	/** 普通信同步正常时，自动交接仍可能因服务能力或实例成员变化而暂时无法核实。 */
	canCheckHandoff() {
		return this.fresh() && this.#book?.available === true;
	}
	offered(id: string) {
		return !!this.journal.get(id)?.offer;
	}
	automatic(id: string, session: string) {
		const item = this.journal.get(id);
		return !!item && this.#authorized(item, session, true);
	}
	#authorized(item: Item, session: string, confirmed: boolean) {
		return this.#assigned(item, session, confirmed) && !!item.offer && this.#permitted(item.letter, item.offer);
	}
	/** 交接属于这个会话。双方授权另由 #permitted 核对。 */
	#assigned({ letter, offer, verified }: Item, session: string, confirmed: boolean) {
		return (
			verified &&
			!!offer &&
			(!confirmed || !!offer.seq) &&
			!!letter.topic &&
			letter.kind === "handoff" &&
			!!this.#book?.bound(letter.id, session) &&
			this.#topics.get(letter.topic)?.session === session &&
			(letter.from !== this.journal.device || offer.point.session === session)
		);
	}
	#permitted(letter: Letter, offer: NonNullable<Item["offer"]>) {
		const sending = letter.from === this.journal.device;
		const permit = this.#book?.permit(sending ? letter.to : letter.from, sending, offer.seq);
		return permit?.consent === offer.permit.consent && permit.grant === offer.permit.grant;
	}
	/** 已放行的交接直到退回或接手才结束。其他自动交接只在授权有效时占用主题。 */
	#lock(topic: string, item?: Item) {
		const rows = this.journal.items().filter(({ letter }) => letter.topic === topic && letter.kind === "handoff");
		if (item && !rows.some((row) => row.offer)) return;
		let last: Item | undefined;
		for (const other of rows) {
			const { offer, letter, latest, taken } = other;
			if (taken) {
				if (taken > (last?.taken ?? 0)) last = other;
				continue;
			}
			if (letter.id === item?.letter.id || ["declined", "cancelled", "returned"].includes(letter.state)) continue;
			if (letter.state === "released" || latest.state === "released") return "这个主题已放行，请等待接手或退回";
			if (!offer || !this.#permitted(letter, offer)) continue;
			if (item?.offer?.seq && !item.taken && (!offer.seq || offer.seq > item.offer.seq)) continue;
			return "这个主题已有交接，请先完成或撤销";
		}
		if (!last) return;
		if (item?.taken) return last.taken === item.taken ? undefined : "这个主题已有后续接管记录";
		// A → B → C 的中间一段可能不在本机。对方的发起资格由服务端核对。
		if (!item || item.letter.from === this.journal.device) {
			if (last.letter.to !== this.journal.device) return "这个主题已交接给其他设备";
		} else if (last.letter.to === this.journal.device) return "这个主题已由本机接手";
	}
	#current(item: Item) {
		return !item.letter.topic || !this.#lock(item.letter.topic, item);
	}
	/**
	 * 供代理核对。因连接中断而无法给出本机的下一步时，登记待复核，恢复后提醒一次。
	 * 信箱内部的判断使用 #status，不产生登记。
	 */
	handoffStatus(id: string, session: string): HandoffStatus {
		const status = this.#status(id, session);
		const next = this.#interrupted(id, session);
		if (next) {
			this.#book?.interrupted(id, session, next);
			return { letter: status.letter, automatic: status.automatic, next: "wait" };
		}
		if (this.canCheckHandoff() && status.next !== "manual") this.#book?.answered(id, session, status.next);
		return status;
	}
	/** 仅因暂时无法同步或核权而不能告知的本机下一步。已知授权失效、等待确认和等待对方时均为空。 */
	#interrupted(id: string, session: string) {
		const item = this.journal.get(id);
		if (!item?.offer || this.canCheckHandoff() || !this.route.notify) return;
		if (!this.#assigned(item, session, true) || !this.#current(item)) return;
		if (this.#book?.available && !this.#permitted(item.letter, item.offer)) return;
		const next = this.#turn(item);
		return next === "wait" ? undefined : next;
	}
	#status(id: string, session: string): HandoffStatus {
		const visible = this.#visible(session);
		const item = this.journal.get(id);
		ensure(item && visible(item) && item.letter.kind === "handoff", "找不到交接信");
		const { letter, offer } = item;
		const sending = letter.from === this.journal.device;
		const closed = ["returned", "cancelled", "declined"].includes(letter.state) || (letter.state === "taken" && sending);
		if (!offer) return { letter, automatic: false, next: closed ? "closed" : "manual" };
		const automatic = this.#authorized(item, session, true);
		if (!automatic || closed || !this.#current(item))
			return { letter, automatic, next: closed || letter.state === "taken" ? "closed" : "wait" };
		const source = { device: letter.from, ...offer.point };
		if (!this.fresh()) return { letter, automatic, next: "wait" };
		const next = this.#turn(item);
		// 本机步骤待确认时不给出来源。
		return this.#unconfirmed(item) ? { letter, automatic, next } : { letter, automatic, next, source };
	}
	#unconfirmed({ letter, latest }: Item) {
		return latest.state !== letter.state && latest.state !== "received";
	}
	/** 按已确认的进展判断本机的下一步，不考虑授权和连接。 */
	#turn(item: Item) {
		const { state, from } = item.letter;
		if (this.#unconfirmed(item)) return "wait";
		if (from === this.journal.device) return state === "ready" ? "release" : "wait";
		if (state === "taken") return "continue";
		if (state === "released") return "take";
		return state === "sent" || state === "received" ? "ready" : "wait";
	}
	pendingContinuation(session: string): string[] {
		if (!this.fresh()) return [];
		return (this.#book?.pending(session) ?? []).filter(
			(id) => !this.#waiting.has(id) && this.automatic(id, session) && this.#status(id, session).next === "continue",
		);
	}
	continued(id: string) {
		this.#book?.continued(id);
	}
	superseded(id: string, next: string) {
		return this.#book?.superseded(id, next) === true;
	}
	/** 仍需提醒时返回本机的下一步。false 表示已处理或已失效，undefined 表示尚不能确定。 */
	pendingRecheck(id: string, session: string, round: number): string | false | undefined {
		const known = this.#book?.rechecks(session).find((row) => row.id === id && row.round === round);
		if (!known || !this.card(id, session)) return false;
		if (!this.canCheckHandoff() || this.#waiting.has(id)) return undefined;
		return this.#status(id, session).next === known.next && known.next;
	}
	rechecked(id: string, round: number) {
		this.#book?.rechecked(id, round);
	}
	send(args: Send, session?: string) {
		return this.#send(args, session);
	}
	handoff(args: Handoff, session: string, point: SessionPoint) {
		ensure(point.session === session && this.fresh(), "请在原会话中连接 Homes 后发起交接");
		return this.#send({ ...args, kind: "handoff" }, session, point);
	}
	#send(args: Send, session?: string, point?: SessionPoint) {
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
		const item = this.journal.get(id);
		if (item) {
			const known = item.letter;
			ensure(
				!!point === !!item.offer &&
					known.kind === args.kind &&
					known.text === args.text &&
					known.to === args.to &&
					same(known.checklist, args.checklist),
				"该幂等键已用于另一封信",
			);
			if (point) ensure(this.#authorized(item, point.session, false), "此交接授权已失效");
			return known;
		}
		const permit = point && this.#book?.permit(args.to, true);
		if (point) {
			ensure(permit && topic, "自动交接需要双方预先授权、按任务分信和新来信提醒");
			const lock = this.#lock(topic.id);
			if (lock) ensure(false, lock);
		}
		// 主题绑定与首封信在同一个事务中写入，重试不会另建主题。
		this.journal.send(
			content,
			topic,
			() => {
				if (topic && !bound) this.#topics.add(topic);
				if (point) this.#book?.bind(id, point.session);
			},
			point && permit ? { permit, point } : undefined,
		);
		return this.#written(id);
	}
	#written(id: string) {
		const letter = this.journal.get(id)?.letter;
		ensure(letter, "找不到已写入的信件");
		return letter;
	}
	respond({ id, action, text, checklist }: Decision, session?: string, point?: SessionPoint) {
		const visible = this.#visible(session);
		const item = this.journal.get(id);
		ensure(item && visible(item), "找不到原信");
		ensure(item.verified, "无法核实该信的主题来源，不能处理");
		const { latest } = item;
		const sending = latest.from === this.journal.device;
		ensure(this.journal.peers.includes(sending ? latest.to : latest.from), "对方设备已不受信，不能再处理交接");
		const step: Step = { from: this.journal.device, at: Date.now(), action, text, ...(checklist ? { checklist } : {}) };
		const advance = item.offer && ["ready", "release", "take"].includes(action);
		if (advance) {
			const allowed = session && this.fresh() && this.#authorized(item, session, true) && this.#current(item);
			const blocked = !allowed && session && this.#interrupted(id, session) === action;
			ensure(allowed || blocked, "交接尚未确认或授权已失效，不能推进");
			if (action === "take" || action === "release") ensure(point?.session === session, "请在本机已授权的主会话中操作");
			if (action === "release")
				ensure(
					point && item.offer && point.conversation === item.offer.point.conversation && point.entry >= item.offer.point.entry,
					"请回到发起交接的原对话再放行",
				);
			if (blocked) {
				// 只登记除连接外均符合要求的步骤。步骤未入队，恢复后须由代理重新核对并提交。
				validate(step);
				this.#book?.interrupted(id, session, action);
				ensure(false, "连接暂时中断，此步骤未提交。请结束本轮，不要轮询。恢复后仍需处理时会再次提醒");
			}
		}
		const existing = latest.steps.find((s) => s.from === this.journal.device && s.action === action);
		if (existing) {
			ensure(existing.text === text && same(existing.checklist, checklist), "该步骤已确认，不能改写");
			return item.letter;
		}
		if (!item.offer && this.#book && (action === "release" || action === "take"))
			ensure(this.#current(item), "这个主题的交接进展已变更，不能放行或接手");
		ensure(permits(latest, action, sending), "当前设备或交接状态不允许该操作");
		validate(step);
		if (advance) ensure(session && this.#status(id, session).next === action, "请先等待上一交接步骤确认");
		if (advance && action === "take" && session) this.journal.respond(id, step, point, () => this.#book?.awaiting(id, session));
		else this.journal.respond(id, step);
		return this.#written(id);
	}
	/** 只等本机缓存收到确认，不触发额外网络请求。未确认、断线或权限变动时不能把 taken 交给模型。 */
	async waitForTake(id: string, finish: () => Promise<Letter>, signal?: AbortSignal) {
		ensure(!this.#waiting.has(id), "正在等待接手确认");
		this.#waiting.add(id);
		try {
			for (let i = 0; i < 50; i++) {
				signal?.throwIfAborted();
				const item = this.journal.get(id);
				if (!item || item.letter.state === "taken" || item.latest.state !== "taken" || !this.fresh()) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			signal?.throwIfAborted();
			return await finish();
		} finally {
			this.#waiting.delete(id);
		}
	}
	finishTake(id: string, session: string) {
		const { letter, next } = this.#status(id, session);
		if (letter.state === "taken") {
			ensure(next === "continue", "接手状态或授权已变更，请勿开工");
			this.continued(id);
		}
		return letter;
	}
	/** 回执不算答复。收到原信后即使本机已回应，仍要补写主卡片。 */
	#incoming() {
		const found = new Map<string, string[]>();
		for (const { latest: letter, verified } of this.journal.items()) {
			if (!verified) continue;
			const topic = letter.topic ?? "";
			const changes = found.get(topic) ?? [];
			if (letter.to === this.journal.device) changes.push(`${letter.id}:arrived`);
			const last = letter.steps.findLast((s) => s.action !== "received");
			if (last && last.from !== this.journal.device && last.action !== "take") changes.push(`${letter.id}:${last.action}`);
			if (changes.length) found.set(topic, changes);
		}
		return found;
	}
	#unseen(scope: string, changes: string[] = []) {
		const seen = this.journal.db.prepare("SELECT 1 FROM noticed WHERE session=? AND change=?");
		return changes.filter((change) => !seen.get(scope, change));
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
	/** 原信显示与模型提醒分开确认。进展可能在写入卡片或等待会话空闲时改变。 */
	arrivals(pending?: (session: string) => string[]): Notice[] {
		return this.#targets().flatMap(({ session, scope, changes: all }) => {
			const changes = this.#unseen(scope, all);
			const continuations = pending?.(session) ?? [];
			const rechecks = pending && this.canCheckHandoff() ? (this.#book?.rechecks(session) ?? []) : [];
			if (!changes.length && !continuations.length && !rechecks.length) return [];
			const letters = [...new Set(changes.map((c) => c.slice(0, c.lastIndexOf(":"))))];
			const done = (part = changes) => this.journal.atomic(() => this.#mark(scope, part));
			const received = changes.filter((c) => c.endsWith(":arrived")).map((c) => c.replace(/:arrived$/, ":card"));
			const cards = new Set(this.#unseen(scope, received).map((c) => c.split(":")[0]));
			return [{ session, letters, changes, continuations, rechecks, done, cards }];
		});
	}
	/** 需要提醒模型的进展。关闭提醒时为空。 */
	notices(): Notice[] {
		if (!this.route.notify) return [];
		return this.arrivals().flatMap((notice) => {
			const changes = notice.changes.filter((c) => this.currentChange(c, notice.session));
			const letters = changes.map((c) => c.split(":")[0]);
			return changes.length ? [{ ...notice, changes, letters, done: () => notice.done(changes) }] : [];
		});
	}
	/** 仅按当前会话能看见的已确认状态判断。已在本机提交的下一步先等确认，不重复提醒。 */
	currentChange(change: string, session: string): boolean | undefined {
		const [id, action] = change.split(":");
		const letter = this.card(id, session);
		if (!letter) return false;
		const latest = this.journal.get(id)?.latest;
		if (latest && latest.state !== "received" && latest.state !== letter.state) return undefined;
		if (action === "continue") return letter.to === this.journal.device && letter.state === "taken";
		const last = letter.steps.findLast((s) => s.action !== "received");
		return (last?.from ?? letter.from) !== this.journal.device && (last?.action ?? "arrived") === action && action !== "take";
	}
	/** 单一信箱的提醒。 */
	notice(): Notice | undefined {
		return this.#topics.enabled ? undefined : this.notices()[0];
	}
}
export type Notice = {
	session: string;
	changes: string[];
	letters: string[];
	cards: Set<string>;
	continuations: string[];
	/** 代理核对时因连接中断而未得到下一步的交接。 */
	rechecks: Array<{ id: string; round: number }>;
	done: (part?: string[]) => void;
};
function same(first: Letter["checklist"], second: Letter["checklist"]) {
	if (!first || !second) return first === second;
	return (Object.keys(first) as Array<keyof typeof first>).every((key) => first[key] === second[key]);
}
