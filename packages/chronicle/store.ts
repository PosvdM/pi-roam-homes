import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ArchiveUpdate, Hub, StoredUpdate } from "../core/homes.ts";
import type { Journal } from "../core/journal.ts";
import type { Overview } from "./contract.ts";

export type Page = Extract<ArchiveUpdate, { kind: "page" }>;
type Removal = Extract<ArchiveUpdate, { kind: "forget" }>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isSession = (session: string) => uuid.test(session);

export function valid(item: unknown): item is ArchiveUpdate {
	if (!item || typeof item !== "object") return false;
	const data = item as ArchiveUpdate;
	if (typeof data.session !== "string" || !isSession(data.session)) return false;
	if (data.kind === "forget") return true;
	return (
		data.kind === "page" &&
		typeof data.conversation === "string" &&
		data.conversation.length > 0 &&
		data.conversation.length <= 100 &&
		(data.title === undefined || typeof data.title === "string") &&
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

/** 归档的本机数据库和发送队列。`page` 和 `forget` 的回调与入队在同一事务中执行，不能再开启事务。 */
export interface Store {
	readonly db: DatabaseSync;
	readonly device: string;
	/** 回放本机已有的归档后返回，随后在后台同步。 */
	start(signal?: AbortSignal): Promise<void>;
	status(): Omit<Overview, "filtered" | "grants" | "defaults" | "progress">;
	atomic(fn: () => void): void;
	page(page: Page, save: () => void): void;
	forget(session: string, clear: () => void): void;
	sync(): Promise<void>;
	close(): Promise<void>;
}

/** GitHub 私库或本地文件夹模式，内容加密后保存和传输。 */
export function journalStore(journal: Journal): Store {
	const { db, codec } = journal;
	return {
		db,
		device: codec.device,
		start: (signal) => journal.start(180000, signal),
		status: () => journal.status(),
		atomic: (fn) => journal.atomic(fn),
		sync: () => journal.sync(),
		close: () => journal.close(),
		// 把同一对话尚未发送的相邻短消息合为一块，避免一轮问答产生多次 Git 提交。
		page(page, save) {
			const prior = db
				.prepare("SELECT id,bytes FROM blocks WHERE tag=? AND pending=1 ORDER BY rowid DESC LIMIT 1")
				.get(page.session);
			if (prior) {
				const { device, data } = codec.open(prior.bytes as Uint8Array);
				if (
					device === codec.device &&
					valid(data) &&
					data.kind === "page" &&
					data.session === page.session &&
					data.conversation === page.conversation
				) {
					const combined = { ...page, messages: [...data.messages, ...page.messages] };
					if (combined.messages.length <= 64 && Buffer.byteLength(JSON.stringify(combined)) <= 256 * 1024) {
						journal.publish(combined, page.session, () => {
							save();
							db.prepare("DELETE FROM blocks WHERE id=?").run(prior.id);
						});
						return;
					}
				}
			}
			journal.publish(page, page.session, save);
		},
		forget(session, clear) {
			journal.publish({ kind: "forget", session } satisfies Removal, undefined, () => {
				clear();
				db.prepare("DELETE FROM blocks WHERE tag=? AND pending>0").run(session);
			});
		},
	};
}

type Views = {
	/** 校验一条归档并返回更新检索索引的函数，格式不符时抛出错误。 */
	receive(device: string, data: unknown): () => void;
	/** 从检索索引中撤回没有归档成功的消息。 */
	withdraw(device: string, page: Page): void;
};
/** Homes 模式。格式不符的归档由 Hub 跳过并报告。 */
export function hubStore(hub: Hub<"chronicle">, { receive, withdraw }: Views): Store {
	// 409 也可能是编号冲突，因此只撤回这一页。收到禁录标记时才移除整个会话。
	hub.onRejected = ({ device, data }: StoredUpdate<"chronicle">) => {
		if (data.kind === "page") withdraw(device, data);
	};
	return {
		db: hub.db,
		device: hub.device,
		start: (signal) => hub.start(({ device, data }) => receive(device, data)(), signal),
		status() {
			const homes = { transport: "homes" as const, devices: hub.devices() };
			return { ...hub.status(), ...homes };
		},
		atomic: (fn) => hub.atomic(fn),
		sync: () => hub.sync(),
		close: () => hub.close(),
		page(page, save) {
			hub.publish({ key: randomUUID(), data: page }, save);
		},
		forget(session, clear) {
			hub.publish({ key: `forget-${session}`, data: { kind: "forget", session } }, clear);
		},
	};
}
