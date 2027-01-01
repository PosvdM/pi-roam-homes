// 永久收录标记的同步。是否永久以本机保存的结论为准，这里只负责送达 Homes，并提供已由服务端确认的标记。

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Hub, StoredUpdate } from "../core/homes.ts";
import { openHub, retentionUnsupportedText } from "../core/hub.ts";
import { permanentKey } from "../core/retention-wire.ts";

/**
 * `unknown` 没有可用的标记，或会话已禁录。`local` 本机已永久收录，标记尚未进入发送队列。
 * `pending` 已进入队列，等待服务端确认。`confirmed` 服务端已确认。
 */
export type LinkState = "unknown" | "local" | "pending" | "confirmed";

type Options = {
	/** 编年史的设备目录，含 homes.json。 */
	dir: string;
	/** 已启动的编年史通道，用于查询服务端能力和禁录标记。 */
	archive: Hub<"chronicle">;
	/** 本机仍有该会话的档案，已永久收录且没有禁录。标记发送前再次核对。 */
	allowed: (session: string) => boolean;
	/** 本设备的标记得到确认、`ready` 由 false 变为 true，或启动后才打开缓存时调用。 */
	changed: () => void;
};

const CHECK_MS = 3000;
const MAX_CHECK_MS = 60_000;

export class RetentionLink {
	readonly #options: Options;
	readonly #path: string;
	/** 各设备的标记及其服务端编号，0 表示等待确认。 */
	readonly #marks = new Map<string, number>();
	/** 服务端已禁录、本机尚未收到禁录标记的会话，不再重复提交。 */
	readonly #refused = new Set<string>();
	#hub?: Hub<"retention">;
	#opening?: Promise<void>;
	#timer?: NodeJS.Timeout;
	#signal?: AbortSignal;
	#failures = 0;
	#unsaved = false;
	/** `ready` 返回过 false，变为 true 时需要通知。 */
	#waiting = true;
	/** 有标记因编年史通道未就绪而暂缓发送。 */
	#deferred = false;
	#unhook = () => {};
	#closed = false;

	constructor(options: Options) {
		this.#options = options;
		this.#path = join(options.dir, "retention.sqlite");
	}

	/** 已有缓存时，回放其中的标记后返回，不等待联网。没有缓存时，等服务端宣告支持后再创建。打不开缓存不影响归档，稍后重试。 */
	async start(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.#signal = signal;
		this.#follow();
		await this.#open();
		this.#schedule();
	}

