import { Buffer } from "node:buffer";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { BranchPoint } from "../core/homes.ts";
import type { PathResults } from "./contract.ts";
import { type Lineage, lineageOf, type Segment } from "./lineage.ts";
import type { MessageCursor, PageMessage, SessionCursor, SessionSummary } from "./page-kind.ts";

export type Row = {
	device: string;
	session: string;
	conversation: string;
	entry: number;
	at: number;
	role: "user" | "assistant";
	text: string;
};

/** 写入索引时的消息，可附带已过滤的会话标题，以及所在对话的分叉点。 */
export type IndexedRow = Row & { title?: string; parent?: BranchPoint };

export type SessionsResult = {
	devices: string[];
	sessions: SessionSummary[];
	more: boolean;
};

export type MessagesResult = {
	title?: string;
	messages: PageMessage[];
	hasBefore: boolean;
	hasAfter: boolean;
};

const defaultLimit = 10;
const maxLimit = 30;
const defaultSessionsLimit = 30;
const defaultMessagesLimit = 50;
const maxBrowseLimit = 50;
const maxMessagesBytes = 320 * 1024;
const defaultPathLimit = 20;
const defaultRadius = 2;
const maxRadius = 6;
/** 片段长度上限，按 UTF-16 码元计，包含两端的省略号。 */
const maxSnippet = 480;
/** trigram 分词器无法匹配少于 3 个码点的词。 */
const trigram = 3;

const columns = "device, session, conversation, entry, at, role, text";
const messageColumns = "conversation, entry, at, role, text";
const sameConversation = "device = :device AND session = :session AND conversation = :conversation";
const sameSession = "device = :device AND session = :session";
/** `:segments` 是 [对话, 起始编号（不含）, 截止编号] 的 JSON 数组。 */
const onPath = `EXISTS (
	SELECT 1 FROM json_each(:segments) AS part
	WHERE part.value ->> 0 = rows.conversation AND rows.entry > part.value ->> 1 AND rows.entry <= part.value ->> 2
)`;

// rows.folded 供短词逐行匹配。grams 只存 trigram 索引，rowid 与 rows.id 对应。
// 大小写由 fold 统一处理，因此分词器区分大小写，两条匹配路径的规则保持一致。
// 分叉点随消息保存，消息撤回或删除后一并失效。
// sessions 维护每个 (device, session) 的增量摘要，避免浏览会话列表时全表扫描。
const schema = `
PRAGMA temp_store = MEMORY;
CREATE TABLE rows (
	id INTEGER PRIMARY KEY,
	device TEXT NOT NULL,
	session TEXT NOT NULL,
	conversation TEXT NOT NULL,
	entry INTEGER NOT NULL,
	at INTEGER NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
	text TEXT NOT NULL,
	folded TEXT NOT NULL,
	title TEXT,
	parent TEXT,
	parent_entry INTEGER,
	UNIQUE (device, session, conversation, entry)
) STRICT;
CREATE INDEX rows_parent ON rows (device, session, conversation, parent, parent_entry) WHERE parent IS NOT NULL;
CREATE INDEX rows_at ON rows (at DESC);
CREATE INDEX rows_session_order ON rows (device, session, entry, conversation);
CREATE INDEX rows_session_at ON rows (device, session, at DESC, entry DESC, conversation DESC);
CREATE TABLE sessions (
	id INTEGER PRIMARY KEY,
	device TEXT NOT NULL,
	session TEXT NOT NULL,
	title TEXT,
	folded_title TEXT NOT NULL,
	preview TEXT NOT NULL,
	at INTEGER NOT NULL,
	count INTEGER NOT NULL,
	revision INTEGER NOT NULL,
	UNIQUE (device, session)
) STRICT;
CREATE INDEX sessions_order ON sessions (at DESC, device ASC, session ASC);
CREATE INDEX sessions_device_order ON sessions (device, at DESC, session ASC);
CREATE VIRTUAL TABLE grams USING fts5(folded, content = '', contentless_delete = 1, tokenize = 'trigram case_sensitive 1');
`;

type SessionRow = {
	device: string;
	session: string;
	title: string | null;
	folded_title: string;
	preview: string;
	at: number;
	count: number;
};

