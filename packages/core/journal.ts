import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay, setImmediate as yieldThread } from "node:timers/promises";
import { type Codec, digest, RevokedDevice, UnknownDevice } from "./device.ts";
import { InvalidBlob, type Remote, RemoteIssue } from "./remote.ts";

export type Setup = { dir: string; codec: Codec; remote: Remote };
type Stored = { id: string; bytes: Uint8Array };
export type Event = { hash: string; device: string; data: unknown };

/** 收发共用一份密文日志。业务模块校验数据并返回更新内存视图的函数，重复应用必须幂等。 */
export class Journal {
	readonly db: DatabaseSync;
	readonly codec: Codec;
	readonly remote: Remote;
	readonly #stop = new AbortController();
	#task?: Promise<void>;
	#timer?: NodeJS.Timeout;
	#failures = 0;
	#last = 0;
	#problem = "";
	#skipped = new Set<string>();
	#offset = 0;
	#backlog = false;
	afterPull?: () => void;
	priority?: (event: Event) => boolean;
	#consume: (event: Event) => () => void;
	constructor({ dir, codec, remote }: Setup, consume: (event: Event) => () => void) {
		this.codec = codec;
		this.remote = remote;
		this.#consume = consume;
		this.db = new DatabaseSync(join(dir, "local.sqlite"));
		this.db.exec(`PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS blocks (id TEXT PRIMARY KEY, bytes BLOB NOT NULL, pending INTEGER NOT NULL, tag TEXT) STRICT;
   CREATE INDEX IF NOT EXISTS outbox ON blocks(pending);
   CREATE TABLE IF NOT EXISTS sync_state (slot INTEGER PRIMARY KEY CHECK(slot=1),last INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS unpaired(id TEXT PRIMARY KEY,device TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS revoked_blocks(id TEXT PRIMARY KEY,device TEXT NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS binding (identity TEXT PRIMARY KEY) STRICT;`);
		// 配置和数据库不能跨设备混用。丢失密钥时不能继续在原日志里追加另一套密文。

		this.#last = Number(this.db.prepare("SELECT last FROM sync_state").get()?.last ?? 0);
		for (const { device } of this.db.prepare("SELECT DISTINCT device FROM revoked_blocks").all()) {
			if (!codec.revoked(String(device))) this.db.prepare("DELETE FROM revoked_blocks WHERE device=?").run(device);
		}
		// 未配对设备的旧块只记 ID。补上信任或撤销记录后，下一轮重新下载并验证。
		for (const { device, id } of this.db.prepare("SELECT id,device FROM unpaired").all()) {
			if (codec.revoked(String(device)) || codec.trusts(String(device))) this.db.prepare("DELETE FROM unpaired WHERE id=?").run(id);
			else this.#skipped.add(String(id));
		}
		const prior = this.db.prepare("SELECT identity FROM binding").get();
		try {
			if (!prior) this.db.prepare("INSERT INTO binding VALUES (?)").run(codec.seal("device").toString("base64url"));
			else if (codec.open(Buffer.from(String(prior.identity), "base64url")).device !== codec.device) throw new Error();
		} catch {
			this.db.close();
			throw new Error("本地库与设备配置不匹配");
		}
	}
	async start(interval: number, signal?: AbortSignal) {
		let next = 0;
		const page = this.db.prepare("SELECT rowid,id,bytes FROM blocks WHERE pending<>-1 AND rowid>? ORDER BY rowid LIMIT 32");
		for (;;) {
			signal?.throwIfAborted();
			const rows = page.all(next);
			if (!rows.length) break;
			for (const row of rows) {
				next = Number(row.rowid);
				try {
					this.#decode(row as Stored)();
				} catch (error) {
					if (error instanceof RevokedDevice) continue;
					this.#skipped.add(String(row.id));
				}
			}
			await yieldThread();
		}
		if (interval > 0) {
			const tick = () => {
				if (this.#stop.signal.aborted) return;
				void this.sync().then(() => {
					if (!this.#stop.signal.aborted) this.#timer = setTimeout(tick, interval * Math.min(16, 2 ** this.#failures));
				});
			};
			tick();
		}
	}
	#decode({ id, bytes }: Stored) {
		if (digest(bytes) !== id) throw new Error("密文与 id 不符");
		const event = { hash: id, ...this.codec.open(bytes) };
		return Object.assign(this.#consume(event), { priority: this.priority?.(event) === true });
	}
	atomic(fn: () => void) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			fn();
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}
	/** 调用方可在同一个事务中写入采集游标。 */
	publish(data: unknown, tag?: string, commit?: () => void) {
		const bytes = this.codec.seal(data);
		const id = digest(bytes);
		const apply = this.#decode({ id, bytes });
		this.atomic(() => {
			commit?.();
			this.db.prepare("INSERT INTO blocks VALUES(?,?,1,?)").run(id, bytes, tag ?? null);
		});
		apply();
	}
	status() {
		const pending = Number(this.db.prepare("SELECT count(*) AS count FROM blocks WHERE pending>0").get()?.count);
		const problem =
			this.#problem ||
			(this.#skipped.size
				? `有 ${this.#skipped.size} 个分块未通过验证，请检查设备授权、密钥与本地库。`
				: this.#backlog
					? "接收队列未清空，将在下轮继续。"
					: "");
		return {
			device: this.codec.device,
			pending,
			lastSync: this.#last,
			problem,
			status: this.#task ? ("syncing" as const) : problem ? ("error" as const) : ("ready" as const),
		};
	}
	sync() {
		if (this.#stop.signal.aborted) return Promise.resolve();
		this.#task ??= this.#round(this.#stop.signal)
			.then(
				() => {
					this.#failures = 0;
					this.#problem = "";
				},
				(error) => {
					this.#failures++;
					this.#problem =
						error instanceof RemoteIssue ? error.message : "同步未完成，请检查网络、私有仓库权限、密钥和受信设备。将自动重试。";
				},
			)
			.finally(() => {
				this.#task = undefined;
			});
		return this.#task;
	}
	async #round(signal: AbortSignal) {
		const ids = await this.remote.list(signal);
		const have = this.db.prepare("SELECT 1 FROM blocks WHERE id=? UNION ALL SELECT 1 FROM revoked_blocks WHERE id=?");
		// 收齐清单后才显示新消息，防止先返回旧消息，下一轮才收到对应的禁录标记。
		// pending: -2 优先导入，-1 等待导入，0 已同步，1 未尝试上传，2 已发送过但还没收到确认。
		let failed = false;
		let failures = 0;
		let problem: RemoteIssue | undefined;
		let fetched = 0;
		this.#backlog = false;
		for (let i = 0; i < ids.length; i++) {
			signal.throwIfAborted();
			const index = (this.#offset + i) % ids.length;
			const id = ids[index];
			if (have.get(id, id) || this.#skipped.has(id)) continue;
			if (fetched++ >= 240) {
				this.#offset = index;
				this.#backlog = true;
				break;
			}
			let bytes: Uint8Array;
			try {
				bytes = await this.remote.get(id, signal);
			} catch (error) {
				signal.throwIfAborted();
				if (error instanceof InvalidBlob) {
					this.#skipped.add(id);
					failures = 0;
					continue;
				}
				if (error instanceof RemoteIssue) {
					if (error.stop === "round") throw error;
					problem = error;
				}
				failed = true;
				if (problem?.stop === "downloads" || ++failures >= 3) {
					this.#offset = (index + 1) % ids.length;
					break;
				}
				continue;
			}
			failures = 0;
			let apply: (() => void) & { priority: boolean };
			try {
				apply = this.#decode({ id, bytes });
			} catch (error) {
				if (error instanceof RevokedDevice)
					this.db.prepare("INSERT OR IGNORE INTO revoked_blocks VALUES(?,?)").run(id, error.nameOfDevice);
				else {
					if (error instanceof UnknownDevice)
						this.db.prepare("INSERT OR IGNORE INTO unpaired VALUES(?,?)").run(id, error.nameOfDevice);
					this.#skipped.add(id);
				}
				continue;
			}
			// 禁录不能等别的分块重试，收到后马上生效。
			const immediate = apply.priority;
			this.db.prepare("INSERT OR IGNORE INTO blocks VALUES (?,?,?,NULL)").run(id, bytes, immediate ? 0 : -1);
			if (immediate) apply();
		}
		if (!this.#backlog && !failed) {
			this.#offset = 0;
			const staged = this.db.prepare("SELECT id,bytes FROM blocks WHERE pending<0 ORDER BY pending,rowid LIMIT 16");
			for (;;) {
				signal.throwIfAborted();
				const rows = staged.all() as Stored[];
				if (!rows.length) break;
				const actions: (() => void)[] = [];
				for (const row of rows) {
					try {
						actions.push(this.#decode(row));
					} catch (error) {
						if (!(error instanceof RevokedDevice)) this.#skipped.add(row.id);
					}
				}
				for (const apply of actions) apply();
				this.atomic(() => {
					for (const row of rows) this.db.prepare("UPDATE blocks SET pending=0 WHERE id=?").run(row.id);
				});
				await yieldThread();
			}
			this.afterPull?.();
		}
		const get = this.db.prepare("SELECT id,bytes FROM blocks WHERE pending>0 ORDER BY rowid LIMIT 1");
		for (let i = 0; i < 40; i++) {
			signal.throwIfAborted();
			const item = get.get() as Stored | undefined;
			if (!item) break;
			if (this.#skipped.has(item.id)) throw new Error("发件箱验证失败");
			// 写请求可能已经成功但回包丢失。重试时沿用相同的密文和路径，不与新消息合并。
			this.db.prepare("UPDATE blocks SET pending=2 WHERE id=?").run(item.id);
			await this.remote.put(item.id, item.bytes, signal);
			this.db.prepare("UPDATE blocks SET pending=0 WHERE id=?").run(item.id);
			if (get.get()) await delay(1100, undefined, { signal });
		}
		if (failed) throw problem ?? new Error("部分分块下载失败");
		if (!this.#backlog) {
			const now = Date.now();
			this.db.prepare("INSERT OR REPLACE INTO sync_state VALUES(1,?)").run(now);
			this.#last = now;
		}
	}
	async close() {
		this.#stop.abort();
		clearTimeout(this.#timer);
		await this.#task;
		if (this.db.isOpen) this.db.close();
	}
}