	/** 编年史通道完成拉取后，补发暂缓的标记，并在就绪时通知。 */
	#follow() {
		const { archive } = this.#options;
		const prior = archive.afterPull;
		const hook = () => {
			prior?.call(archive);
			try {
				if (this.#deferred && this.#current()) {
					this.#deferred = false;
					this.#hub?.wake?.();
				}
				this.#notify();
			} catch {
				// 不影响编年史通道。永久收录通道在下次定时同步时重新核对。
			}
		};
		archive.afterPull = hook;
		this.#unhook = () => {
			if (archive.afterPull === hook) archive.afterPull = prior;
		};
	}
	/**
	 * 编年史通道支持永久收录，且已取得最新内容。否则本机可能还不知道会话已禁录，不能发送标记，也不能自动删除档案。
	 */
	#current() {
		const { archive } = this.#options;
		return archive.live?.() === true && archive.supportsRetention?.() === true;
	}

	get #stopped() {
		return this.#closed || this.#signal?.aborted === true;
	}
	#schedule() {
		clearTimeout(this.#timer);
		if (this.#hub || this.#stopped) return;
		const delay = Math.min(CHECK_MS * 2 ** this.#failures, MAX_CHECK_MS);
		this.#timer = setTimeout(() => void this.#check(), delay);
	}
	async #check() {
		await this.#open();
		if (this.#hub && !this.#stopped) this.#options.changed();
		this.#schedule();
	}
	#open(): Promise<void> {
		if (this.#hub || this.#stopped) return Promise.resolve();
		if (!this.#options.archive.supportsRetention?.() && !existsSync(this.#path)) return Promise.resolve();
		this.#opening ??= this.#connect().finally(() => {
			this.#opening = undefined;
		});
		return this.#opening;
	}
	async #connect() {
		let hub: Hub<"retention"> | undefined;
		try {
			hub = openHub("retention", this.#options.dir);
			if (!hub) throw new Error("找不到 Homes 配置");
			hub.canPush = () => {
				const current = this.#current();
				if (!current) this.#deferred = true;
				return current;
			};
			hub.beforePush = ({ data }) => this.#sendable(data.session);
			hub.afterPull = () => this.#notify();
			hub.onRejected = ({ id, data }, status) => {
				this.#marks.delete(id);
				if (status === 409) this.#refused.add(data.session);
			};
			await hub.start((update) => this.#receive(update), this.#signal);
			this.#hub = hub;
			this.#failures = 0;
		} catch {
			this.#failures++;
			await hub?.close().catch(() => {});
		}
	}
	#receive({ id, device, seq }: StoredUpdate<"retention">) {
		if (this.#marks.get(id) === seq) return;
		this.#marks.set(id, seq);
		// 回放缓存时 #hub 尚未设置，不逐条通知。
		if (this.#hub && seq > 0 && device === this.#options.archive.device) this.#options.changed();
	}
	#notify() {
		if (!this.#waiting || !this.ready()) return;
		this.#waiting = false;
		this.#options.changed();
	}

	/** 编年史通道已有禁录标记，含尚未发送的。禁录始终优先于永久标记。 */
	#forgotten(device: string, session: string) {
		const { db } = this.#options.archive;
		return !!db.prepare("SELECT 1 FROM hub_updates WHERE device=? AND session=? AND kind='forget'").get(device, session);
	}
	#sendable(session: string) {
		return !this.#forgotten(this.#options.archive.device, session) && this.#options.allowed(session);
	}

	/** 将本机的永久标记放入发送队列，可重复调用。未就绪时不处理，由调用方稍后再试。 */
	keep(session: string): void {
		const hub = this.#hub;
		if (!hub || this.#stopped || this.#refused.has(session) || !this.#sendable(session)) return;
		const key = permanentKey(session);
		if (this.#marks.has(`${hub.device}/${key}`)) return;
		try {
			hub.publish({ key, data: { kind: "permanent", session } });
			this.#unsaved = false;
		} catch {
			this.#unsaved = true;
		}
	}
	state(device: string, session: string): LinkState {
		if (this.#closed || this.#forgotten(device, session)) return "unknown";
		const seq = this.#marks.get(`${device}/p-${session}`);
		if (seq) return "confirmed";
		if (device !== this.#options.archive.device || !this.#options.allowed(session)) return "unknown";
		return seq === undefined ? "local" : "pending";
	}
	/**
	 * 两个通道都已取得服务端的最新内容，可以据此认定本设备的某个会话没有标记。
	 * 服务端未启用，或任一通道断线、暂停、尚未完成首次拉取时为 false，此时不能自动删除档案。
	 */
	ready(): boolean {
		const ready = !this.#stopped && this.#current() && this.#hub?.live?.() === true;
		if (!ready) this.#waiting = true;
		return ready;
	}
	/** `pending` 只计发送队列中的标记。服务端未启用永久收录不算故障。 */
	status(): { pending: number; problem: string } {
		if (this.#closed) return { pending: 0, problem: "" };
		if (!this.#hub) {
			const problem = this.#failures ? "永久收录：无法打开 retention.sqlite，请检查文件和磁盘空间。将自动重试。" : "";
			return { pending: 0, problem };
		}
		const { pending, problem } = this.#hub.status();
		const text =
			problem.replace(retentionUnsupportedText, "") + (this.#unsaved ? "标记未能保存，请检查磁盘空间。将自动重试。" : "");
		return { pending, problem: text && `永久收录：${text}` };
	}
	/** 由所有者手动同步。不解除因历史不一致造成的暂停。 */
	sync(): void {
		if (this.#stopped) return;
		this.#refused.clear();
		const hub = this.#hub;
		// 失败原因由 status 报告。
		if (hub) void (async () => hub.sync())().catch(() => {});
		else void this.#check();
	}
	async close(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#unhook();
		await this.#opening;
		await this.#hub?.close();
	}
}