type BodyHitRow = Omit<SessionRow, "folded_title"> & {
	match_conversation: string;
	match_entry: number;
	match_text: string;
};

/** 主对话消息的检索索引。明文只存在于内存数据库，关闭后即丢弃。 */
export class SearchIndex {
	readonly #db: DatabaseSync;
	readonly #upsert: StatementSync;
	readonly #same: StatementSync;
	readonly #addGrams: StatementSync;
	readonly #dropGrams: StatementSync;
	readonly #dropRow: StatementSync;
	readonly #dropSession: StatementSync;
	readonly #dropSessionRows: StatementSync;
	readonly #sessionCount: StatementSync;
	readonly #sessionLatest: StatementSync;
	readonly #sessionTitle: StatementSync;
	readonly #upsertSession: StatementSync;
	readonly #revisionOf: StatementSync;
	#revision = 0;
	readonly #dropSessionSummary: StatementSync;
	readonly #devices: StatementSync;
	readonly #getSessionTitle: StatementSync;
	readonly #parents: StatementSync;

	constructor() {
		this.#db = new DatabaseSync(":memory:");
		this.#db.exec(schema);
		// 内容、标题和分叉点都未变时不返回 id，重复导入可以跳过索引和摘要更新。
		this.#upsert = this.#db.prepare(`
			INSERT INTO rows (${columns}, folded, title, parent, parent_entry)
			VALUES (:device, :session, :conversation, :entry, :at, :role, :text, :folded, :title, :parent, :parent_entry)
			ON CONFLICT (device, session, conversation, entry) DO UPDATE
			SET at = excluded.at,
				role = excluded.role,
				text = excluded.text,
				folded = excluded.folded,
				title = COALESCE(excluded.title, title),
				parent = COALESCE(excluded.parent, parent),
				parent_entry = COALESCE(excluded.parent_entry, parent_entry)
			WHERE at <> excluded.at
				OR role <> excluded.role
				OR text <> excluded.text
				OR (excluded.title IS NOT NULL AND title IS NOT excluded.title)
				OR (excluded.parent IS NOT NULL AND (parent, parent_entry) IS NOT (excluded.parent, excluded.parent_entry))
			RETURNING id`);
		this.#same = this.#db.prepare(
			`SELECT id FROM rows WHERE ${sameConversation} AND entry = :entry AND at = :at AND role = :role AND text = :text`,
		);
		this.#addGrams = this.#db.prepare("INSERT INTO grams (rowid, folded) VALUES (?, ?)");
		this.#dropGrams = this.#db.prepare("DELETE FROM grams WHERE rowid = ?");
		this.#dropRow = this.#db.prepare("DELETE FROM rows WHERE id = ?");
		this.#dropSession = this.#db.prepare("DELETE FROM grams WHERE rowid IN (SELECT id FROM rows WHERE device = ? AND session = ?)");
		this.#dropSessionRows = this.#db.prepare("DELETE FROM rows WHERE device = ? AND session = ?");
		this.#sessionCount = this.#db.prepare("SELECT count(*) AS count FROM rows WHERE device = ? AND session = ?");
		this.#sessionLatest = this.#db.prepare(
			"SELECT at, text FROM rows WHERE device = ? AND session = ? ORDER BY at DESC, entry DESC, conversation DESC LIMIT 1",
		);
		this.#sessionTitle = this.#db.prepare(
			"SELECT title FROM rows WHERE device = ? AND session = ? AND title IS NOT NULL ORDER BY at DESC, entry DESC, conversation DESC LIMIT 1",
		);
		this.#revisionOf = this.#db.prepare("SELECT revision FROM sessions WHERE device = ? AND session = ?");
		this.#upsertSession = this.#db.prepare(`
			INSERT INTO sessions (device, session, title, folded_title, preview, at, count, revision)
			VALUES (:device, :session, :title, :folded_title, :preview, :at, :count, :revision)
			ON CONFLICT (device, session) DO UPDATE
			SET title = excluded.title,
				folded_title = excluded.folded_title,
				preview = excluded.preview,
				at = excluded.at,
				count = excluded.count,
				revision = excluded.revision`);
		this.#dropSessionSummary = this.#db.prepare("DELETE FROM sessions WHERE device = ? AND session = ?");
		this.#devices = this.#db.prepare("SELECT DISTINCT device FROM sessions ORDER BY device ASC");
		this.#getSessionTitle = this.#db.prepare("SELECT title FROM sessions WHERE device = ? AND session = ?");
		this.#parents = this.#db.prepare(
			`SELECT DISTINCT parent AS conversation, parent_entry AS entry FROM rows WHERE ${sameConversation} AND parent IS NOT NULL LIMIT 2`,
		);
		// FTS5 写入内部表后，run() 返回的 lastInsertRowid 可能超过 2^53，按 number 读取会抛出错误并回滚删除。
		for (const statement of [
			this.#addGrams,
			this.#dropGrams,
			this.#dropRow,
			this.#dropSession,
			this.#dropSessionRows,
			this.#upsertSession,
			this.#dropSessionSummary,
		])
			statement.setReadBigInts(true);
	}

	/** 写入一批消息，任一条无效时整批回滚。同一位置的消息以最后写入的为准。 */
	add(rows: readonly IndexedRow[]): void {
		this.#transaction(() => {
			const touched = new Map<string, readonly [string, string]>();
			for (const { device, session, conversation, entry, at, role, text, title, parent } of rows) {
				const folded = fold(text);
				const changed = this.#upsert.get({
					device,
					session,
					conversation,
					entry,
					at,
					role,
					text,
					folded,
					title: normalizeTitle(title),
					parent: parent?.conversation ?? null,
					parent_entry: parent?.entry ?? null,
				});
				if (!changed) continue;
				const id = changed.id as number;
				this.#dropGrams.run(id);
				this.#addGrams.run(id, folded);
				touched.set(`${device}\0${session}`, [device, session]);
			}
			for (const [device, session] of touched.values()) this.#refreshSession(device, session);
		});
	}

	/** 是否已有位置和内容都相同的消息。 */
	has({ device, session, conversation, entry, at, role, text }: Row): boolean {
		return this.#same.get({ device, session, conversation, entry, at, role, text }) !== undefined;
	}

	/** 删除位置和内容都相同的消息。 */
	drop(rows: readonly Row[]): void {
		this.#transaction(() => {
			const touched = new Map<string, readonly [string, string]>();
			for (const { device, session, conversation, entry, at, role, text } of rows) {
				const found = this.#same.get({ device, session, conversation, entry, at, role, text });
				if (!found) continue;
				this.#dropGrams.run(found.id);
				this.#dropRow.run(found.id);
				touched.set(`${device}\0${session}`, [device, session]);
			}
			for (const [device, session] of touched.values()) this.#refreshSession(device, session);
		});
	}

	remove(device: string, session: string): void {
		this.#transaction(() => {
			this.#dropSession.run(device, session);
			this.#dropSessionRows.run(device, session);
			this.#dropSessionSummary.run(device, session);
		});
	}

	/**
	 * 按空白拆分 query，返回包含全部词的消息，时间新的在前。词按字面匹配，不区分大小写。
	 * 时间范围包含 from，不包含 to。text 是片段，取最长的词首次出现的位置；指定时间范围可以省略关键词。
	 */
	search(options: { query: string; device?: string; from?: number; to?: number; limit?: number }): Row[] {
		const terms = [...new Set(fold(options.query).split(/\s+/u).filter(Boolean))];
		if (terms.length === 0 && options.from === undefined && options.to === undefined) return [];
		const long = terms.filter((term) => [...term].length >= trigram);
		const short = terms.filter((term) => !long.includes(term));

		const where = ["(:device IS NULL OR device = :device)", "(:from IS NULL OR at >= :from)", "(:to IS NULL OR at < :to)"];
		const values: Record<string, string | number | null> = {
			device: options.device ?? null,
			from: options.from ?? null,
			to: options.to ?? null,
			limit: clamp(options.limit ?? defaultLimit, maxLimit),
		};
		if (long.length > 0) {
			where.push("id IN (SELECT rowid FROM grams WHERE grams MATCH :match)");
			values.match = long.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
		}
		if (short.length > 0) {
			where.push("NOT EXISTS (SELECT 1 FROM json_each(:short) WHERE instr(folded, value) = 0)");
			values.short = JSON.stringify(short);
		}
		const found = this.#db
			.prepare(`
				SELECT ${columns} FROM rows WHERE ${where.join(" AND ")}
				ORDER BY at DESC, device, session, conversation, entry DESC
				LIMIT :limit`)
			.all(values) as Row[];

		const anchor = terms.reduce((longest, term) => (term.length > longest.length ? term : longest), "");
		return found.map((row) => ({ ...row, text: snippet(row.text, anchor) }));
	}

	/** 返回指定消息及其前后各 radius 条的原文，按 entry 升序。相邻关系按已有消息计算，entry 可以不连续。 */
	read(options: { device: string; session: string; conversation: string; entry: number; radius?: number }): Row[] {
		const { device, session, conversation, entry } = options;
		const radius = clamp(options.radius ?? defaultRadius, maxRadius);
		const rows = this.#db
			.prepare(`
				SELECT * FROM (
					SELECT ${columns} FROM rows WHERE ${sameConversation} AND entry <= :entry ORDER BY entry DESC LIMIT :radius + 1
				)
				UNION ALL
				SELECT * FROM (
					SELECT ${columns} FROM rows WHERE ${sameConversation} AND entry > :entry ORDER BY entry LIMIT :radius
				)
				ORDER BY entry`)
			.all({ device, session, conversation, entry, radius }) as Row[];
		return rows.some((row) => row.entry === entry) ? rows.map((row) => ({ ...row })) : [];
	}

	/** 按 (device, session) 分页浏览会话摘要，按最近消息时间倒序，并按设备和会话 ID 稳定打破平手。 */
	sessions(options: { device?: string; query?: string; before?: SessionCursor; limit?: number } = {}): SessionsResult {
		const devices = (this.#devices.all() as { device: string }[]).map(({ device }) => device);
		const limit = clamp(options.limit ?? defaultSessionsLimit, maxBrowseLimit);
		if (limit === 0) return { devices, sessions: [], more: false };

		const terms = splitTerms(options.query ?? "");
		const before = options.before;
		const baseValues: Record<string, string | number | null> = {
			device: options.device ?? null,
			before_at: before?.at ?? null,
			before_device: before?.device ?? null,
			before_session: before?.session ?? null,
			fetch: limit + 1,
		};
		const cursorClause =
			"(:before_at IS NULL OR (s.at <= :before_at AND (s.at < :before_at OR (s.device, s.session) > (:before_device, :before_session))))";

		if (terms.length === 0) {
			const rows = this.#db
				.prepare(`
					SELECT s.device, s.session, s.title, s.preview, s.at, s.count
					FROM sessions s
					WHERE (:device IS NULL OR s.device = :device) AND ${cursorClause}
					ORDER BY s.at DESC, s.device ASC, s.session ASC
					LIMIT :fetch`)
				.all(baseValues) as Omit<SessionRow, "folded_title">[];
			const more = rows.length > limit;
			return {
				devices,
				sessions: rows.slice(0, limit).map((row) => toSummary(row)),
				more,
			};
		}

		// 正文命中：按最终会话排序取前 limit + 1 个，并记录每个会话最新的命中消息。
		const bodyWhere = ["(:device IS NULL OR r.device = :device)", cursorClause];
		const bodyValues: Record<string, string | number | null> = { ...baseValues };
		applyTermFilters(terms, bodyWhere, bodyValues, "r");
		const bodyHits = this.#db
			.prepare(`
				WITH body_hits AS (
					SELECT r.device, r.session, r.conversation, r.entry, r.text,
						ROW_NUMBER() OVER (PARTITION BY r.device, r.session ORDER BY r.at DESC, r.entry DESC, r.conversation DESC) AS rn
					FROM rows r
					JOIN sessions s ON s.device = r.device AND s.session = r.session
					WHERE ${bodyWhere.join(" AND ")}
				)
				SELECT s.device, s.session, s.title, s.preview, s.at, s.count,
					h.conversation AS match_conversation, h.entry AS match_entry, h.text AS match_text
				FROM sessions s
				JOIN body_hits h ON h.device = s.device AND h.session = s.session AND h.rn = 1
				ORDER BY s.at DESC, s.device ASC, s.session ASC
				LIMIT :fetch`)
			.all(bodyValues) as BodyHitRow[];

		const anchor = longestTerm(terms);
		const byKey = new Map<string, SessionSummary>();
		for (const row of bodyHits) {
			byKey.set(
				`${row.device}\0${row.session}`,
				toSummary(row, snippet(row.match_text, anchor), { entry: row.match_entry, conversation: row.match_conversation }),
			);
		}
		// 若正文已收集到 limit + 1 个会话，则排在最后一条之后的标题候选不会进入当前页或影响 more。
		const cutoff = bodyHits.length > limit ? bodyHits[limit] : undefined;

		const titleCandidates = this.#db
			.prepare(`
				SELECT s.device, s.session, s.title, s.folded_title, s.preview, s.at, s.count
				FROM sessions s
				WHERE s.folded_title <> ''
					AND (:device IS NULL OR s.device = :device)
					AND ${cursorClause}
					AND EXISTS (SELECT 1 FROM json_each(:terms) WHERE instr(s.folded_title, value) > 0)
				ORDER BY s.at DESC, s.device ASC, s.session ASC`)
			.all({
				device: baseValues.device,
				before_at: baseValues.before_at,
				before_device: baseValues.before_device,
				before_session: baseValues.before_session,
				terms: JSON.stringify(terms),
			}) as SessionRow[];

		let extraCount = 0;
		for (const row of titleCandidates) {
			if (cutoff !== undefined && compareSessionOrder(row, cutoff) >= 0) break;
			const key = `${row.device}\0${row.session}`;
			if (byKey.has(key)) continue;
			const remaining = terms.filter((term) => !row.folded_title.includes(term));
			if (remaining.length === 0) {
				byKey.set(key, toSummary(row));
				extraCount++;
			} else {
				// 标题命中部分关键词、正文补足其余关键词时，也定位到最新的匹配消息。
				const matched = this.#latestMatchingMessage(row.device, row.session, remaining);
				if (matched !== undefined) {
					byKey.set(
						key,
						toSummary(row, snippet(matched.text, longestTerm(remaining)), {
							entry: matched.entry,
							conversation: matched.conversation,
						}),
					);
					extraCount++;
				}
			}
			// 额外标题命中已足够填满 limit + 1 且候选按序遍历，可提前结束。
			if (extraCount > limit) break;
		}

		const merged = [...byKey.values()].sort(compareSessionOrder);
		return {
			devices,
			sessions: merged.slice(0, limit),
			more: merged.length > limit,
		};
	}

	/** 对话的分叉点。同一对话的各条消息给出不同来源时无法判断，视为没有。 */
	#parentOf(device: string, session: string, conversation: string): BranchPoint | undefined {
		const found = this.#parents.all({ device, session, conversation }) as BranchPoint[];
		return found.length === 1 ? { ...found[0] } : undefined;
	}

	/** 从指定位置追溯分支路径，只依据已收录消息附带的分叉点。 */
	lineage(device: string, session: string, start: BranchPoint): Lineage {
		return lineageOf((conversation) => this.#parentOf(device, session, conversation), start);
	}

	/** 指定位置所在的对话已收录，且分支路径上在该位置及之前有消息。 */
	reaches({ device, session, conversation, entry }: { device: string; session: string } & BranchPoint): boolean {
		const own = this.#db.prepare(`SELECT 1 FROM rows WHERE ${sameConversation} LIMIT 1`).get({ device, session, conversation });
		if (own === undefined) return false;
		const { segments } = this.lineage(device, session, { conversation, entry });
		return this.messages({ device, session, direction: "older", limit: 1, segments }).messages.length > 0;
	}

	/** 分支上截止编号及之前的原文，新的优先，按编号升序返回。条目数和字节预算与 `messages` 相同。 */
	path(options: { device: string; session: string; conversation: string; entry: number; limit?: number }): PathResults {
		const { device, session, conversation, entry } = options;
		const { segments, complete } = this.lineage(device, session, { conversation, entry });
		const limit = clamp(options.limit ?? defaultPathLimit, maxLimit);
		const { messages, hasBefore } = this.messages({ device, session, direction: "older", limit, segments });
		const first = messages[0]?.entry ?? 0;
		return {
			messages: messages.map((message) => ({ device, session, ...message })),
			...(hasBefore && first > 1 ? { earlier: { conversation, entry: first - 1 } } : {}),
			complete: complete && messages.length > 0,
		};
	}

	/**
	 * 按 (entry, conversation) 升序分页读取单个会话的原文，受条目数和约 320 KB 字节预算限制。
	 * 传入 `segments` 时只读取其中的范围。
	 */
	messages(options: {
		device: string;
		session: string;
		direction: "older" | "newer" | "around";
		cursor?: MessageCursor;
		limit?: number;
		segments?: readonly Segment[];
	}): MessagesResult {
		const { device, session, direction, cursor, segments } = options;
		const scope = segments === undefined ? sameSession : `${sameSession} AND ${onPath}`;
		const where = {
			device,
			session,
			...(segments === undefined
				? {}
				: { segments: JSON.stringify(segments.map(({ conversation, after, through }) => [conversation, after, through])) }),
		};
		const titleRow = this.#getSessionTitle.get(device, session) as { title: string | null } | undefined;
		const title = titleRow?.title ?? undefined;
		const limit = clamp(options.limit ?? defaultMessagesLimit, maxBrowseLimit);
		if (limit === 0) return { ...(title !== undefined ? { title } : {}), messages: [], hasBefore: false, hasAfter: false };

		const baseBytes = Buffer.byteLength(
			JSON.stringify({ ready: true, ...(title !== undefined ? { title } : {}), messages: [], hasBefore: false, hasAfter: false }),
		);
		let selected: PageMessage[];

		if (direction === "older") {
			const rows = (
				cursor === undefined
					? this.#db
							.prepare(`SELECT ${messageColumns} FROM rows WHERE ${scope} ORDER BY entry DESC, conversation DESC LIMIT :limit`)
							.all({ ...where, limit })
					: this.#db
							.prepare(`
								SELECT ${messageColumns} FROM rows
								WHERE ${scope} AND (entry, conversation) < (:entry, :conversation)
								ORDER BY entry DESC, conversation DESC
								LIMIT :limit`)
							.all({ ...where, entry: cursor.entry, conversation: cursor.conversation, limit })
			) as PageMessage[];
			selected = takeWithinBudget(rows, baseBytes).reverse();
		} else if (direction === "newer") {
			const rows = (
				cursor === undefined
					? this.#db
							.prepare(`SELECT ${messageColumns} FROM rows WHERE ${scope} ORDER BY entry ASC, conversation ASC LIMIT :limit`)
							.all({ ...where, limit })
					: this.#db
							.prepare(`
								SELECT ${messageColumns} FROM rows
								WHERE ${scope} AND (entry, conversation) > (:entry, :conversation)
								ORDER BY entry ASC, conversation ASC
								LIMIT :limit`)
							.all({ ...where, entry: cursor.entry, conversation: cursor.conversation, limit })
			) as PageMessage[];
			selected = takeWithinBudget(rows, baseBytes);
		} else {
			if (cursor === undefined) throw new Error("around 查询必须提供消息游标");
			const anchor = this.#db
				.prepare(`SELECT ${messageColumns} FROM rows WHERE ${scope} AND entry = :entry AND conversation = :conversation`)
				.get({ ...where, entry: cursor.entry, conversation: cursor.conversation }) as PageMessage | undefined;
			const span = Math.max(0, limit - (anchor ? 1 : 0));
			const before = (
				span > 0
					? this.#db
							.prepare(`
								SELECT ${messageColumns} FROM rows
								WHERE ${scope} AND (entry, conversation) < (:entry, :conversation)
								ORDER BY entry DESC, conversation DESC
								LIMIT :span`)
							.all({ ...where, entry: cursor.entry, conversation: cursor.conversation, span })
					: []
			) as PageMessage[];
			const after = (
				span > 0
					? this.#db
							.prepare(`
								SELECT ${messageColumns} FROM rows
								WHERE ${scope} AND (entry, conversation) > (:entry, :conversation)
								ORDER BY entry ASC, conversation ASC
								LIMIT :span`)
							.all({ ...where, entry: cursor.entry, conversation: cursor.conversation, span })
					: []
			) as PageMessage[];
			selected = takeAroundWithinBudget(anchor, before, after, limit, baseBytes);
		}

		const messages = selected.map((row) => ({ ...row }));
		const has = (compare: "<" | "<=" | ">" | ">=", { entry, conversation }: MessageCursor) =>
			this.#db
				.prepare(`SELECT 1 FROM rows WHERE ${scope} AND (entry, conversation) ${compare} (:entry, :conversation) LIMIT 1`)
				.get({ ...where, entry, conversation }) !== undefined;
		const first = messages[0] ?? (direction === "newer" ? cursor : undefined);
		const last = messages.at(-1) ?? (direction === "older" ? cursor : undefined);
		// 没有读到消息时，游标处的消息本身也在另一侧。
		const empty = messages.length === 0;

		return {
			...(title !== undefined ? { title } : {}),
			messages,
			hasBefore: first !== undefined && has(empty ? "<=" : "<", first),
			hasAfter: last !== undefined && has(empty ? ">=" : ">", last),
		};
	}

	close(): void {
		if (this.#db.isOpen) this.#db.close();
	}

	/** 在本次打开的索引内，每次消息或标题变化都分配新版本，包括原位更正和删除后重建。 */
	revision(device: string, session: string): number | undefined {
		return this.#revisionOf.get(device, session)?.revision as number | undefined;
	}

	#refreshSession(device: string, session: string): void {
		const count = Number((this.#sessionCount.get(device, session) as { count: number } | undefined)?.count ?? 0);
		if (count === 0) {
			this.#dropSessionSummary.run(device, session);
			return;
		}
		const latest = this.#sessionLatest.get(device, session) as { at: number; text: string };
		const titleRow = this.#sessionTitle.get(device, session) as { title: string } | undefined;
		const title = titleRow?.title ?? null;
		this.#upsertSession.run({
			device,
			session,
			title,
			folded_title: title === null ? "" : fold(title),
			preview: snippet(latest.text, ""),
			at: latest.at,
			revision: ++this.#revision,
			count,
		});
	}

	#latestMatchingMessage(
		device: string,
		session: string,
		terms: readonly string[],
	): { conversation: string; entry: number; text: string } | undefined {
		const where = ["device = :device", "session = :session"];
		const values: Record<string, string | number | null> = { device, session };
		applyTermFilters(terms, where, values);
		return this.#db
			.prepare(`
				SELECT conversation, entry, text FROM rows
				WHERE ${where.join(" AND ")}
				ORDER BY at DESC, entry DESC, conversation DESC
				LIMIT 1`)
			.get(values) as { conversation: string; entry: number; text: string } | undefined;
	}

	#transaction(work: () => void): void {
		this.#db.exec("BEGIN");
		try {
			work();
			this.#db.exec("COMMIT");
		} catch (error) {
			if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
			throw error;
		}
	}
}

/**
 * 统一大小写，长度与原文相同，命中位置可直接用于原文。
 * NUL 会截断 FTS5 的分词和查询，替换为 U+FFFD。
 */
function fold(text: string): string {
	return text
		.toWellFormed()
		.replaceAll("\0", "\ufffd")
		.replace(/[\p{Lu}\p{Lt}]/gu, (char) => {
			const lower = char.toLowerCase();
			return lower.length === char.length ? lower : char;
		});
}

/** 截取以 term 首次出现处为中心的片段，不拆开代理对。term 超过片段长度时只保留其开头。 */
function snippet(text: string, term: string): string {
	if (text.length <= maxSnippet) return text;
	const size = maxSnippet - 2;
	const hit = Math.max(0, fold(text).indexOf(term));
	const before = Math.max(0, Math.floor((size - term.length) / 2));
	let start = Math.min(Math.max(0, hit - before), text.length - size);
	let end = start + size;
	if (splitsPair(text, start)) start += 1;
	if (splitsPair(text, end)) end -= 1;
	return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function splitsPair(text: string, index: number): boolean {
	return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

function clamp(value: number, max: number): number {
	return Math.min(max, Math.max(0, Math.trunc(value) || 0));
}

function normalizeTitle(title?: string): string | null {
	if (typeof title !== "string") return null;
	return title.trim().length > 0 ? title : null;
}

function splitTerms(query: string): string[] {
	return [...new Set(fold(query).split(/\s+/u).filter(Boolean))];
}

function longestTerm(terms: readonly string[]): string {
	return terms.reduce((longest, term) => (term.length > longest.length ? term : longest), "");
}

function applyTermFilters(
	terms: readonly string[],
	where: string[],
	values: Record<string, string | number | null>,
	alias?: string,
): void {
	const prefix = alias ? `${alias}.` : "";
	const long = terms.filter((term) => [...term].length >= trigram);
	const short = terms.filter((term) => !long.includes(term));
	if (long.length > 0) {
		where.push(`${prefix}id IN (SELECT rowid FROM grams WHERE grams MATCH :match)`);
		values.match = long.map((term) => `"${term.replaceAll('"', '""')}"`).join(" ");
	}
	if (short.length > 0) {
		where.push(`NOT EXISTS (SELECT 1 FROM json_each(:short) WHERE instr(${prefix}folded, value) = 0)`);
		values.short = JSON.stringify(short);
	}
}

