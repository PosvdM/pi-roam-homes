import { forbidden, invalid, type Static } from "@earendil-works/pi-roam/v1";
import { type Event, Journal, type Setup } from "../core/journal.ts";
import { sensitive } from "../core/policy.ts";
import type { Around, Grant, Overview, Query } from "./contract.ts";
import type { Batch } from "./feed.ts";
import { type Row, SearchIndex } from "./index.ts";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type Page = { kind: "page"; session: string; conversation: string; messages: Batch["messages"] };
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
	constructor(setup: Setup) {
		this.journal = new Journal(setup, (event) => this.#consume(event));
		this.journal.priority = ({ data }) => valid(data) && data.kind === "forget";
		this.journal.db.exec(`CREATE TABLE IF NOT EXISTS grants(session TEXT PRIMARY KEY,archive TEXT NOT NULL,read INTEGER NOT NULL,since INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS filtered (session TEXT,conversation TEXT,entry INTEGER,PRIMARY KEY(session,conversation,entry)) STRICT;
 CREATE TABLE IF NOT EXISTS cursors(session TEXT,conversation TEXT,through INTEGER NOT NULL,PRIMARY KEY(session,conversation)) STRICT;`);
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
		return { ...this.journal.status(), filtered, grants: rows.map((row) => ({ ...row, read: !!row.read })) };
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
		if (!uuid.test(session) || !db.prepare("SELECT 1 FROM grants WHERE session=?").get(session))
			throw invalid("args", "请从授权列表中选择会话");
		this.journal.publish({ kind: "forget", session } satisfies Removal, undefined, () => {
			db.prepare("DELETE FROM grants WHERE session=?").run(session);
			db.prepare("DELETE FROM filtered WHERE session=?").run(session);
			db.prepare("DELETE FROM cursors WHERE session=?").run(session);
			db.prepare("DELETE FROM blocks WHERE tag=? AND pending>0").run(session);
		});
		return this.status();
	}
	cursor(session: string, conversation: string) {
		const db = this.journal.db;
		const grant = db.prepare("SELECT since FROM grants WHERE session=? AND archive!='off'").get(session);
		if (!grant || this.#removedHere(session)) return null;
		return Math.max(
			Number(grant.since),
			Number(db.prepare("SELECT through FROM cursors WHERE session=? AND conversation=?").get(session, conversation)?.through ?? 0),
		);
	}
	append(session: string, batch: Batch) {
		const { conversation, through, after } = batch;
		const current = this.cursor(session, conversation);
		if (current === null || current !== after || through <= current) return null;
		const db = this.journal.db;
		const eligible = batch.messages.filter((m) => m.entry > after && m.entry <= through);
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
	#check(agent?: string) {
		if (
			agent &&
			(this.#removedHere(agent) || !this.journal.db.prepare("SELECT 1 FROM grants WHERE session=? AND read=1").get(agent))
		)
			throw forbidden("这个会话没有检索档案的权限");
	}
	search(options: Static<typeof Query>, agent?: string) {
		this.#check(agent);
		return { messages: this.#index.search(options) };
	}
	read(options: Static<typeof Around>, agent?: string) {
		this.#check(agent);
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
