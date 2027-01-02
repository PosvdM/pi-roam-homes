import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldThread } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { checkDevice } from "./device.ts";
import {
	type ArchiveUpdate,
	type Changes,
	type Channel,
	type Continuation,
	type DeviceEntry,
	type DevicePresence,
	type HandoffPolicy,
	type Hub,
	homesPaths,
	type MailUpdate,
	type PermanentUpdate,
	type Receipt,
	type StoredUpdate,
	type Submission,
	type TaskUpdate,
} from "./homes.ts";
import { isPermanent } from "./retention-wire.ts";

export type HubConfig = { url: string; device: string; token: string };

const pollMs = 30_000;
const timeoutMs = 30_000;
const maxBackoffMs = 60_000;
const liveWindowMs = 90_000;
const maxRequestBytes = 512 * 1024;
const maxChangesBytes = 64 * 1024 * 1024;
const maxReplyBytes = 1024 * 1024;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const anchorPattern = /^[0-9a-f]{32}$/;
/** 反向代理也会返回 400、403 或 409。只有带协议标头且错误码与状态码相符的响应，才算服务端的答复。 */
const codes: Record<number, string[]> = {
	400: ["invalid"],
	401: ["unauthorized"],
	403: ["forbidden"],
	409: ["conflict", "forgotten", "history_changed", "page_missing"],
	428: ["checkpoint_required"],
};
/** 重试也不会成功的错误码。其他失败属于整个连接，保留队列等下一轮。 */
const rejections: Record<string, string> = {
	invalid: "内容格式或大小不符合要求",
	forbidden: "本设备无权提交该内容",
	conflict: "编号已用于其他内容，或状态不符",
	forgotten: "会话已禁录",
};
const tasksUnsupportedText = "当前 Homes 服务不支持跨设备任务，待发内容仍保留。";
export const retentionUnsupportedText = "当前 Homes 服务未启用永久收录，永久标记仅保存在本机，尚未同步。";
const continuityUnsupportedText = "当前 Homes 服务不支持自动交接，相关授权和信件仍保留，尚未同步。";
const cacheFile = (channel: Channel) =>
	channel === "tasks" ? "tasks.sqlite" : channel === "retention" ? "retention.sqlite" : "homes.sqlite";
/** 这两个通道的内容可能含有旧版服务不认识的字段。 */
const hasContinuity = (channel: Channel) => channel === "courier" || channel === "chronicle";
/** 与 homes.sqlite 同目录、按需创建的独立缓存。 */
const extraCaches = ["tasks.sqlite", "retention.sqlite"];
const gatedTaskKinds = new Set(["dispatch", "followup", "running", "result", "question", "failed"]);
const pausedMessage = (channel: Channel) =>
	`Homes 服务的历史记录与本机不一致，可能还原过旧备份，已暂停收发，待发内容仍保留。请联系管理员恢复服务数据，再运行 node setup.mjs resume <数据目录>${channel === "tasks" || channel === "retention" ? ` ${channel}` : ""}。`;
const unacknowledged = "Homes 服务没有确认同步水位，待发内容仍保留。请检查反向代理是否双向保留 X-Homes-Checkpoint 标头。";

/** 只带固定文字。底层错误可能含有请求头中的令牌，不能附在 cause 里。 */
class HubIssue extends Error {
	readonly disconnect: boolean;
	constructor(message: string, disconnect = false) {
		super(message);
		this.disconnect = disconnect;
	}
}

function check(value: unknown): HubConfig {
	const { url, device, token } = (value ?? {}) as Partial<HubConfig>;
	const parsed = typeof url === "string" && URL.canParse(url) ? new URL(url) : undefined;
	const loopback = parsed?.hostname === "127.0.0.1" || parsed?.hostname === "[::1]";
	if (!parsed || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)))
		throw new Error("服务地址必须使用 HTTPS，只有 127.0.0.1 和 [::1] 可以使用 HTTP");
	if (parsed.href !== `${parsed.origin}/`) throw new Error("服务地址只能包含协议、主机和端口");
	checkDevice(device);
	if (typeof token !== "string" || !/^[\w-]{43}$/.test(token) || Buffer.from(token, "base64url").toString("base64url") !== token)
		throw new Error("设备令牌格式错误");
	return { url: parsed.origin, device, token };
}

/** 只有文件确实不存在时才返回 undefined。无法读取或内容无效时抛错，调用方不能据此改用旧模式。 */
function readConfig(dir: string): HubConfig | undefined {
	const path = join(dir, "homes.json");
	try {
		lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error("无法读取 Homes 配置");
	}
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error("无法读取 Homes 配置，请检查 homes.json 的内容和权限");
	}
	return check(value);
}

/** 供命令行显示，不含令牌。 */
export function hubInfo(dir: string): Omit<HubConfig, "token"> | undefined {
	const config = readConfig(dir);
	return config && { url: config.url, device: config.device };
}

/** 缓存只能用于创建它的设备和服务，否则会把旧队列发给另一个身份。 */
function assertBound(db: DatabaseSync, { url, device }: HubConfig, channel?: Channel, file = "homes.sqlite") {
	const row = db.prepare("SELECT url,device,channel FROM hub_state").get();
	if (row && (row.url !== url || row.device !== device || (channel && row.channel !== channel)))
		throw new Error(`本机缓存属于另一台设备或另一个 Homes 服务，请先移走配置目录下的 homes.json 和 ${file}`);
}

