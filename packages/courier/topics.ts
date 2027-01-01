import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { invalid } from "@earendil-works/pi-roam/v1";
import { digest } from "../core/device.ts";
import { sensitive } from "../core/policy.ts";
import type { Topic } from "./contract.ts";

const topicPattern = /^([a-z0-9][a-z0-9_-]{0,39})\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function originOf(topic: string) {
	const origin = topicPattern.exec(topic)?.[1];
	if (!origin) throw invalid("args", "主题格式错误");
	return origin;
}
export function titleOf(value: string) {
	const title = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
	if (!title) throw invalid("args", "主题名不能为空");
	if (sensitive(title)) throw invalid("args", "主题名可能含有凭据，请去除后再发送");
	return title;
}
/** 单一信箱的幂等键不含 ~，两种信件的 ID 不会重复。 */
export const letterId = (device: string, topic: string, key: string) => `${device}/~${digest(JSON.stringify([topic, key]))}`;

type Origin = { topic: string; from: string; to: string; via?: string };
/** 发起设备可以直接使用自己的主题。其他设备必须引用一封此前收到的、同主题的有效来信，不能凭主题 ID 加入。 */
export class Provenance {
	readonly #letters = new Map<string, Origin>();
	readonly #valid = new Set<string>();
	add(hash: string, origin: Origin) {
		this.#letters.set(hash, origin);
	}
	valid(hash: string): boolean {
		// 引用的来信可能稍后才下载，因此只缓存有效的结果。
		const path: string[] = [];
		let next: string | undefined = hash;
		while (next && !this.#valid.has(next)) {
			const letter = this.#letters.get(next);
			if (!letter) return false;
			path.push(next);
			if (letter.from === originOf(letter.topic)) break;
			const parent: Origin | undefined = letter.via ? this.#letters.get(letter.via) : undefined;
			if (!parent || parent.topic !== letter.topic || parent.to !== letter.from) return false;
			next = letter.via;
		}
		for (const id of path) this.#valid.add(id);
		return true;
	}
}

export type Row = Topic & { via: string };
/** 主题与本机会话的对应关系只存本机。独立建表，0.1.1 仍能读写原有的 delivery 表。 */
export class Topics {
	readonly #db: DatabaseSync;
	constructor(db: DatabaseSync) {
		this.#db = db;
		db.exec(`CREATE TABLE IF NOT EXISTS topic_mode (slot INTEGER PRIMARY KEY CHECK(slot=1),enabled INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY,title TEXT NOT NULL,session TEXT NOT NULL,via TEXT NOT NULL) STRICT;
   CREATE UNIQUE INDEX IF NOT EXISTS topic_session ON topics(session) WHERE session<>'';`);
	}
	get enabled() {
		return !!this.#db.prepare("SELECT enabled FROM topic_mode").get()?.enabled;
	}
	set enabled(value: boolean) {
		this.#db.prepare("INSERT OR REPLACE INTO topic_mode VALUES (1,?)").run(Number(value));
	}
	all(): Topic[] {
		const rows = this.#db.prepare("SELECT id,title,session FROM topics ORDER BY rowid").all() as Topic[];
		return rows.map((row) => ({ ...row }));
	}
	get(id: string) {
		return this.#db.prepare("SELECT id,title,session,via FROM topics WHERE id=?").get(id) as Row | undefined;
	}
	of(session: string) {
		return this.#db.prepare("SELECT id,title,session,via FROM topics WHERE session=? AND session<>''").get(session) as
			| Row
			| undefined;
	}
	create(device: string, session: string, title = `${device} 的任务`): Row {
		return { id: `${device}/${randomUUID()}`, title: titleOf(title), session, via: "" };
	}
	add({ id, title, session, via }: Row) {
		this.#db.prepare("INSERT OR IGNORE INTO topics VALUES (?,?,?,?)").run(id, title, session, via);
	}
	bind(id: string, session: string) {
		this.#db.prepare("UPDATE topics SET session=? WHERE id=?").run(session, id);
	}
}