function toSummary(row: Omit<SessionRow, "folded_title">, preview = row.preview, match?: MessageCursor): SessionSummary {
	return {
		device: row.device,
		session: row.session,
		...(row.title !== null ? { title: row.title } : {}),
		preview,
		at: row.at,
		count: row.count,
		...(match !== undefined ? { match } : {}),
	};
}

/** 与 SQLite BINARY 排序一致：按时间倒序，时间相同时按设备名、会话 ID 的 UTF-8 字节序升序。 */
function compareSessionOrder(
	a: { at: number; device: string; session: string },
	b: { at: number; device: string; session: string },
): number {
	if (a.at !== b.at) return b.at - a.at;
	const byDevice = Buffer.compare(Buffer.from(a.device), Buffer.from(b.device));
	if (byDevice !== 0) return byDevice;
	return Buffer.compare(Buffer.from(a.session), Buffer.from(b.session));
}

function messageBytes(message: PageMessage): number {
	return Buffer.byteLength(JSON.stringify(message));
}

/** 按给定顺序纳入不超过字节预算的消息；首条消息即使超预算也完整保留。 */
function takeWithinBudget(rows: readonly PageMessage[], baseBytes: number): PageMessage[] {
	const kept: PageMessage[] = [];
	let used = baseBytes;
	for (const row of rows) {
		const size = messageBytes(row) + (kept.length > 0 ? 1 : 0);
		if (kept.length > 0 && used + size > maxMessagesBytes) break;
		kept.push(row);
		used += size;
	}
	return kept;
}

