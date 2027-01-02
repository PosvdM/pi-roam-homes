import { createHash, randomUUID } from "node:crypto";
import { forbidden, invalid } from "@earendil-works/pi-roam/v1";
import type { RetentionSettings, Transport } from "./contract.ts";
import type { Library } from "./library.ts";
import type {
	BranchQuery,
	ConnectionsQuery,
	CurateResult,
	CurateTarget,
	MessagesQuery,
	RetentionInfo,
	SessionsQuery,
} from "./page-kind.ts";
import type { RetentionLink } from "./retention-link.ts";
import type { Retention } from "./retention-store.ts";

const digest = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("base64url");

type Access = { owner: string; members: readonly string[] };

/** 只供通过权限检查的所有者调用。与本机库同寿命，重新打开或还原后旧页面的版本一律失效。 */
export class RetentionOwner {
	readonly #instance = randomUUID();
	readonly #library: Library;
	readonly #retention: Retention;
	readonly #transport: Transport;
	readonly #link?: Pick<RetentionLink, "state">;
	#settingsVersion = 0;

	constructor(library: Library, transport: Transport, link?: Pick<RetentionLink, "state">) {
		this.#link = link;
		if (!library.retention) throw new Error("本机收录状态未就绪");
		this.#library = library;
		this.#retention = library.retention;
		this.#transport = transport;
	}

	settings(): RetentionSettings {
		const days = this.#retention.days;
		return { days, revision: digest(this.#instance, this.#library.device, this.#transport, days, this.#settingsVersion) };
	}

	setSettings({ days, revision }: RetentionSettings): RetentionSettings {
		const current = this.settings();
		if (current.revision !== revision) throw invalid("args", "收录设置已变化，请刷新后再修改");
		if (days !== current.days) {
			this.#retention.setDays(days);
			this.#settingsVersion++;
		}
		return this.settings();
	}

	#info(settings: string, device: string, session: string, access?: Access): RetentionInfo | undefined {
		const version = this.#library.archiveVersion(device, session);
		if (!version) return undefined;
		const local = device === this.#library.device;
		const transport = this.#transport;
		const entry = local ? this.#retention.entry(session) : undefined;
		if (local && !entry) return undefined;
		const sync = transport === "homes" ? this.#link?.state(device, session) : undefined;
		// 列表不签发可操作的详情版本。远端同号会话不得借用本机的活动记录或永久状态。
		const revision = digest(settings, device, session, version, entry, sync, access);
		const base = { local, transport, revision };
		if (sync === "confirmed") return { ...base, phase: "permanent", sync };
		if (!local) return { ...base, phase: "unknown", sync: "unknown" };
		// 旧传输只在本机记录永久状态。Homes 离线时无法核实的既有确认仍是 unknown。
		if (entry?.phase === "permanent") return { ...base, phase: "permanent", sync: sync ?? "local" };
		// 只指已有结论、尚未执行的移除。刚收到删除通知时还没有结论，仍可永久收录。
		if (entry?.phase === "forgotten") return { ...base, phase: "removing", sync: "unknown" };
		if (entry?.phase !== "active" || entry.doubt || entry.removed || entry.due === null)
			return { ...base, phase: "unresolved", sync: "unknown" };
		return { ...base, phase: "active", sync: "unknown", due: entry.due };
	}

	#detail(device: string, session: string, access: Access) {
		return this.#info(this.settings().revision, device, session, access);
	}

	sessions(args: SessionsQuery) {
		const page = this.#library.sessions(args);
		const settings = this.settings().revision;
		for (const row of page.sessions) row.retention = this.#info(settings, row.device, row.session);
		return page;
	}

	messages(args: MessagesQuery, access: Access) {
		const page = this.#library.messages(args);
		if (page.messages.length) page.retention = this.#detail(args.device, args.session, access);
		return page;
	}

	branch(args: BranchQuery, access: Access) {
		const page = this.#library.branch(args);
		if (page.messages.length) page.retention = this.#detail(args.device, args.session, access);
		return page;
	}

	connections(args: ConnectionsQuery) {
		return this.#library.connections(args);
	}

	/** 本机库只由当前实例写入。从读详情版本到完成本机事务之间不能让出线程。 */
	curate(method: "keep" | "remove", { device, session, revision }: CurateTarget, access: Access): CurateResult {
		if (device !== this.#library.device) throw forbidden("只能在来源设备上操作档案");
		const current = this.#detail(device, session, access);
		if (!current) return { status: "missing" };
		if (current.revision !== revision) return { status: "stale" };
		if (method === "keep") return { status: this.#retention.preserve(session) ? "kept" : "stale" };
		this.#library.forget(session);
		return { status: "removed" };
	}
}