/** 首次写入配置，或为同一设备更换令牌。不读取、不迁移 device.json 和 local.sqlite。 */
export function configureHub(dir: string, config: HubConfig): void {
	const next = check(config);
	const prior = readConfig(dir);
	if (prior && (prior.url !== next.url || prior.device !== next.device)) {
		const extra = extraCaches.filter((name) => existsSync(join(dir, name)));
		const files = ["homes.json", "homes.sqlite", ...extra];
		throw new Error(
			`已配置另一台设备或另一个 Homes 服务，请先移走${extra.length ? "并保留" : ""}配置目录下的 ${files.slice(0, -1).join("、")} 和 ${files.at(-1)}`,
		);
	}
	for (const name of ["homes.sqlite", ...extraCaches]) {
		const cache = join(dir, name);
		if (!existsSync(cache)) continue;
		const db = new DatabaseSync(cache, { readOnly: true });
		try {
			if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_state'").get()) assertBound(db, next, undefined, name);
		} finally {
			db.close();
		}
	}
	mkdirSync(dir, { mode: 0o700, recursive: true });
	const path = join(dir, "homes.json");
	const temp = `${path}.new`;
	rmSync(temp, { force: true });
	try {
		writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function openHub<C extends Channel>(channel: C, dir: string): Hub<C> | undefined {
	const config = readConfig(dir);
	return config && new Client(channel, dir, config);
}

/** 解除因历史不一致造成的暂停。服务端确认本机水位后才解除，不修改水位、游标和队列。运行中的插件在下一轮检查时恢复收发。 */
export async function resumeHub(channel: Channel, dir: string): Promise<void> {
	const config = readConfig(dir);
	if (!config) throw new Error("请先配置 Homes 服务");
	if (channel === "tasks" && !existsSync(join(dir, cacheFile(channel)))) throw new Error("找不到任务缓存 tasks.sqlite，无需恢复");
	if (channel === "retention" && !existsSync(join(dir, cacheFile(channel))))
		throw new Error("找不到永久收录缓存 retention.sqlite，无需恢复");
	const client = new Client(channel, dir, config);
	try {
		await client.resume();
	} finally {
		await client.close();
	}
}

type Row = { id: string; key: string; device: string; seq: number; data: string };
/** code 只在确认是服务端的答复时才有值。响应中的其他文字一律丢弃，以免显示正文或凭据。 */
type Reply = { status: number; value?: unknown; code?: string; tasks?: boolean; retention?: boolean; continuity?: boolean };
type State = { through: number; mark: number; anchor: string; paused: number };
const columns = "id,key,device,seq,data";

function sessionOf(data: unknown): string | null {
	const { session } = data as { session?: unknown };
	return typeof session === "string" ? session : null;
}

/** hub_updates 中 seq 为 0 的记录就是发件队列，不另存一份。 */
class Client<C extends Channel> implements Hub<C> {
	readonly channel: C;
	readonly db: DatabaseSync;
	readonly device: string;
	afterPull?: () => void;
	beforePush?: (update: StoredUpdate<C>) => boolean;
	confirmPush?: (update: StoredUpdate<C>) => Promise<boolean>;
	canPush?: () => boolean;
	onRejected?: (item: StoredUpdate<C>, status: number) => void;
	readonly continuations?: () => readonly Continuation[];
	readonly #url: string;
	readonly #token: string;
	readonly #stop = new AbortController();
	readonly #invalid = new Set<string>();
	#consume?: (update: StoredUpdate<C>) => void;
	#online = false;
	#supportsTasks = false;
	#supportsRetention = false;
	#supportsContinuity = false;
	#healthy = false;
	#catchingUp = false;
	#pulledAt = 0;
	#task?: Promise<void>;
	#again = false;
	#timer?: NodeJS.Timeout;
	#kick?: NodeJS.Immediate;
	#socket?: WebSocket;
	#failures = 0;
	#problem = "";
	#devices: DevicePresence[];
	#last: number;
	/** 本次同步中被拒绝的 forget 和永久标记。跳过它们以免阻塞其他内容，下次同步再试。 */
	#held = new Set<string>();
	/** 服务端尚无对应归档页的永久标记，以及当时的水位。水位升高说明服务端有新记录，届时再试。 */
	#awaiting = new Map<string, number>();
	/** courier 中暂时不能核对或上传的记录，多为服务端不支持的自动交接内容。留在队列中但不阻塞其他内容，下次同步再试。 */
	#parked = new Set<string>();

	constructor(channel: C, dir: string, config: HubConfig) {
		this.channel = channel;
		this.device = config.device;
		this.#url = config.url;
		this.#token = config.token;
		const file = cacheFile(channel);
		const path = join(dir, file);
		closeSync(openSync(path, "a", 0o600));
		this.db = new DatabaseSync(path, { timeout: 5000 });
		try {
			// 缓存是明文。禁录后须覆盖已删除的内容。
			this.db.exec("PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
			this.atomic(() => {
				this.db.exec(`CREATE TABLE IF NOT EXISTS hub_state(slot INTEGER PRIMARY KEY CHECK(slot=1),url TEXT NOT NULL,device TEXT NOT NULL,channel TEXT NOT NULL,through INTEGER NOT NULL,mark INTEGER NOT NULL,anchor TEXT NOT NULL,paused INTEGER NOT NULL,last INTEGER NOT NULL,devices TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS hub_updates(id TEXT PRIMARY KEY,key TEXT NOT NULL,device TEXT NOT NULL,seq INTEGER NOT NULL,kind TEXT NOT NULL,session TEXT,data TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS hub_order ON hub_updates(seq);
CREATE INDEX IF NOT EXISTS hub_session ON hub_updates(device,session) WHERE session IS NOT NULL;
CREATE TABLE IF NOT EXISTS hub_rejected(id TEXT PRIMARY KEY,session TEXT,data TEXT NOT NULL,problem TEXT NOT NULL) STRICT;`);
				// 单独建表，0.3.0 打开同一缓存时不受影响。through 是按新协议拉取到的位置，只推进 hub_state 的旧版不会改动它。
				if (hasContinuity(channel))
					this.db.exec(`CREATE TABLE IF NOT EXISTS hub_continuity(slot INTEGER PRIMARY KEY CHECK(slot=1),through INTEGER NOT NULL,links TEXT NOT NULL) STRICT;
INSERT OR IGNORE INTO hub_continuity VALUES(1,0,'[]');
CREATE TABLE IF NOT EXISTS hub_registrations(device TEXT PRIMARY KEY,version TEXT NOT NULL) STRICT;`);
				if (channel === "tasks")
					this.db.exec(`CREATE INDEX IF NOT EXISTS hub_task_policy ON hub_updates(device,json_extract(data,'$.to'),seq) WHERE kind='policy';
CREATE INDEX IF NOT EXISTS hub_task_stop ON hub_updates(json_extract(data,'$.task')) WHERE kind='stop';`);
				assertBound(this.db, config, channel, file);
				const anchored = this.db.prepare("SELECT 1 FROM pragma_table_info('hub_state') WHERE name='anchor'").get();
				if (anchored)
					this.db
						.prepare("INSERT OR IGNORE INTO hub_state VALUES(1,?,?,?,0,0,'',0,0,'[]')")
						.run(config.url, config.device, channel);
				if (!anchored || !this.#consistent())
					throw new Error(`本机缓存没有有效的同步水位，无法核对服务端历史，请先移走配置目录下的 homes.json 和 ${file}`);
			});
			const state = this.db.prepare("SELECT last,devices FROM hub_state").get();
			this.#last = Number(state?.last);
			const known: DevicePresence[] = JSON.parse(String(state?.devices));
			this.#devices = known.length ? known : [{ device: this.device, online: false, lastSeen: 0 }];
			if (channel === "chronicle") this.continuations = () => (this.db.isOpen ? this.#continuity().links : []);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}

	/** 离线时无法得知其他设备的状态，只保留上次的名单，一律显示为离线。 */
	devices() {
		return this.#devices.map((item) => ({ ...item, online: this.#online && item.online }));
	}
	/** 仅在 /v1/devices 成功响应携带 X-Homes-Tasks: 1 时为真。 */
	supportsTasks() {
		return this.#supportsTasks;
	}
	/** 仅在 /v1/devices 成功响应携带 X-Homes-Retention: 1 时为真。 */
	supportsRetention() {
		return this.#supportsRetention;
	}
	/** 仅在 /v1/devices 成功响应携带 X-Homes-Continuity: 1 时为真。 */
	supportsContinuity() {
		return this.#supportsContinuity;
	}
	handoffRevision(peer: string) {
		if (this.channel !== "courier" || !this.db.isOpen || peer === this.device) return undefined;
		const registrations = this.#registrations();
		// 按设备名排序，双方得到同一个值，与服务端的算法一致。
		const versions = [this.device, peer].sort().map((device) => registrations.get(device));
		return versions.every(Boolean) ? versions.join(".") : undefined;
	}
	#registrations() {
		const rows = this.db.prepare("SELECT device,version FROM hub_registrations").all();
		return new Map(rows.map(({ device, version }) => [String(device), String(version)]));
	}
	/** 旧版服务不提供登记版本，此时保留上次的结果，由服务端在提交时核对。 */
	#register(list: DeviceEntry[]) {
		if (this.channel !== "courier" || !list.every(({ registration }) => anchorPattern.test(String(registration)))) return;
		const next = new Map(list.map(({ device, registration }) => [device, String(registration)]));
		if (isDeepStrictEqual(next, this.#registrations())) return;
		this.atomic(() => {
			this.db.exec("DELETE FROM hub_registrations");
			for (const entry of next) this.db.prepare("INSERT INTO hub_registrations VALUES(?,?)").run(...entry);
		});
	}
	/** 当前进程已完成至少一次完整拉取（more=false），且最近一轮未失败、未暂停、未关闭、距上次完整拉取不超过 90 秒时为真。 */
	live() {
		if (this.#stop.signal.aborted || !this.db.isOpen || !this.#healthy || this.#catchingUp || !this.#pulledAt) return false;
		if (this.#state().paused) return false;
		const age = Date.now() - this.#pulledAt;
		return age >= 0 && age <= liveWindowMs;
	}

	status() {
		const pending = Number(this.db.prepare("SELECT count(*) AS total FROM hub_updates WHERE seq=0").get()?.total);
		const problem = this.#problem + this.#localProblem();
		return {
			device: this.device,
			pending,
			lastSync: this.#last,
			problem,
			status: this.#task ? ("syncing" as const) : problem ? ("error" as const) : ("ready" as const),
		};
	}
	#localProblem() {
		let text = "";
		const held = [...this.#held].filter((id) => this.#find(id)?.seq === 0).length;
		if (held)
			text += `有 ${held} 项${this.channel === "retention" ? "永久标记" : "禁录"}未被 Homes 服务接受，本机已生效，将自动重试。`;
		if ([...this.#parked].some((id) => this.#find(id)?.seq === 0))
			text += this.#supportsContinuity ? "部分信件或授权尚未同步，仍保留在本机，将自动重试。" : continuityUnsupportedText;
		const rejected = this.db.prepare("SELECT count(*) AS total,problem,max(rowid) FROM hub_rejected").get();
		if (rejected?.total)
			text += `有 ${rejected.total} 项内容被 Homes 服务拒绝，未送达。最近一项：${rejected.problem}。点击“立即同步”可清除此提示。`;
		if (this.#invalid.size) text += `有 ${this.#invalid.size} 项内容格式不正确，已跳过。`;
		return text;
	}

	#state() {
		return this.db.prepare("SELECT through,mark,anchor,paused FROM hub_state").get() as State;
	}
	#continuity(): { through: number; links: Continuation[] } {
		const row = this.db.prepare("SELECT through,links FROM hub_continuity").get();
		return { through: Number(row?.through), links: JSON.parse(String(row?.links)) };
	}
	/** 水位不低于游标和任何已确认的记录，并且带有标识。 */
	#consistent() {
		const { through, mark, anchor } = this.#state();
		const seq = Number(this.db.prepare("SELECT max(seq) AS last FROM hub_updates").get()?.last ?? 0);
		return mark >= through && mark >= seq && (mark === 0 ? anchor === "" : anchorPattern.test(anchor));
	}
	/** 持久暂停。重启和手动同步都不解除，只有 resume 可以。 */
	#pause(): never {
		this.db.exec("UPDATE hub_state SET paused=1");
		throw new HubIssue(pausedMessage(this.channel), true);
	}
	/** 同一编号的标识不同，说明服务端历史已经分叉。 */
	#compare(seq: number, anchor: string) {
		const state = this.#state();
		if (seq === state.mark && anchor !== state.anchor) this.#pause();
	}
	/** 水位只升不降。重试得到的旧回执编号较小，不能覆盖更高的水位。 */
	#raise(seq: number, anchor: string) {
		this.db.prepare("UPDATE hub_state SET mark=?,anchor=? WHERE mark<?").run(seq, anchor, seq);
	}

	async resume() {
		await this.#identify();
		this.#requireSupport();
		await this.#changes(this.#state().through);
		this.db.exec("UPDATE hub_state SET paused=0");
	}

	/** 可以嵌套，内层并入外层事务。 */
	atomic(fn: () => void) {
		if (this.db.isTransaction) {
			fn();
			return;
		}
		this.db.exec("BEGIN IMMEDIATE");
		try {
			fn();
			this.db.exec("COMMIT");
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	async start(consume: (update: StoredUpdate<C>) => void, signal?: AbortSignal) {
		if (this.#consume) throw new Error("Homes 同步已启动");
		signal?.throwIfAborted();
		this.#consume = consume;
		// 先按服务端顺序回放，再回放本机队列。数据较多时分批让出线程。
		for (const [where, order] of [
			["seq>?", "seq"],
			["seq=0 AND rowid>?", "rowid"],
		]) {
			const page = this.db.prepare(
				`SELECT rowid AS position,${columns} FROM hub_updates WHERE ${where} ORDER BY ${order} LIMIT 32`,
			);
			let after = 0;
			for (;;) {
				const rows = page.all(after) as (Row & { position: number })[];
				for (const row of rows) {
					this.#deliver(this.#decode(row));
					after = order === "seq" ? row.seq : row.position;
				}
				if (rows.length < 32) break;
				await yieldThread();
				signal?.throwIfAborted();
				this.#stop.signal.throwIfAborted();
			}
		}
		signal?.addEventListener("abort", () => this.#halt(), { once: true, signal: this.#stop.signal });
		void this.#trigger();
	}

	publish(input: Submission<C>, commit?: () => void): StoredUpdate<C> {
		const consume = this.#consume;
		if (!consume || this.#stop.signal.aborted) throw new Error("Homes 同步未启动或已关闭");
		const { key } = input;
		if (!keyPattern.test(key)) throw new Error("幂等键只接受 1 至 64 位英文字母、数字、下划线和短横线");
		if (this.channel === "retention" && !isPermanent(key, input.data)) throw new Error("永久标记的内容或幂等键格式错误");
		const text = JSON.stringify(input.data);
		if (Buffer.byteLength(body(key, text)) > maxRequestBytes) throw new Error("内容超过 512 KiB 上限");
		const update = this.#decode({ id: `${this.device}/${key}`, key, device: this.device, seq: 0, data: text });
		const { id, data } = update;
		const prior = this.#find(id);
		if (prior) {
			if (!same(prior.data, data)) throw new Error("该幂等键已用于其他内容");
			return prior;
		}
		// 只在入队时核对。已入队的策略保留原版本，由服务端判断是否仍然有效。
		if (
			data.kind === "handoffPolicy" &&
			(data.send || data.receive) &&
			(!data.revision || data.revision !== this.handoffRevision(data.to))
		)
			throw new Error("设备登记已变化或尚未同步，请刷新后重新确认自动交接授权");
		const session = sessionOf(data);
		const forgotten = this.#forgotten(this.device, session);
		if (forgotten) {
			if (data.kind === "forget") return forgotten;
			throw new Error("会话已永久禁录");
		}
		let consumed = false;
		try {
			this.atomic(() => {
				this.db.prepare("DELETE FROM hub_rejected WHERE id=?").run(id);
				this.#store(update);
				commit?.();
				consume(update);
				consumed = true;
			});
		} catch (error) {
			// 提交失败时记录并未入队，撤回刚更新的视图。
			if (consumed) this.#retract(update, 0);
			throw error;
		}
		// 调用方可能还在外层事务中，等它提交后再发送。连接失败期间由退避计时器重试。
		if (!this.#failures)
			this.#kick ??= setImmediate(() => {
				this.#kick = undefined;
				// 进行中的同步会在结束前检查队列，不需要再补一轮。
				if (!this.#task) void this.#trigger();
			});
		return update;
	}

	/** 供使用者手动同步。使用者已看过状态，因此同时清除以前的拒绝记录，待发内容不受影响。自动同步不清除。 */
	sync(): Promise<void> {
		if (this.#consume && !this.#stop.signal.aborted) this.db.exec("DELETE FROM hub_rejected");
		return this.#trigger();
	}

	wake() {
		void this.#trigger();
	}

	/** 不会抛错，结果见 status。同步期间再次调用时，在同一个 Promise 内补做一轮。 */
	#trigger(): Promise<void> {
		if (!this.#consume || this.#stop.signal.aborted) return Promise.resolve();
		if (this.#task) this.#again = true;
		else
			this.#task = this.#run().finally(() => {
				this.#task = undefined;
			});
		return this.#task;
	}

	async close() {
		this.#halt();
		await this.#task;
		if (this.db.isOpen) this.db.close();
	}

	#halt() {
		this.#stop.abort();
		clearTimeout(this.#timer);
		clearImmediate(this.#kick);
		this.#online = false;
		this.#supportsTasks = false;
		this.#supportsRetention = false;
		this.#supportsContinuity = false;
		this.#healthy = false;
		this.#catchingUp = false;
		this.#pulledAt = 0;
		this.#disconnect();
	}

	#schedule(delay: number) {
		clearTimeout(this.#timer);
		if (!this.#stop.signal.aborted) this.#timer = setTimeout(() => void this.#trigger(), delay);
	}

	async #run() {
		// 让出一次，确保 #task 已赋值，再开始可能同步抛错的步骤。
		await Promise.resolve();
		this.#held.clear();
		try {
			do {
				this.#again = false;
				await this.#round();
			} while (this.#again || this.#next(false));
			this.#failures = 0;
			this.#problem = "";
			this.#watch();
			this.#schedule(pollMs);
		} catch (error) {
			if (this.#stop.signal.aborted) return;
			this.#failures++;
			this.#online = false;
			this.#healthy = false;
			this.#catchingUp = false;
			this.#problem = error instanceof HubIssue ? error.message : "同步未完成，请检查本机缓存和磁盘空间。将自动重试。";
			// 网络中断后旧连接可能一直不报错。关闭它，恢复后重新建立。
			if (error instanceof HubIssue && error.disconnect) this.#disconnect();
			this.#schedule(Math.min(maxBackoffMs, 1000 * 2 ** (this.#failures - 1)) * (0.5 + Math.random() / 2));
		}
	}

	async #round() {
		// resume 由另一个进程执行，因此每轮都重新读取。暂停期间不联网。
		if (this.#state().paused) throw new HubIssue(pausedMessage(this.channel), true);
		await this.#identify();
		this.#requireSupport();
		// 禁录先于拉取和其他内容发送。
		await this.#push(true);
		await this.#pull();
		let failure: unknown;
		try {
			this.afterPull?.();
		} catch {
			failure = new HubIssue("处理收到的内容时出错，将自动重试。");
		}
		await this.#push(false);
		if (failure) throw failure;
		this.#stop.signal.throwIfAborted();
		this.#last = Date.now();
		this.db.prepare("UPDATE hub_state SET last=?,devices=?").run(this.#last, JSON.stringify(this.#devices));
	}

	/** 收发之前先核对令牌对应的设备，防止误用其他设备的凭据。 */
	async #identify() {
		const reply = await this.#request(homesPaths.devices, maxReplyBytes);
		const list = this.#expect(reply);
		if (!Array.isArray(list) || !list.every(validPresence)) throw new HubIssue("Homes 服务的响应格式不正确。");
		if (list[0]?.device !== this.device) throw new HubIssue("Homes 令牌属于另一台设备，未收发任何内容。请重新配置。");
		this.#register(list);
		this.#devices = list.map(({ device, online, lastSeen }) => ({ device, online, lastSeen }));
		this.#supportsTasks = Boolean(reply.tasks);
		this.#supportsRetention = Boolean(reply.retention);
		this.#supportsContinuity = Boolean(reply.continuity);
		this.#parked.clear();
		// 补拉完成前，本机的授权可能不是最新。
		if (this.channel === "courier" && this.#supportsContinuity && this.#continuity().through < this.#state().through)
			this.#catchingUp = true;
		this.#online = true;
	}

	/** 服务端未宣告支持时，不访问对应通道，待发内容保留。 */
	#requireSupport() {
		if (this.channel === "tasks" && !this.#supportsTasks) throw new HubIssue(tasksUnsupportedText, true);
		if (this.channel === "retention" && !this.#supportsRetention) throw new HubIssue(retentionUnsupportedText, true);
	}

	/** continuity 是按新协议处理到的位置。旧版服务以 400 拒绝该参数，不会漏发新内容而推进游标。 */
	async #changes(after: number, continuity?: number): Promise<Changes<C>> {
		const query = `?after=${after}${continuity === undefined ? "" : `&continuity=${continuity}`}`;
		const page = this.#expect(await this.#request(homesPaths[this.channel] + query, maxChangesBytes)) as Changes<C>;
		if (!validChanges(page, after) || !validLinks(page.links)) throw new HubIssue("Homes 服务的响应格式不正确。");
		this.#compare(page.through, page.anchor);
		return page;
	}

	async #pull() {
		for (;;) {
			const known = this.#supportsContinuity && hasContinuity(this.channel) ? this.#continuity().through : undefined;
			// 服务端不向未声明支持的请求发送自动交接。升级前或服务端回退期间越过的部分，从上次按新协议处理到的位置补拉。
			const after = known !== undefined && this.channel === "courier" ? known : this.#state().through;
			const page = await this.#changes(after, known);
			const fresh: StoredUpdate<C>[] = [];
			const replaced: StoredUpdate<C>[] = [];
			this.atomic(() => {
				for (const item of page.items) {
					const { id, key, device, seq, data } = item;
					const prior = this.#find(id);
					if (prior?.seq === seq) continue;
					if (data.kind !== "forget" && this.#forgotten(device, sessionOf(data))) continue;
					if (prior?.seq === 0 && !same(prior.data, data)) {
						this.#refuse(prior, rejections.conflict);
						replaced.push(prior);
					}
					const update = { id, key, device, seq, data } as StoredUpdate<C>;
					this.#store(update);
					fresh.push(update);
				}
				this.db.prepare("UPDATE hub_state SET through=max(through,?)").run(page.through);
				if (known !== undefined) this.#follow(page);
				this.#raise(page.through, page.anchor);
			});
			if (page.more) this.#catchingUp = true;
			for (const update of replaced) this.#retract(update, 409);
			for (const update of fresh) this.#deliver(update);
			if (!page.more) {
				this.#catchingUp = false;
				this.#pulledAt = Date.now();
				this.#healthy = true;
				const { mark } = this.#state();
				for (const [id, known] of this.#awaiting) if (known < mark) this.#awaiting.delete(id);
				return;
			}
			await this.#push(true);
		}
	}

	/** 须在事务中调用。编年史的接续关系只随最后一页返回，省略表示没有变化。 */
	#follow({ through, more, links }: Changes<C>) {
		if (this.channel === "courier" || !more) this.db.prepare("UPDATE hub_continuity SET through=max(through,?)").run(through);
		// 本机的禁录可能尚未送达服务端。
		if (links) this.#saveLinks(links.filter(({ from, to }) => ![from, to].some((end) => this.#forgotten(end.device, end.session))));
	}
	#saveLinks(links: Continuation[]) {
		this.db.prepare("UPDATE hub_continuity SET links=?").run(JSON.stringify(links));
	}

	#next(urgent: boolean) {
		const priority = this.channel === "tasks" ? "policy" : this.channel === "courier" ? "handoffPolicy" : "forget";
		const limit = this.#held.size + this.#awaiting.size + this.#parked.size + 1;
		const rows = this.db
			.prepare(
				`SELECT rowid AS position,${columns} FROM hub_updates WHERE seq=0 ${urgent ? "AND kind=?" : ""} ORDER BY kind<>?,rowid LIMIT ?`,
			)
			.all(...(urgent ? [priority, priority, limit] : [priority, limit])) as (Row & {
			position: number;
		})[];
		const row = rows.find((row) => !this.#held.has(row.id) && !this.#awaiting.has(row.id) && !this.#parked.has(row.id));
		// 暂缓时视为没有可发送的内容，本轮正常结束。
		return row && this.#deferred() ? undefined : row;
	}
	#deferred(): boolean {
		if (this.channel !== "retention" || !this.canPush) return false;
		try {
			return this.canPush() !== true;
		} catch {
			return true;
		}
	}

	async #push(urgent: boolean) {
		for (;;) {
			const row = this.#next(urgent);
			if (!row) return;
			const { id } = row;
			const mail = this.channel === "courier" ? (this.#decode(row).data as MailUpdate | HandoffPolicy) : undefined;
			const gated = mail !== undefined && this.#needsContinuity(mail);
			// 须先于 beforePush 判断。服务暂时不支持时回调无法核对授权，返回 false 不表示所有者已撤权，不能据此丢弃。
			// 原信仍留在队列时，引用它的步骤也要等待，否则会因找不到原信被拒绝。
			if ((gated && !this.#supportsContinuity) || (mail?.kind === "step" && this.#parked.has(mail.letter))) {
				this.#parked.add(id);
				continue;
			}
			// 前面的内容上传较久时，拉取结果可能已过期。结束本轮，由下一轮重新拉取后再核对。
			if (gated && mail.kind !== "handoffPolicy") {
				if (!this.live()) return;
				const confirmed = await this.#confirm(row);
				if (confirmed === undefined) {
					this.#parked.add(id);
					continue;
				}
				// 等待期间，拉取结果可能已过期。此后到发出请求不再让出执行权。
				if (!this.live()) return;
				if (!confirmed) {
					this.#discard(row);
					continue;
				}
			}
			if (this.channel !== "chronicle" && this.#withheld(row)) continue;
			const reply = await this.#post(row);
			// 服务端可能在本轮中途换回旧版。旧版因不认识新字段而拒绝时，不能据此丢弃内容。
			if (gated && reply.code && rejections[reply.code] && !reply.continuity) {
				this.#parked.add(id);
				continue;
			}
			if (reply.code === "page_missing" && this.channel === "retention") {
				this.#awaiting.set(id, this.#state().mark);
				continue;
			}
			const problem = reply.code && rejections[reply.code];
			if (problem) {
				// 等待响应期间，记录可能已因禁录被删除。
				const update = this.#find(id);
				if (update?.data.kind === "forget" || (update?.data.kind === "permanent" && reply.code !== "forgotten")) this.#held.add(id);
				else if (update) {
					// 会话已在服务端禁录时只移除该页或永久标记，不留正文，也不作为错误显示。
					if (reply.code === "forgotten") this.db.prepare("DELETE FROM hub_updates WHERE id=?").run(id);
					else this.atomic(() => this.#refuse(update, problem));
					this.#retract(update, reply.status);
				}
				continue;
			}
			const receipt = this.#expect(reply) as Receipt;
			if (receipt?.id !== id || receipt.seq === 0 || !validPosition(receipt.seq, receipt.anchor))
				throw new HubIssue("Homes 服务的响应格式不正确。");
			this.#compare(receipt.seq, receipt.anchor);
			let confirmed = false;
			this.atomic(() => {
				// 即使记录已因禁录被删除，也要记下服务端给出的编号。
				this.#raise(receipt.seq, receipt.anchor);
				confirmed = !!this.db.prepare("UPDATE hub_updates SET seq=? WHERE id=? AND seq=0").run(receipt.seq, id).changes;
			});
			if (confirmed) this.#deliver(this.#decode({ ...row, seq: receipt.seq }));
		}
	}

	/** 父对话位置只用于显示分支，服务端不接受时去掉它重发，保留正文。 */
	async #post({ key, data }: Row): Promise<Reply> {
		const path = homesPaths[this.channel];
		const { parent, ...plain } = this.channel === "chronicle" ? JSON.parse(data) : {};
		if (!parent) return this.#request(path, maxReplyBytes, body(key, data));
		if (this.#supportsContinuity) {
			const reply = await this.#request(path, maxReplyBytes, body(key, data));
			if (reply.code !== "invalid") return reply;
		}
		return this.#request(path, maxReplyBytes, body(key, JSON.stringify(plain)));
	}

	/** 旧版服务会拒绝策略和自动信，也不核对推进步骤的授权。引用尚未送达的自动信时，任何步骤都要等原信先送达。 */
	#needsContinuity(data: MailUpdate | HandoffPolicy): boolean {
		if (data.kind === "handoffPolicy" || data.point) return true;
		if (data.kind !== "step") return Boolean(data.permit);
		const letter = this.#find(data.letter);
		const original = letter?.data as MailUpdate | undefined;
		if (!original || original.kind === "step" || !original.permit) return false;
		return letter?.seq === 0 || ["ready", "release", "take"].includes(data.action);
	}

	/** undefined 表示暂时无法判断。关闭时不等待查询结束。 */
	async #confirm(row: Row): Promise<boolean | undefined> {
		if (!this.confirmPush) return true;
		const { signal } = this.#stop;
		const wait = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
		const expired = new Promise<never>((_, reject) => {
			wait.addEventListener("abort", () => reject(wait.reason), { once: true });
		});
		let confirmed: boolean | undefined;
		try {
			confirmed = (await Promise.race([this.confirmPush(this.#decode(row)), expired])) === true;
		} catch {
			confirmed = undefined;
		}
		signal.throwIfAborted();
		return confirmed;
	}

	#discard(row: Row) {
		this.db.prepare("DELETE FROM hub_updates WHERE id=? AND seq=0").run(row.id);
		this.#retract(this.#decode(row), 0);
	}

	/**
	 * 在真正上传前拦截已被本地策略取代或被 beforePush 拒绝的待发项，返回 true 表示本轮不上传。不用于 chronicle 通道。
	 * tasks 的 stop、stopped、refused 与全关策略始终放行，保证撤权与收尾不被阻断。courier 的全关策略也交给 beforePush，但忽略其结果。
	 */
	#withheld(row: Row & { position: number }): boolean {
		const candidate = this.#decode(row);
		const data = candidate.data as MailUpdate | HandoffPolicy | TaskUpdate | PermanentUpdate;
		if (this.channel === "courier") {
			let allowed = false;
			let failed = false;
			try {
				allowed = !this.beforePush || this.beforePush(candidate) === true;
			} catch {
				failed = true;
			}
			if (data.kind === "handoffPolicy" && !data.send && !data.receive) return false;
			const superseded = data.kind === "handoffPolicy" && this.#policySuperseded(row.position, data.to, data.kind);
			if (allowed && !superseded) return false;
			// 启动初期成员名单等依据尚未就绪，回调会抛错。此时不能判断授权，留到下一轮。
			if (failed && !superseded) {
				this.#parked.add(row.id);
				return true;
			}
		} else if (data.kind === "stop" || data.kind === "stopped" || data.kind === "refused") return false;
		else if (data.kind === "policy") {
			if (!data.send && !data.receive) return false;
			if (!this.#policySuperseded(row.position, data.to, data.kind) && this.#allowPush(candidate)) return false;
		} else if (data.kind === "permanent") {
			if (this.#allowPush(candidate)) return false;
		} else if (gatedTaskKinds.has(data.kind)) {
			if (!this.#taskStale(data as TaskUpdate) && this.#allowPush(candidate)) return false;
		} else {
			return false;
		}
		if (data.kind !== "handoffPolicy") {
			this.#discard(row);
			return true;
		}
		// 丢弃策略时，onRejected 可能改为提交全关策略。两者同时生效，中途退出或失败都不会只丢弃。
		try {
			this.atomic(() => {
				this.db.prepare("DELETE FROM hub_updates WHERE id=? AND seq=0").run(row.id);
				this.onRejected?.(candidate, 0);
			});
		} catch {
			this.#parked.add(row.id);
		}
		return true;
	}

	#allowPush(update: StoredUpdate<C>): boolean {
		if (!this.beforePush) return true;
		try {
			return this.beforePush(update) === true;
		} catch {
			return false;
		}
	}

	/** 同一对端存在更晚的待发 policy 时，早先的离线开启策略不再上传，避免短暂赋权。 */
	#policySuperseded(position: number, peer: string, kind: "policy" | "handoffPolicy"): boolean {
		return Boolean(
			this.db
				.prepare(
					`SELECT 1 FROM hub_updates WHERE kind='${kind}' AND device=? AND json_extract(data,'$.to')=? AND seq=0 AND rowid>? LIMIT 1`,
				)
				.get(this.device, peer, position),
		);
	}

	/** 读取本地缓存中 from -> to 最新一条策略（待发优先于已确认，再按 seq 倒序）。 */
	#latestCachedPolicy(from: string, to: string): { id: string; send: boolean; receive: boolean } | undefined {
		const row = (this.db
			.prepare(
				"SELECT id,data FROM hub_updates WHERE kind='policy' AND device=? AND json_extract(data,'$.to')=? AND seq=0 ORDER BY rowid DESC LIMIT 1",
			)
			.get(from, to) ??
			this.db
				.prepare(
					"SELECT id,data FROM hub_updates WHERE kind='policy' AND device=? AND json_extract(data,'$.to')=? AND seq>0 ORDER BY seq DESC LIMIT 1",
				)
				.get(from, to)) as { id: string; data: string } | undefined;
		if (!row) return undefined;
		try {
			const parsed = JSON.parse(row.data) as { send?: unknown; receive?: unknown };
			return { id: row.id, send: parsed.send === true, receive: parsed.receive === true };
		} catch {
			return undefined;
		}
	}

	#hasTaskStop(task: string): boolean {
		return Boolean(
			this.db.prepare("SELECT 1 FROM hub_updates WHERE kind='stop' AND json_extract(data,'$.task')=? LIMIT 1").get(task),
		);
	}

	/** 检查待发的任务内容类事件是否已因策略变动或任务停止而失效。 */
	#taskStale(data: TaskUpdate): boolean {
		if (data.kind === "dispatch") {
			const local = this.#latestCachedPolicy(this.device, data.to);
			const remote = this.#latestCachedPolicy(data.to, this.device);
			return !(local && remote && local.id === data.consent && local.send && remote.id === data.grant && remote.receive);
		}
		if (data.kind === "followup") {
			if (this.#hasTaskStop(data.task)) return true;
			const task = this.#find(data.task);
			if (!task || task.data.kind !== "dispatch") return false;
			const local = this.#latestCachedPolicy(this.device, data.to);
			const remote = this.#latestCachedPolicy(data.to, this.device);
			return !(local && remote && local.id === task.data.consent && local.send && remote.id === task.data.grant && remote.receive);
		}
		if (data.kind === "running" || data.kind === "result" || data.kind === "question" || data.kind === "failed") {
			if (this.#hasTaskStop(data.task)) return true;
			const task = this.#find(data.task);
			if (!task || task.data.kind !== "dispatch") return false;
			const local = this.#latestCachedPolicy(this.device, data.to);
			const remote = this.#latestCachedPolicy(data.to, this.device);
			return !(local && remote && local.id === task.data.grant && local.receive && remote.id === task.data.consent && remote.send);
		}
		return false;
	}

	#decode(row: Row): StoredUpdate<C> {
		const { id, key, device, seq } = row;
		return { id, key, device, seq, data: JSON.parse(row.data) } as StoredUpdate<C>;
	}
	#find(id: string) {
		const row = this.db.prepare(`SELECT ${columns} FROM hub_updates WHERE id=?`).get(id) as Row | undefined;
		return row && this.#decode(row);
	}
	#forgotten(device: string, session: string | null) {
		const row = this.db
			.prepare(`SELECT ${columns} FROM hub_updates WHERE device=? AND session=? AND kind='forget'`)
			.get(device, session) as Row | undefined;
		return row && this.#decode(row);
	}
	/** 须在事务中调用。forget 同时清除该会话的正文、待发内容和重复的 forget。 */
	#store({ id, key, device, seq, data }: StoredUpdate<C>) {
		const session = sessionOf(data);
		if (data.kind === "forget") {
			this.db.prepare("DELETE FROM hub_updates WHERE device=? AND session=?").run(device, session);
			if (device === this.device) this.db.prepare("DELETE FROM hub_rejected WHERE session=?").run(session);
			const { links } = this.#continuity();
			const rest = links.filter(({ from, to }) => ![from, to].some((end) => end.device === device && end.session === session));
			if (rest.length < links.length) this.#saveLinks(rest);
		}
		this.db
			.prepare("INSERT OR REPLACE INTO hub_updates VALUES(?,?,?,?,?,?,?)")
			.run(id, key, device, seq, data.kind, session, JSON.stringify(data));
	}
	#refuse({ id, data }: StoredUpdate<C>, problem: string) {
		this.db.prepare("DELETE FROM hub_updates WHERE id=?").run(id);
		this.db.prepare("INSERT OR REPLACE INTO hub_rejected VALUES(?,?,?,?)").run(id, sessionOf(data), JSON.stringify(data), problem);
	}
	#retract(update: StoredUpdate<C>, status: number) {
		try {
			this.onRejected?.(update, status);
		} catch {
			this.#invalid.add(update.id);
		}
	}
	/** 一条无效记录不能阻断其余内容。 */
	#deliver(update: StoredUpdate<C>) {
		try {
			if (this.channel === "retention" && !isPermanent(update.key, update.data)) throw new Error("永久标记格式错误");
			this.#consume?.(update);
			this.#invalid.delete(update.id);
		} catch {
			this.#invalid.add(update.id);
		}
	}

	/** 返回成功响应的内容。只有服务端明确答复历史不一致时才持久暂停，其他失败都会重试。 */
	#expect({ status, value, code }: Reply): unknown {
		if (status === 200) return value;
		if (code === "history_changed") this.#pause();
		if (code === "unauthorized") {
			this.#supportsTasks = false;
			this.#supportsRetention = false;
			this.#supportsContinuity = false;
			throw new HubIssue("Homes 令牌无效或已撤销，请重新配置。");
		}
		if (status === 429) throw new HubIssue("Homes 请求过于频繁，将自动重试。");
		if (status >= 300 && status < 400) throw new HubIssue("Homes 地址发生重定向，未跟随。请检查地址。");
		if (status === 413) throw new HubIssue("反向代理拒绝了较大的请求，待发内容仍保留。请将请求大小上限设为至少 512 KiB。");
		if (!code && codes[status])
			throw new HubIssue(`收到 HTTP ${status}，但无法确认来自 Homes 服务，待发内容仍保留。请检查反向代理。`);
		throw new HubIssue(`Homes 服务返回 ${status}，将自动重试。`);
	}

	async #request(path: string, limit: number, content?: string): Promise<Reply> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const headers: Record<string, string> = { authorization: `Bearer ${this.#token}` };
		const { mark, anchor } = this.#state();
		// 没有历史时也要写明 0。服务端拒绝缺少水位的频道请求，防止代理去掉标头后写入分叉的库。
		const checkpoint = path === homesPaths.devices ? undefined : mark ? `${mark}:${anchor}` : "0";
		if (checkpoint) headers["x-homes-checkpoint"] = checkpoint;
		if (content !== undefined) headers["content-type"] = "application/json";
		let text: string;
		let status: number;
		let acknowledged: boolean;
		let tasks = false;
		let retention = false;
		let continuity = false;
		try {
			const response = await fetch(this.#url + path, {
				method: content === undefined ? "GET" : "POST",
				headers,
				body: content,
				redirect: "manual",
				signal: AbortSignal.any([this.#stop.signal, timeout]),
			});
			status = response.status;
			if (status !== 200 && response.headers.get("x-homes-protocol") !== "1") {
				await response.body?.cancel();
				return { status };
			}
			continuity = response.headers.get("x-homes-continuity") === "1";
			// 服务端收到水位后原样回传，成功和拒绝都是如此。回传不一致时，无法确认这次结果已核对历史。
			acknowledged = !checkpoint || response.headers.get("x-homes-checkpoint") === checkpoint;
			if (status === 200 && !acknowledged) {
				await response.body?.cancel();
				throw new HubIssue(unacknowledged);
			}
			if (status === 200 && path === homesPaths.devices) {
				tasks = response.headers.get("x-homes-tasks") === "1";
				retention = response.headers.get("x-homes-retention") === "1";
			}
			const chunks: Uint8Array[] = [];
			let size = 0;
			for await (const chunk of response.body ?? []) {
				size += chunk.byteLength;
				if (size > limit) throw new HubIssue("Homes 服务的响应超过大小上限。");
				chunks.push(chunk);
			}
			text = Buffer.concat(chunks).toString();
		} catch (error) {
			this.#stop.signal.throwIfAborted();
			if (error instanceof HubIssue) throw error;
			throw new HubIssue(timeout.aborted ? "Homes 请求超时，将自动重试。" : "无法连接 Homes 服务，将自动重试。", true);
		}
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			if (status !== 200) return { status };
			throw new HubIssue("Homes 服务的响应格式不正确。");
		}
		if (status === 200) return { status, value, tasks, retention, continuity };
		const { error } = (value ?? {}) as { error?: unknown };
		const code = codes[status]?.find((code) => code === error);
		// 未核对历史时，不能据此移除待发内容或暂停。认证先于水位核对，因此 401 不回传。
		if ((code && code !== "unauthorized" && !acknowledged) || code === "checkpoint_required") throw new HubIssue(unacknowledged);
		return { status, code, continuity };
	}

	/** 推送只触发拉取。连不上时不影响定时同步，下一轮成功后再尝试。 */
	#watch() {
		if (this.#socket || this.#stop.signal.aborted) return;
		const socket = new WebSocket(this.#url.replace(/^http/, "ws") + homesPaths.watch);
		this.#socket = socket;
		let live = false;
		const expire = setTimeout(() => {
			if (!live && this.#socket === socket) this.#disconnect();
		}, timeoutMs);
		expire.unref();
		socket.onopen = () => socket.send(JSON.stringify({ channel: this.channel, token: this.#token }));
		socket.onmessage = ({ data }) => {
			if (this.#socket !== socket || !wakes(data, this.channel)) return;
			live = true;
			// 连接失败或限流期间按退避时间重试。
			if (!this.#failures) void this.#trigger();
		};
		socket.onerror = () => {};
		socket.onclose = () => {
			clearTimeout(expire);
			if (this.#socket !== socket) return;
			this.#socket = undefined;
			if (live && !this.#failures) this.#schedule(1000 + Math.random() * 1000);
		};
	}
	#disconnect() {
		const socket = this.#socket;
		this.#socket = undefined;
		socket?.close();
	}
}

type AnyUpdate = HandoffPolicy | ArchiveUpdate | MailUpdate | TaskUpdate | PermanentUpdate;
/** 服务端会整理归档题名中的空白，拉回的题名可能与本机不同，因此归档只比较其余字段。 */
function same(first: AnyUpdate, second: AnyUpdate) {
	// 服务端不支持 parent 时，已送达的页没有这一项。
	const branched = first.kind === "page" && second.kind === "page" && first.parent && second.parent;
	const plain = (data: typeof first) =>
		data.kind === "page" ? { ...data, title: undefined, parent: branched ? data.parent : undefined } : data;
	return isDeepStrictEqual(plain(first), plain(second));
}

const body = (key: string, data: string) => `{"key":${JSON.stringify(key)},"data":${data}}`;

function validPosition(seq: number, anchor: string) {
	return (
		Number.isSafeInteger(seq) && seq >= 0 && (seq === 0 ? anchor === "" : typeof anchor === "string" && anchorPattern.test(anchor))
	);
}

function validPresence(value: unknown): value is DevicePresence {
	const { device, online, lastSeen } = (value ?? {}) as DevicePresence;
	try {
		checkDevice(device);
	} catch {
		return false;
	}
	return typeof online === "boolean" && Number.isSafeInteger(lastSeen) && lastSeen >= 0;
}

function validChanges(page: Changes<Channel>, after: number) {
	if (!page || !Array.isArray(page.items) || typeof page.more !== "boolean" || !validPosition(page.through, page.anchor))
		return false;
	if (page.through < after) return false;
	if (page.more && page.through === after) return false;
	let last = after;
	for (const item of page.items) {
		if (!item || !Number.isSafeInteger(item.seq) || item.seq <= last || item.seq > page.through) return false;
		if (typeof item.device !== "string" || typeof item.key !== "string" || item.id !== `${item.device}/${item.key}`) return false;
		if (!item.data || typeof item.data !== "object" || typeof item.data.kind !== "string") return false;
		last = item.seq;
	}
	return true;
}

function validLinks(links: unknown) {
	const end = (value: unknown) => {
		const { device, session, conversation, entry } = (value ?? {}) as Continuation["from"];
		return [device, session, conversation].every((name) => typeof name === "string") && Number.isSafeInteger(entry);
	};
	if (links === undefined) return true;
	return (
		Array.isArray(links) &&
		links.every((link) => typeof link?.id === "string" && Number.isSafeInteger(link.at) && end(link.from) && end(link.to))
	);
}

function wakes(message: unknown, channel: Channel) {
	try {
		return typeof message === "string" && JSON.parse(message)?.channel === channel;
	} catch {
		return false;
	}
}
