import { forbidden, invalid, type Static } from "@earendil-works/pi-roam/v1";
import type { Hub } from "../core/homes.ts";
import { Journal, type Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import { visibleLinks } from "./connections.ts";
import type { Around, Defaults, Grant, Overview, Path, PathResults, Progress, Query } from "./contract.ts";
import { type Batch, oneLine } from "./feed.ts";
import { type IndexedRow, type Row, SearchIndex } from "./index.ts";
import { parentOf } from "./lineage.ts";
import type {
	BranchPage,
	BranchQuery,
	ConnectionsQuery,
	MessagesPage,
	MessagesQuery,
	SessionsPage,
	SessionsQuery,
} from "./page-kind.ts";
import { Retention, type Survey } from "./retention-store.ts";
import { hubStore, isSession, journalStore, type Page, type Store, valid } from "./store.ts";

const maxTitle = 200;

const rowsOf = (device: string, page: Page): IndexedRow[] => {
	const { session, conversation, title, messages } = page;
	const parent = parentOf(page);
	return messages.map(({ entry, role, at, text }) => ({
		device,
		session,
		conversation,
		entry,
		role,
		at,
		text,
		...(title ? { title } : {}),
		...(parent ? { parent } : {}),
	}));
};

export class Library {
	/** 仅 GitHub 私库和本地文件夹模式使用。 */
	readonly journal?: Journal;
	readonly #store: Store;
	readonly #index = new SearchIndex();
	readonly #removed = new Set<string>();
	#policyVersion = 0;
	/** 本设备收录过的会话。页面被服务端拒绝后仍保留，因此不能据此认为有档案。 */
	readonly #own = new Set<string>();
	/** 全局补录的进度，由 Sweep 更新。 */
	progress: Progress = { total: 0, done: 0, failed: 0, running: false };
	/** 永久收录的状态。未启用时不存在，此时不读取活动时间，也不判断是否到期。 */
	readonly retention?: Retention;
	/** 传入 `retention` 时启用永久收录，`now` 返回当前的 Unix 毫秒数。 */
	constructor(source: Setup | Hub<"chronicle">, retention?: { now(): number }) {
		if ("remote" in source) {
			this.journal = new Journal(source, ({ device, data }) => this.#consume(device, data));
			this.journal.priority = ({ data }) => valid(data) && data.kind === "forget";
			this.#store = journalStore(this.journal);
		} else {
			this.#store = hubStore(source, {
				receive: (device, data) => this.#consume(device, data),
				accepted: (id) => this.#store.db.prepare("DELETE FROM submitted WHERE id=?").run(id),
				refused: (id, page) => {
					this.#index.drop(rowsOf(source.device, page));
					this.#store.db.prepare("UPDATE submitted SET state='refused' WHERE id=? AND state='sent'").run(id);
				},
				replayed: (queued) => {
					// 进程可能在页面被拒绝后、更新状态前退出。
					const db = this.#store.db;
					const refuse = db.prepare("UPDATE submitted SET state='refused' WHERE id=?");
					for (const { id } of db.prepare("SELECT id FROM submitted WHERE state='sent'").all())
						if (!queued.has(String(id))) refuse.run(id);
				},
			});
		}
		this.#store.db.exec(`CREATE TABLE IF NOT EXISTS grants(session TEXT PRIMARY KEY,archive TEXT NOT NULL,read INTEGER NOT NULL,since INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS filtered (session TEXT,conversation TEXT,entry INTEGER,PRIMARY KEY(session,conversation,entry)) STRICT;
 CREATE TABLE IF NOT EXISTS cursors(session TEXT,conversation TEXT,through INTEGER NOT NULL,PRIMARY KEY(session,conversation)) STRICT;
 CREATE TABLE IF NOT EXISTS defaults(slot INTEGER PRIMARY KEY CHECK(slot=1),archive INTEGER NOT NULL,read INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS scanned(session TEXT PRIMARY KEY) STRICT;
 CREATE TABLE IF NOT EXISTS submitted(id TEXT PRIMARY KEY,session TEXT NOT NULL,conversation TEXT NOT NULL,after INTEGER NOT NULL,state TEXT NOT NULL CHECK(state IN ('sent','refused','retrying'))) STRICT;`);
		if (retention) {
			const store = this.#store;
			this.retention = new Retention({
				db: store.db,
				atomic: (fn) => store.atomic(fn),
				now: () => retention.now(),
				sessions: () => this.#own,
				recorded: (session) => this.recorded(session),
			});
		}
	}
	get device() {
		return this.#store.device;
	}
	/** 只认本机尚未禁录的档案。 */
	recorded(session: string) {
		return !this.#removedHere(session) && this.#index.revision(this.device, session) !== undefined;
	}
	/** 供所有者操作前复核。消息已被过滤时也要核对采集和活动游标。 */
	archiveVersion(device: string, session: string) {
		const visible = this.#index.revision(device, session);
		if (visible === undefined || this.#removed.has(`${device}/${session}`)) return undefined;
		if (device !== this.device || !this.retention) return { visible };
		const db = this.#store.db;
		return {
			visible,
			policy: this.#policyVersion,
			cursors: db.prepare("SELECT conversation,through FROM cursors WHERE session=? ORDER BY conversation").all(session),
			activity: db.prepare("SELECT known FROM retention WHERE session=?").get(session),
			removal: db.prepare("SELECT at FROM retention_removals WHERE session=?").get(session),
		};
	}
	/** 是否使用 Homes 服务。 */
	get homes() {
		return this.journal === undefined;
	}
	start(signal?: AbortSignal) {
		return this.#store.start(signal);
	}
	sync() {
		return this.#store.sync();
	}
	#consume(device: string, data: unknown) {
		if (!valid(data)) throw new Error("归档格式错误");
		const session = data.session;
		const id = `${device}/${session}`;
		return () => {
			if (data.kind === "forget") {
				this.#removed.add(id);
				if (device === this.device) this.#own.delete(session);
				this.#index.remove(device, session);
				return;
			}
			if (this.#removed.has(id)) return;
			if (device === this.device) this.#own.add(session);
			this.#index.add(rowsOf(device, data));
		};
	}
	#removedHere(session: string) {
		return this.#removed.has(`${this.#store.device}/${session}`);
	}
	status(): Overview {
		const rows = this.#store.db.prepare("SELECT session,archive,read FROM grants ORDER BY session").all() as unknown as Grant[];
		const filtered = Number(this.#store.db.prepare("SELECT count(*) AS total FROM filtered").get()?.total);
		return {
			...this.#store.status(),
			filtered,
			// 用原设备名重新配置后，收到服务端的禁录标记时可能已有新的授权。
			grants: rows.filter((row) => !this.#removedHere(row.session)).map((row) => ({ ...row, read: !!row.read })),
			defaults: this.defaults,
			progress: this.#progress(),
		};
	}
	/** 有页面被服务端拒绝的会话计为失败，可以重试。 */
	#progress(): Progress {
		const progress = { ...this.progress };
		if (progress.running) return progress;
		for (const session of this.#sessions("refused")) {
			const covered = this.covers(session, "archive");
			if (!covered && !this.#granted(session)) continue;
			if (covered && progress.done > 0 && this.scanned(session)) progress.done--;
			else progress.total++;
			progress.failed++;
		}
		return progress;
	}
	#sessions(state: "refused" | "retrying") {
		const rows = this.#store.db.prepare("SELECT DISTINCT session FROM submitted WHERE state=?").all(state);
		return rows.map(({ session }) => String(session));
	}
	/** 会话有手动授权，且正在归档。 */
	#granted(session: string) {
		return (
			!this.#removedHere(session) &&
			!!this.#store.db.prepare("SELECT 1 FROM grants WHERE session=? AND archive<>'off'").get(session)
		);
	}
	/** 等待重新提交被拒内容的手动授权会话。全局授权的会话由补录统一检查。 */
	retrying(): ReadonlySet<string> {
		return new Set(this.#sessions("retrying").filter((session) => this.#granted(session)));
	}
	get defaults(): Defaults {
		const row = this.#store.db.prepare("SELECT archive,read FROM defaults").get();
		return { archive: !!row?.archive, read: !!row?.read };
	}
	setDefaults({ archive, read }: Defaults) {
		const db = this.#store.db;
		const opening = archive && !this.defaults.archive;
		this.#store.atomic(() => {
			// 关闭期间的消息要在重新开启后补录，因此重新检查所有会话。游标保留，已收录的部分不会重复上传。
			if (opening) db.prepare("DELETE FROM scanned").run();
			db.prepare("INSERT OR REPLACE INTO defaults VALUES(1,?,?)").run(Number(archive), Number(read));
		});
		this.#policyVersion++;
		return this.status();
	}
	/** 会话没有手动授权，也没有永久禁录时，才适用全局授权。 */
	#inherits(session: string) {
		return (
			isSession(session) &&
			!this.#removedHere(session) &&
			!this.#store.db.prepare("SELECT 1 FROM grants WHERE session=?").get(session)
		);
	}
	/** 会话的归档或检索权限是否取决于全局授权。调用方还须确认它是未共享的会话。 */
	covers(session: string, use: keyof Defaults) {
		return this.defaults[use] && this.#inherits(session);
	}
	inherit(session: string) {
		if (!isSession(session) || this.#removedHere(session)) throw invalid("args", "会话 ID 无效或已经永久禁录");
		const db = this.#store.db;
		const previous = db.prepare("SELECT archive FROM grants WHERE session=?").get(session);
		if (previous) {
			this.#store.atomic(() => {
				db.prepare("DELETE FROM grants WHERE session=?").run(session);
				db.prepare("DELETE FROM scanned WHERE session=?").run(session);
				// 没有手动授权的会话，其游标必须代表完整历史。仅新消息模式的游标跳过了旧消息，不能沿用。
				if (previous.archive !== "all") this.#restart(session);
			});
			this.#policyVersion++;
		}
		return this.status();
	}
	/** 从头扫描会话，因此也不必再单独重试被拒的页面。须在事务中调用。 */
	#restart(session: string) {
		const db = this.#store.db;
		db.prepare("DELETE FROM cursors WHERE session=?").run(session);
		db.prepare("DELETE FROM submitted WHERE session=? AND state<>'sent'").run(session);
	}
	scanned(session: string) {
		return !!this.#store.db.prepare("SELECT 1 FROM scanned WHERE session=?").get(session);
	}
	markScanned(session: string) {
		const db = this.#store.db;
		this.#store.atomic(() => {
			db.prepare("INSERT OR IGNORE INTO scanned VALUES(?)").run(session);
			db.prepare("DELETE FROM submitted WHERE session=? AND state='retrying'").run(session);
		});
	}
	/**
	 * 上次补录全部完成后再次扫描时，重新检查所有会话，找回编年史停用期间的消息。否则只重试未完成的会话。
	 * 被服务端拒绝的页面从该页之前重新扫描，已收录的消息不会重复提交。仅新消息模式的起点另存在授权中，不受游标回退影响。
	 */
	rescan() {
		const { running, failed, done, total } = this.#progress();
		const db = this.#store.db;
		this.#store.atomic(() => {
			if (!running && failed === 0 && done === total) db.prepare("DELETE FROM scanned").run();
			db.prepare("DELETE FROM scanned WHERE session IN (SELECT session FROM submitted WHERE state='refused')").run();
			db.prepare(`UPDATE cursors SET through=min(through,refused.after) FROM
 (SELECT session,conversation,min(after) AS after FROM submitted WHERE state='refused' GROUP BY session,conversation) AS refused
 WHERE cursors.session=refused.session AND cursors.conversation=refused.conversation`).run();
			db.prepare("UPDATE submitted SET state='retrying' WHERE state='refused'").run();
		});
	}
	changesMode({ session, archive }: Grant) {
		return this.#store.db.prepare("SELECT archive FROM grants WHERE session=?").get(session)?.archive !== archive;
	}
	grant({ session, archive, read }: Grant, boundary?: number) {
		if (!isSession(session) || this.#removedHere(session)) throw invalid("args", "会话 ID 无效或已经永久禁录");
		const db = this.#store.db;
		const previous = db.prepare("SELECT archive,since FROM grants WHERE session=?").get(session);
		const changed = previous?.archive !== archive;
		const since = archive === "new" ? (changed ? boundary : Number(previous.since)) : 0;
		if (since === undefined) throw invalid("args", "未取得新消息的起始编号");
		this.#store.atomic(() => {
			if (changed && archive === "all") this.#restart(session);
			db.prepare("INSERT OR REPLACE INTO grants VALUES(?,?,?,?)").run(session, archive, Number(read), since);
		});
		this.#policyVersion++;
		return this.status();
	}
	forget(session: string) {
		const db = this.#store.db;
		// 按全局授权收录的会话不在授权列表中，因此接受任何会话 ID。
		if (!isSession(session)) throw invalid("args", "会话 ID 无效");
		if (this.#removedHere(session)) return this.status();
		const clear = () => {
			db.prepare("DELETE FROM grants WHERE session=?").run(session);
			db.prepare("DELETE FROM filtered WHERE session=?").run(session);
			db.prepare("DELETE FROM cursors WHERE session=?").run(session);
			db.prepare("DELETE FROM scanned WHERE session=?").run(session);
			db.prepare("DELETE FROM submitted WHERE session=?").run(session);
			this.retention?.clear(session);
		};
		try {
			this.#store.forget(session, clear);
		} catch (error) {
			// 标记没有写入数据库，不能当作已禁录。
			this.#removed.delete(`${this.#store.device}/${session}`);
			throw error;
		}
		return this.status();
	}
	/** 归档授权的起始编号，此前的条目不能读取。没有归档权限时返回 null。 */
	#since(session: string, personal: boolean) {
		if (this.#removedHere(session)) return null;
		const grant = this.#store.db.prepare("SELECT archive,since FROM grants WHERE session=?").get(session);
		if (grant ? grant.archive === "off" : !personal || !this.covers(session, "archive")) return null;
		return Number(grant?.since ?? 0);
	}
	/** 读取活动时间的起点。`personal` 与 `cursor` 相同。 */
	surveyFrom(session: string, personal = false) {
		const since = this.#since(session, personal);
		return since === null ? null : (this.retention?.surveyFrom(session, since) ?? null);
	}
	surveyed(session: string, survey: Survey, personal = false) {
		const since = this.#since(session, personal);
		return since !== null && (this.retention?.surveyed(session, since, survey) ?? false);
	}
	/** `personal` 表示调用方刚确认会话未共享；没有手动授权时据此适用全局授权。 */
	cursor(session: string, conversation: string, personal = false) {
		const db = this.#store.db;
		const since = this.#since(session, personal);
		if (since === null) return null;
		return Math.max(
			since,
			Number(db.prepare("SELECT through FROM cursors WHERE session=? AND conversation=?").get(session, conversation)?.through ?? 0),
		);
	}
	/**
	 * 会话名称可用作标题时返回标题。Roam 默认用第一条输入的开头命名，输入可能来自插件、其他代理或其他人，也可能含有凭据。
	 * 名称取自这类输入时不提交标题。仅新消息模式不提交标题，因为名称通常来自授权前的消息。
	 */
	#title(session: string, name: string, { openings = [] }: Batch, owner?: string) {
		if (this.#store.db.prepare("SELECT 1 FROM grants WHERE session=? AND archive='new'").get(session)) return undefined;
		const title = oneLine(name).slice(0, maxTitle).toWellFormed();
		if (!title || sensitive(title)) return undefined;
		const withheld = openings.some(
			({ text, author }) =>
				text.startsWith(title) && (author === undefined || (owner !== undefined && author !== owner) || sensitive(text)),
		);
		return withheld ? undefined : title;
	}
	/** `owner` 是实例的唯一成员，仅在调用方刚确认会话未共享时传入。`name` 是会话名称，仅用于 Homes 模式。 */
	append(session: string, batch: Batch, owner?: string, name = "") {
		const { conversation, through, after } = batch;
		const current = this.cursor(session, conversation, owner !== undefined);
		if (current === null || current !== after || through <= current) return null;
		const db = this.#store.db;
		// 会话可能曾与他人共享。适用全局授权时，不收录其他人的消息；手动授权由所有者自行判断。
		const own = !this.covers(session, "archive");
		const eligible = batch.messages
			.filter((m) => m.entry > after && m.entry <= through && (own || m.role === "assistant" || m.author === owner))
			.map(({ author: _, ...message }) => message);
		const blocked = eligible.filter((m) => sensitive(m.text));
		// 改回“全部历史”或恢复继承时会从头扫描。Homes 模式不重复提交本机已收录的消息。
		const messages = eligible.filter(
			(m) =>
				!blocked.includes(m) &&
				!m.text.includes("\0") &&
				!(this.homes && this.#index.has({ device: this.#store.device, session, conversation, ...m })),
		);
		const save = (id?: string) => {
			if (id) db.prepare("INSERT INTO submitted VALUES(?,?,?,?,'sent')").run(id, session, conversation, after);
			db.prepare("DELETE FROM filtered WHERE session=? AND conversation=? AND entry>? AND entry<=?").run(
				session,
				conversation,
				after,
				through,
			);
			for (const m of blocked) db.prepare("INSERT OR IGNORE INTO filtered VALUES(?,?,?)").run(session, conversation, m.entry);
			db.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?,?)").run(session, conversation, through);
		};
		const title = this.homes ? this.#title(session, name, batch, own ? undefined : owner) : undefined;
		// 分支来源只有编号，父对话仍按各自的授权收录。服务端不支持时由 Hub 去掉。
		const parent = batch.parent ? { parent: batch.parent } : {};
		const page = { kind: "page", session, conversation, ...parent, ...(title && { title }), messages } as const;
		if (messages.length) this.#store.page(page, save);
		else this.#store.atomic(() => save());
		return through;
	}
	#check(agent?: string, personal = false) {
		if (!agent) return;
		const granted =
			!this.#removedHere(agent) && this.#store.db.prepare("SELECT 1 FROM grants WHERE session=? AND read=1").get(agent);
		if (!granted && !(personal && this.covers(agent, "read"))) throw forbidden("这个会话没有检索档案的权限");
	}
	search(options: Static<typeof Query>, agent?: string, personal = false) {
		this.#check(agent, personal);
		return { messages: this.#index.search(options) };
	}
	read(options: Static<typeof Around>, agent?: string, personal = false) {
		this.#check(agent, personal);
		const rows: Row[] = this.#index.read(options);
		// 保留命中原文，较大上下文可按单条继续取。
		const messages =
			Buffer.byteLength(JSON.stringify(rows)) > 384 * 1024 ? rows.filter((row) => row.entry === options.entry) : rows;
		return { messages };
	}
	/** 按分支路径读取截止编号及之前的原文，新的优先。授权与检索相同。 */
	path(options: Static<typeof Path>, agent?: string, personal = false): PathResults {
		this.#check(agent, personal);
		return this.#index.path(options);
	}
	/** 仅限实例所有者只读浏览，独立于会话代理的检索授权。 */
	sessions(options: SessionsQuery): SessionsPage {
		return { ready: true, ...this.#index.sessions(options) };
	}
	/** 仅限实例所有者只读浏览，独立于会话代理的检索授权。 */
	messages(options: MessagesQuery): MessagesPage {
		if (options.direction === "around" && options.cursor === undefined) throw invalid("args", "定位消息时必须提供游标");
		return { ready: true, ...this.#index.messages(options) };
	}
	/** 仅限实例所有者只读浏览，独立于会话代理的检索授权。 */
	branch({ conversation, ...options }: BranchQuery): BranchPage {
		if (options.direction === "around" && options.cursor === undefined) throw invalid("args", "定位消息时必须提供游标");
		const { device, session } = options;
		const { segments, complete } = this.#index.lineage(device, session, { conversation, entry: Number.MAX_SAFE_INTEGER });
		const path = segments.map(({ conversation, through }) => ({ conversation, through }));
		return { ready: true, ...this.#index.messages({ ...options, segments }), path, complete };
	}
	/** 仅限实例所有者只读浏览。双方档案都在本机可见的接续关系。 */
	connections(query: ConnectionsQuery) {
		return { links: visibleLinks(this.#store.continuations(), query, (point) => this.#index.reaches(point)) };
	}
	async close() {
		await this.#store.close();
		this.#index.close();
	}
}
