import { DatabaseSync, type StatementSync } from "node:sqlite";

export type Row = {
	device: string;
	session: string;
	conversation: string;
	entry: number;
	at: number;
	role: "user" | "assistant";
	text: string;
};

const defaultLimit = 10;
const maxLimit = 30;
const defaultRadius = 2;
const maxRadius = 6;
/** 片段长度上限，按 UTF-16 码元计，包含两端的省略号。 */
const maxSnippet = 480;
/** trigram 分词器无法匹配少于 3 个码点的词。 */
const trigram = 3;

const columns = "device, session, conversation, entry, at, role, text";
const sameConversation = "device = :device AND session = :session AND conversation = :conversation";

// rows.folded 供短词逐行匹配。grams 只存 trigram 索引，rowid 与 rows.id 对应。
// 大小写由 fold 统一处理，因此分词器区分大小写，两条匹配路径的规则保持一致。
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
	UNIQUE (device, session, conversation, entry)
) STRICT;
CREATE INDEX rows_at ON rows (at DESC);
CREATE VIRTUAL TABLE grams USING fts5(folded, content = '', contentless_delete = 1, tokenize = 'trigram case_sensitive 1');
`;

/** 主对话消息的检索索引。明文只存在于内存数据库，关闭后即丢弃。 */
export class SearchIndex {
	readonly #db: DatabaseSync;
	readonly #upsert: StatementSync;
	readonly #same: StatementSync;
	readonly #addGrams: StatementSync;
	readonly #dropGrams: StatementSync;
	readonly #dropRow: StatementSync;
	readonly #dropSession: StatementSync;

	constructor() {
		this.#db = new DatabaseSync(":memory:");
		this.#db.exec(schema);
		// 内容未变时不返回 id，重复导入可以跳过索引更新。
		this.#upsert = this.#db.prepare(`
			INSERT INTO rows (${columns}, folded)
			VALUES (:device, :session, :conversation, :entry, :at, :role, :text, :folded)
			ON CONFLICT (device, session, conversation, entry) DO UPDATE
			SET at = excluded.at, role = excluded.role, text = excluded.text, folded = excluded.folded
			WHERE at <> excluded.at OR role <> excluded.role OR text <> excluded.text
			RETURNING id`);
		this.#same = this.#db.prepare(
			`SELECT id FROM rows WHERE ${sameConversation} AND entry = :entry AND at = :at AND role = :role AND text = :text`,
		);
		this.#addGrams = this.#db.prepare("INSERT INTO grams (rowid, folded) VALUES (?, ?)");
		this.#dropGrams = this.#db.prepare("DELETE FROM grams WHERE rowid = ?");
		this.#dropRow = this.#db.prepare("DELETE FROM rows WHERE id = ?");
		this.#dropSession = this.#db.prepare("DELETE FROM grams WHERE rowid IN (SELECT id FROM rows WHERE device = ? AND session = ?)");
		// FTS5 写入内部表后，run() 返回的 lastInsertRowid 可能超过 2^53，按 number 读取会抛出错误并回滚删除。
		for (const statement of [this.#addGrams, this.#dropGrams, this.#dropRow, this.#dropSession]) statement.setReadBigInts(true);
	}

	/** 写入一批消息，任一条无效时整批回滚。同一位置的消息以最后写入的为准。 */
	add(rows: readonly Row[]): void {
		this.#transaction(() => {
			for (const { device, session, conversation, entry, at, role, text } of rows) {
				const folded = fold(text);
				const changed = this.#upsert.get({ device, session, conversation, entry, at, role, text, folded });
				if (!changed) continue;
				const id = changed.id as number;
				this.#dropGrams.run(id);
				this.#addGrams.run(id, folded);
			}
		});
	}

	/** 是否已有位置和内容都相同的消息。 */
	has({ device, session, conversation, entry, at, role, text }: Row): boolean {
		return this.#same.get({ device, session, conversation, entry, at, role, text }) !== undefined;
	}

	/** 删除位置和内容都相同的消息。 */
	drop(rows: readonly Row[]): void {
		this.#transaction(() => {
			for (const { device, session, conversation, entry, at, role, text } of rows) {
				const found = this.#same.get({ device, session, conversation, entry, at, role, text });
				if (!found) continue;
				this.#dropGrams.run(found.id);
				this.#dropRow.run(found.id);
			}
		});
	}

	remove(device: string, session: string): void {
		this.#transaction(() => {
			this.#dropSession.run(device, session);
			const dropRows = this.#db.prepare("DELETE FROM rows WHERE device = ? AND session = ?");
			// lastInsertRowid 属于整个连接，此处仍是上一条语句留下的值。
			dropRows.setReadBigInts(true);
			dropRows.run(device, session);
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

	close(): void {
		if (this.#db.isOpen) this.#db.close();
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