/** 以锚点为中心向两侧交替扩展，保持连续区间且遵守条目数和字节预算；首条消息即使超预算也完整保留。 */
function takeAroundWithinBudget(
	anchor: PageMessage | undefined,
	before: readonly PageMessage[],
	after: readonly PageMessage[],
	limit: number,
	baseBytes: number,
): PageMessage[] {
	const older: PageMessage[] = [];
	const newer: PageMessage[] = [];
	let used = baseBytes;
	let count = 0;

	if (anchor !== undefined) {
		used += messageBytes(anchor);
		count = 1;
	}

	let bi = 0;
	let ai = 0;
	let beforeBlocked = bi >= before.length;
	let afterBlocked = ai >= after.length;

	const tryTake = (list: readonly PageMessage[], index: number, target: PageMessage[]): boolean => {
		const row = list[index];
		const size = messageBytes(row) + (count > 0 ? 1 : 0);
		if (count > 0 && used + size > maxMessagesBytes) return false;
		target.push(row);
		used += size;
		count++;
		return true;
	};

	while (count < limit && (!beforeBlocked || !afterBlocked)) {
		if (!beforeBlocked && count < limit) {
			if (tryTake(before, bi, older)) {
				bi++;
				if (bi >= before.length) beforeBlocked = true;
			} else {
				beforeBlocked = true;
			}
		}
		if (!afterBlocked && count < limit) {
			if (tryTake(after, ai, newer)) {
				ai++;
				if (ai >= after.length) afterBlocked = true;
			} else {
				afterBlocked = true;
			}
		}
	}

	return [...older.reverse(), ...(anchor !== undefined ? [anchor] : []), ...newer];
}
