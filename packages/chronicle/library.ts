import { forbidden, invalid, type Static } from "@earendil-works/pi-roam/v1";
import { type Event, Journal, type Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import type { Around, Defaults, Grant, Overview, Progress, Query } from "./contract.ts";
import type { Batch } from "./feed.ts";
import { type Row, SearchIndex } from "./index.ts";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Page = { kind: "page"; session: string; conversation: string; messages: Omit<Batch["messages"][number], "author">[] };
type Removal = { kind: "forget"; session: string };
function valid(item: unknown): item is Page | Removal {
	if (!item || typeof item !== "object") return false;
	const data = item as Page | Removal;
	if (typeof data.session !== "string" || !uuid.test(data.session)) return false;
	if (data.kind === "forget") return true;
	return (
		data.kind === "page" &&
		typeof data.conversation === "string" &&
		data.conversation.length > 0 &&
		data.conversation.length <= 100 &&
		Array.isArray(data.messages) &&
		data.messages.length <= 64 &&
		data.messages.every(
			(m) =>
				m &&
				Number.isSafeInteger(m.entry) &&
				m.entry > 0 &&
				Number.isSafeInteger(m.at) &&
				m.at >= 0 &&
				["assistant", "user"].includes(m.role) &&
				typeof m.text === "string" &&
				m.text.length <= 131072,
		)
	);
}
export class Library {
	readonly journal: Journal;
	readonly #index = new SearchIndex();
	readonly #removed = new Set<string>();
	/** 全局补录的进度，由 Sweep 更新。 */
	progress: Progress = { total: 0, done: 0, failed: 0, running: false };
	constructor(setup: Setup) {
		this.journal = new Journal(setup, (event) => this.#consume(event));
		this.journal.priority = ({ data }) => valid(data) && data.kind === "forget";
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS grants(session TEXT PRIMARY KEY,archive TEXT NOT NULL,read INTEGER NOT NULL,since INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS filtered (session TEXT,conversation TEXT,entry INTEGER,PRIMARY KEY(session,conversation,entry)) STRICT;
 CREATE TABLE IF NOT EXISTS cursors(session TEXT,conversation TEXT,through INTEGER NOT NULL,PRIMARY KEY(session,conversation)) STRICT;
 CREATE TABLE IF NOT EXISTS defaults(slot INTEGER PRIMARY KEY CHECK(slot=1),archive INTEGER NOT NULL,read INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS scanned(session TEXT PRIMARY KEY) STRICT;`);
	}
	#consume({ device, data }: Event) {
		if (!valid(data)) throw new Error("归档格式错误");
		const session = data.session;
		const id = `${device}/${session}`;
		return () => {
			if (data.kind === "forget") {
				this.#removed.add(id);
				this.#index.remove(device, session);
				return;
			}
			if (!this.#removed.has(id))
				this.#index.add(
					data.messages.map(({ entry, role, at, text }) => ({
						device,
						session,
						conversation: data.conversation,
						entry,
						role,
						at,
						text,
					})),
				);
		};
	}
	#removedHere(session: string) {
		return this.#removed.has(`${this.journal.codec.device}/${session}`);
	}
	status(): Overview {
		const rows = this.journal.db.prepare("SELECT session,archive,read FROM grants ORDER BY session").all() as unknown as Grant[];
		const filtered = Number(this.journal.db.prepare("SELECT count(*) AS total FROM filtered").get()?.total);
		return {
			...this.journal.status(),
			filtered,
			grants: rows.map((row) => ({ ...row, read: !!row.read })),
			defaults: this.defaults,
			progress: { ...this.progress },
		};
	}
	get defaults(): Defaults {
		const row = this.journal.db.prepare("SELECT archive,read FROM defaults").get();
		return { archive: !!row?.archive, read: !!row?.read };
	}
	setDefaults({ archive, read }: Defaults) {
		const db = this.journal.db;
		const opening = archive && !this.defaults.archive;
		this.journal.atomic(() => {
			// 关闭期间的消息要在重新开启后补录，因此重新检查所有会话。游标保留，已收录的部分不会重复上传。
			if (opening) db.prepare("DELETE FROM scanned").run();
			db.prepare("INSERT OR REPLACE INTO defaults VALUES(1,?,?)").run(Number(archive), Number(read));
		});
		return this.status();
	}
	/** 会话没有手动授权，也没有永久禁录时，才适用全局授权。 */
	#inherits(session: string) {
		return (
			uuid.test(session) &&
			!this.#removedHere(session) &&
			!this.journal.db.prepare("SELECT 1 FROM grants WHERE session=?").get(session)
		);
	}
	/** 会话的归档或检索权限是否取决于全局授权。调用方还须确认它是未共享的会话。 */
	covers(session: string, use: keyof Defaults) {
		return this.defaults[use] && this.#inherits(session);
	}
	inherit(session: string) {
		if (!uuid.test(session) || this.#removedHere(session)) throw invalid("args", "会话 ID 无效或已经永久禁录");
		const db = this.journal.db;
		const previous = db.prepare("SELECT archive FROM grants WHERE session=?").get(session);
		if (previous) {
			this.journal.atomic(() => {
				db.prepare("DELETE FROM grants WHERE session=?").run(session);
				db.prepare("DELETE FROM scanned WHERE session=?").run(session);
				// 没有手动授权的会话，其游标必须代表完整历史。仅新消息模式的游标跳过了旧消息，不能沿用。
				if (previous.archive !== "all") db.prepare("DELETE FROM cursors WHERE session=?").run(session);
			});
		}
		return this.status();
	}
	scanned(session: string) {
		return !!this.journal.db.prepare("SELECT 1 FROM scanned WHERE session=?").get(session);
	}
	markScanned(session: string) {
		this.journal.db.prepare("INSERT OR IGNORE INTO scanned VALUES(?)").run(session);
	}
	changesMode({ session, archive }: Grant) {
		return this.journal.db.prepare("SELECT archive FROM grants WHERE session=?").get(session)?.archive !== archive;
	}
	grant({ session, archive, read }: Grant, boundary?: number) {
		if (!uuid.test(session) || this.#removedHere(session)) throw invalid("args", "会话 ID 无效或已经永久禁录");
		const db = this.journal.db;
		const previous = db.prepare("SELECT archive,since FROM grants WHERE session=?").get(session);
		const changed = previous?.archive !== archive;
		const since = archive === "new" ? (changed ? boundary : Number(previous.since)) : 0;
		if (since === undefined) throw invalid("args", "未取得新消息的起始编号");
		this.journal.atomic(() => {
			if (changed && archive === "all") db.prepare("DELETE FROM cursors WHERE session=?").run(session);
			db.prepare("INSERT OR REPLACE INTO grants VALUES(?,?,?,?)").run(session, archive, Number(read), since);
		});
		return this.status();
	}
	forget(session: string) {
		const db = this.journal.db;
		// 按全局授权收录的会话不在授权列表中，因此接受任何会话 ID。
		if (!uuid.test(session)) throw invalid("args", "会话 ID 无效");
		if (this.#removedHere(session)) return this.status();
		this.journal.publish({ kind: "forget", session } satisfies Removal, undefined, () => {
			db.prepare("DELETE FROM grants WHERE session=?").run(session);
			db.prepare("DELETE FROM filtered WHERE session=?").run(session);
			db.prepare("DELETE FROM cursors WHERE session=?").run(session);
			db.prepare("DELETE FROM scanned WHERE session=?").run(session);
			db.prepare("DELETE FROM blocks WHERE tag=? AND pending>0").run(session);
		});
		return this.status();
	}
	/** `personal` 表示调用方刚确认会话未共享；没有手动授权时据此适用全局授权。 */
	cursor(session: string, conversation: string, personal = false) {
		const db = this.journal.db;
		if (this.#removedHere(session)) return null;
		const grant = db.prepare("SELECT archive,since FROM grants WHERE session=?").get(session);
		if (grant ? grant.archive === "off" : !personal || !this.covers(session, "archive")) return null;
		return Math.max(
			Number(grant?.since ?? 0),
			Number(db.prepare("SELECT through FROM cursors WHERE session=? AND conversation=?").get(session, conversation)?.through ?? 0),
		);
	}
	/** `owner` 是实例的唯一成员，仅在调用方刚确认会话未共享时传入。 */
	append(session: string, batch: Batch, owner?: string) {
		const { conversation, through, after } = batch;
		const current = this.cursor(session, conversation, owner !== undefined);
		if (current === null || current !== after || through <= current) return null;
		const db = this.journal.db;
		// 会话可能曾与他人共享。适用全局授权时，不收录其他人的消息；手动授权由所有者自行判断。
		const own = !this.covers(session, "archive");
		const eligible = batch.messages
			.filter((m) => m.entry > after && m.entry <= through && (own || m.role === "assistant" || m.author === owner))
			.map(({ author: _, ...message }) => message);
		const blocked = eligible.filter((m) => sensitive(m.text));
		const messages = eligible.filter((m) => !blocked.includes(m) && !m.text.includes("\0"));
		const save = () => {
			db.prepare("DELETE FROM filtered WHERE session=? AND conversation=? AND entry>? AND entry<=?").run(
				session,
				conversation,
				after,
				through,
			);
			for (const m of blocked) db.prepare("INSERT OR IGNORE INTO filtered VALUES(?,?,?)").run(session, conversation, m.entry);
			db.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?,?)").run(session, conversation, through);
		};
		if (messages.length) this.#enqueue({ kind: "page", session, conversation, messages }, save);
		else this.journal.atomic(save);
		return through;
	}
	// 把同一对话尚未发送的相邻短消息合为一块，避免一轮问答产生多次 Git 提交。
	#enqueue(page: Page, save: () => void) {
		const db = this.journal.db;
		const prior = db.prepare("SELECT id,bytes FROM blocks WHERE tag=? AND pending=1 ORDER BY rowid DESC LIMIT 1").get(page.session);
		if (prior) {
			const { device, data } = this.journal.codec.open(prior.bytes as Uint8Array);
			if (
				device === this.journal.codec.device &&
				valid(data) &&
				data.kind === "page" &&
				data.session === page.session &&
				data.conversation === page.conversation
			) {
				const combined = { ...page, messages: [...data.messages, ...page.messages] };
				if (combined.messages.length <= 64 && Buffer.byteLength(JSON.stringify(combined)) <= 256 * 1024) {
					this.journal.publish(combined, page.session, () => {
						save();
						db.prepare("DELETE FROM blocks WHERE id=?").run(prior.id);
					});
					return;
				}
			}
		}
		this.journal.publish(page, page.session, save);
	}
	#check(agent?: string, personal = false) {
		if (!agent) return;
		const granted =
			!this.#removedHere(agent) && this.journal.db.prepare("SELECT 1 FROM grants WHERE session=? AND read=1").get(agent);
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
	async close() {
		await this.journal.close();
		this.#index.close();
	}
}
