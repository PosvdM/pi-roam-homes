import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkDevice } from "../../packages/core/device.ts";
import {
	closePolicies,
	continuationsOf,
	ensureContinuity,
	refusePolicy,
	requireHandoff,
	withoutContinuity,
} from "./continuity.mjs";
import { originOf, Refusal } from "./protocol.mjs";
import { readRetentionSnapshot, retentionVersion } from "./retention-backup.mjs";
import { readCutover, requireArchived } from "./retention-store.mjs";
import { ensureTaskIndexes, validateTaskUpdate } from "./task-store.mjs";

/** @typedef {import("../../packages/core/homes.ts").Channel} Channel */
/** @typedef {{seq:number,anchor:string}} Checkpoint */

/** 新建的库使用此版本。只有离线管理命令 activate.mjs 会升级到 retentionVersion，服务不会自行升级。 */
const version = 2;
const file = (dir) => join(dir, "homes-server.sqlite");
const pageItems = 200;
const pageBytes = 1024 * 1024;
const tokenHash = (token) => createHash("sha256").update(token).digest("hex");

function transaction(db, begin, fn) {
	db.exec(begin);
	try {
		const result = fn();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}
const changed = () => new Refusal(409, "服务端历史与客户端已知的记录不一致", "history_changed");
const stored = (row) => ({
	key: row.key,
	data: JSON.parse(row.data),
	id: `${row.device}/${row.key}`,
	device: row.device,
	seq: row.seq,
});

/**
 * 来源设备可能在服务端升级前后各提交一次，只有一次带 parent。两次正文相同时视为同一页。
 * @param {string|null} prior
 */
function samePage(prior, data) {
	if (data.kind !== "page" || prior === null) return false;
	const { parent, ...rest } = JSON.parse(prior);
	const { parent: next, ...page } = data;
	return (!parent || !next) && JSON.stringify(rest) === JSON.stringify(page);
}

/** 每个进程可各开一个连接。登记和撤销写入同一个库，运行中的服务在下次认证时即按新状态处理。 */
export class Store {
	#db;
	// 上次退出前可能没来得及清理，启动后先执行一次。
	#scrub = true;
	/** 库已启用永久收录。未启用时，服务不提供 retention 频道。 */
	retention = false;
	/** @param {string} dir */
	constructor(dir) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// 先以 600 建立空文件，SQLite 创建的 WAL 文件沿用该权限。
		closeSync(openSync(file(dir), "a", 0o600));
		const db = new DatabaseSync(file(dir), { timeout: 3000 });
		this.#db = db;
		try {
			db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
			transaction(db, "BEGIN IMMEDIATE", () => {
				const found = db.prepare("PRAGMA user_version").get().user_version;
				if (found === version || found === retentionVersion) {
					if (found === retentionVersion) {
						readCutover(db);
						this.retention = true;
					}
					ensureTaskIndexes(db);
					ensureContinuity(db);
					return;
				}
				if (found !== 0) throw new Error("数据库版本不受支持");
				// kind 为 page 且 data 为 NULL 的行是已清除的归档，只保留幂等键和位置标识。
				// anchor 是每个位置的随机标识。恢复旧库后，即使 seq 重新追平，标识也不同，客户端可据此发现历史已改变。
				db.exec(`CREATE TABLE devices (name TEXT PRIMARY KEY,token TEXT UNIQUE,seen INTEGER NOT NULL) STRICT;
   CREATE TABLE updates (seq INTEGER PRIMARY KEY AUTOINCREMENT,anchor TEXT NOT NULL,channel TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,
    kind TEXT NOT NULL,data TEXT,session TEXT,recipient TEXT,topic TEXT,letter TEXT,action TEXT,UNIQUE(channel,device,key)) STRICT;
   CREATE INDEX feed ON updates(channel,seq);
   CREATE INDEX pages ON updates(device,session) WHERE session IS NOT NULL;
   CREATE INDEX members ON updates(topic,recipient) WHERE topic IS NOT NULL;
   CREATE INDEX steps ON updates(letter) WHERE letter IS NOT NULL;
   CREATE TABLE forgotten (device TEXT,session TEXT,PRIMARY KEY(device,session)) STRICT;
   PRAGMA user_version=${version};`);
				ensureTaskIndexes(db);
				ensureContinuity(db);
			});
		} catch (error) {
			db.close();
			throw error;
		}
	}
	/** @param {string} device */
	register(device) {
		checkDevice(device);
		const token = randomBytes(32).toString("base64url");
		transaction(this.#db, "BEGIN IMMEDIATE", () => {
			if (this.active(device)) throw new Error("设备已登记，更换令牌前请先撤销");
			this.#db.prepare("INSERT OR REPLACE INTO devices VALUES (?,?,0)").run(device, tokenHash(token));
			closePolicies(this.#db);
		});
		return token;
	}
	/** 历史记录和禁录标记仍保留，与该设备有关的自动交接授权一并关闭。重复撤销没有影响。 @param {string} device */
	revoke(device) {
		checkDevice(device);
		transaction(this.#db, "BEGIN IMMEDIATE", () => {
			if (!this.#db.prepare("UPDATE devices SET token=NULL WHERE name=?").run(device).changes) throw new Error("找不到该设备");
			closePolicies(this.#db);
		});
	}
	/** @param {string} device */
	active(device) {
		return !!this.#db.prepare("SELECT 1 FROM devices WHERE name=? AND token IS NOT NULL").get(device);
	}
	/** @param {string} device */
	known(device) {
		return !!this.#db.prepare("SELECT 1 FROM devices WHERE name=?").get(device);
	}
	/** 登录凭据只在此处换成哈希，其他位置用哈希指代这次授权。 @param {unknown} token */
	login(token) {
		if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Refusal(401, "设备凭据无效");
		const grant = tokenHash(token);
		return { grant, device: this.identify(grant) };
	}
	/** @param {string} grant @returns {string} */
	identify(grant) {
		const row = this.#db.prepare("SELECT name FROM devices WHERE token=?").get(grant);
		if (!row) throw new Refusal(401, "设备凭据无效");
		return row.name;
	}
	/** @param {string} device @param {number} at */
	touch(device, at) {
		this.#db.prepare("UPDATE devices SET seen=max(seen,?) WHERE name=?").run(at, device);
	}
	devices() {
		return this.#db
			.prepare(
				"SELECT name,seen,version FROM devices JOIN registrations ON registrations.device=name WHERE token IS NOT NULL ORDER BY name",
			)
			.all();
	}

	/** @param {number} seq @returns {string} 没有该位置时为空，seq 为 0 时也是如此。 */
	#anchor(seq) {
		return this.#db.prepare("SELECT anchor FROM updates WHERE seq=?").get(seq)?.anchor ?? "";
	}
	/** 须在读写所用的事务内调用。 @param {Checkpoint} checkpoint */
	#verify(checkpoint) {
		if (this.#anchor(checkpoint.seq) !== checkpoint.anchor) throw changed();
	}

	/**
	 * 身份在写入事务内重新核对，请求体上传期间撤销的设备不能写入。
	 * 水位先于其他条件核对：恢复旧库后可能缺少原信等记录，据此拒绝会使客户端误删待发内容。
	 * @param {string} grant @param {Channel} channel @param {{key:string,data:any}} submission @param {Checkpoint} checkpoint
	 * @returns {{receipt:{id:string,seq:number,anchor:string},audience?:string[]|"all",linked?:string[]}} 幂等重试没有 audience。linked 是接续关系有变化的设备。
	 */
	submit(grant, channel, { key, data }, checkpoint) {
		const json = JSON.stringify(data);
		const result = transaction(this.#db, "BEGIN IMMEDIATE", () => {
			const device = this.identify(grant);
			this.#verify(checkpoint);
			const id = `${device}/${key}`;
			if ((data.kind === "page" || data.kind === "permanent") && this.#forgotten(device, data.session))
				throw new Refusal(409, "会话已永久禁录", "forgotten");
			const prior = this.#db
				.prepare("SELECT seq,anchor,data FROM updates WHERE channel=? AND device=? AND key=?")
				.get(channel, device, key);
			if (prior) {
				if (prior.data !== json && !samePage(prior.data, data)) throw new Refusal(409, "幂等键已用于其他内容");
				return { receipt: { id, seq: prior.seq, anchor: prior.anchor } };
			}
			if (channel === "courier") {
				this.#mail(device, data);
				const refusal = data.kind === "handoffPolicy" && refusePolicy(this.#db, device, data);
				if (refusal) return { refusal };
			} else if (channel === "tasks")
				validateTaskUpdate({
					db: this.#db,
					active: (name) => this.active(name),
					known: (name) => this.known(name),
					device,
					data,
				});
			else if (channel === "retention") requireArchived(this.#db, device, data.session);
			else if (data.kind === "forget") this.#forget(device, data.session);
			const anchor = randomBytes(16).toString("hex");
			const refLetter = channel === "tasks" ? (data.task ?? null) : (data.letter ?? null);
			const refAction = channel === "tasks" ? (data.request ?? data.after ?? null) : (data.action ?? null);
			const { lastInsertRowid } = this.#db
				.prepare(
					"INSERT INTO updates(anchor,channel,device,key,kind,data,session,recipient,topic,letter,action) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
				)
				.run(
					anchor,
					channel,
					device,
					key,
					data.kind,
					json,
					data.session ?? null,
					data.to ?? null,
					data.topic ?? null,
					refLetter,
					refAction,
				);
			const audience = channel === "chronicle" || channel === "retention" ? /** @type {const} */ ("all") : [device, data.to];
			const linked = data.action === "take" && data.point ? [device, data.to] : undefined;
			return { receipt: { id, seq: Number(lastInsertRowid), anchor }, audience, linked };
		});
		if (result.refusal) throw result.refusal;
		if (data.kind === "forget" && result.audience) {
			this.#scrub = true;
			this.scrub();
		}
		return result;
	}
	#forgotten(device, session) {
		return !!this.#db.prepare("SELECT 1 FROM forgotten WHERE device=? AND session=?").get(device, session);
	}
	#forget(device, session) {
		this.#db.prepare("INSERT OR IGNORE INTO forgotten VALUES (?,?)").run(device, session);
		this.#db.prepare("UPDATE updates SET data=NULL WHERE device=? AND session=? AND kind='page'").run(device, session);
	}
	#mail(device, data) {
		if (data.kind === "step") {
			this.#step(device, data);
			return;
		}
		if (data.to === device) throw new Refusal(400, "不能给本设备发信");
		if (data.kind === "handoffPolicy") {
			if (data.send || data.receive ? !this.active(data.to) : !this.known(data.to))
				throw new Refusal(403, "对方设备未登记或已撤销");
			return;
		}
		if (!this.active(data.to)) throw new Refusal(403, "收件设备未登记或已撤销");
		// 能收到主题来信的设备都由已有成员邀请，因此收件记录就是成员名单。
		if (
			data.topic &&
			originOf(data.topic) !== device &&
			!this.#db.prepare("SELECT 1 FROM updates WHERE channel='courier' AND topic=? AND recipient=?").get(data.topic, device)
		)
			throw new Refusal(403, "设备未加入该主题");
		requireHandoff(this.#db, { sender: device, recipient: data.to, permit: data.permit, topic: data.topic });
	}
	#step(device, { letter, parent, action, to, point }) {
		const slash = letter.indexOf("/");
		const sender = letter.slice(0, slash);
		const original = this.#db
			.prepare(
				"SELECT kind,recipient,data FROM updates WHERE channel='courier' AND device=? AND key=? AND kind NOT IN ('step','handoffPolicy')",
			)
			.get(sender, letter.slice(slash + 1));
		// 信件不存在与无权访问的结果相同，不向第三方透露信件是否存在。
		if (!original || (device !== sender && device !== original.recipient)) throw new Refusal(403, "找不到原信或无权处理");
		const sending = device === sender;
		if (sending !== (action === "release" || action === "cancel") || to !== (sending ? original.recipient : sender))
			throw new Refusal(403, "当前设备不能执行该步骤");
		if (action !== "received" && !this.active(to)) throw new Refusal(403, "对方设备已撤销");
		const done = new Map(
			this.#db
				.prepare("SELECT action,device,key FROM updates WHERE channel='courier' AND letter=?")
				.all(letter)
				.map((step) => [step.action, `${step.device}/${step.key}`]),
		);
		const handoff = original.kind === "handoff";
		const ready = done.get("ready");
		const release = done.get("release");
		const open = !["reply", "decline", "take", "return", "cancel"].some((end) => done.has(end));
		const allowed = {
			received: !done.has("received"),
			reply: open && !handoff,
			decline: open && !ready,
			ready: open && handoff && !ready,
			release: open && ready && !release,
			take: open && release,
			return: open && release,
			cancel: open && handoff && !release,
		};
		const expected = action === "release" ? ready : action === "take" || action === "return" ? release : letter;
		if (!allowed[action] || parent !== expected) throw new Refusal(409, "信件状态已变化，不能执行该步骤");
		// 退回、拒绝和取消不核对授权，撤权后仍可结束交接。
		if (!handoff || !["ready", "release", "take"].includes(action)) return;
		const { permit, topic } = JSON.parse(original.data);
		if (action === "take" && Boolean(permit) !== Boolean(point)) throw new Refusal(400, "接手步骤与原信的交接方式不符");
		requireHandoff(this.#db, { sender, recipient: original.recipient, permit, topic, letter, action });
	}

	/**
	 * @param {string} device @param {Channel} channel @param {number} after @param {Checkpoint} checkpoint
	 * @param {number} [continuity] 客户端声明支持自动交接和接续关系时，为它按新协议处理到的位置。
	 */
	changes(device, channel, after, checkpoint, continuity) {
		if (after > checkpoint.seq) throw new Refusal(400, "同步游标超出已知水位");
		return transaction(this.#db, "BEGIN", () => {
			this.#verify(checkpoint);
			const last = Number(this.#db.prepare("SELECT max(seq) AS last FROM updates").get().last ?? 0);
			const page = (items, through, more) => ({ items, through, anchor: this.#anchor(through), more });
			const rows = this.#db
				.prepare(
					`SELECT seq,device,key,data FROM updates AS u WHERE channel=? AND seq>? AND data IS NOT NULL
     AND (channel IN ('chronicle','retention') OR device=? OR recipient=?)${continuity === undefined ? ` AND ${withoutContinuity}` : ""} ORDER BY seq`,
				)
				.iterate(channel, after, device, device);
			const items = [];
			let bytes = 0;
			for (const row of rows) {
				bytes += Buffer.byteLength(row.data);
				if (items.length && (items.length >= pageItems || bytes > pageBytes)) return page(items, items.at(-1).seq, true);
				items.push(stored(row));
			}
			const links = channel === "chronicle" && continuity !== undefined ? continuationsOf(this.#db, device, continuity) : undefined;
			return { ...page(items, last, false), ...(links ? { links } : {}) };
		});
	}
	/**
	 * 截断 WAL，清除其中残留的禁录正文。其他连接正在读取时无法截断，由服务定时重试。
	 */
	scrub() {
		if (!this.#scrub) return;
		this.#db.exec("PRAGMA busy_timeout=0");
		try {
			this.#scrub = this.#db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy !== 0;
		} catch {
			// 禁录已提交，清理失败不影响结果。
		} finally {
			this.#db.exec("PRAGMA busy_timeout=3000");
		}
	}
	close() {
		if (this.#db.isOpen) this.#db.close();
	}
}

/** @param {string} dir @returns {import("../../packages/core/homes.ts").BackupSnapshot} */
export function readSnapshot(dir) {
	if (!existsSync(file(dir))) throw new Error("找不到 Homes 数据库");
	const db = new DatabaseSync(file(dir), { readOnly: true, timeout: 3000 });
	try {
		return transaction(db, "BEGIN", () => {
			const found = db.prepare("PRAGMA user_version").get().user_version;
			if (found === retentionVersion) return readRetentionSnapshot(db);
			if (found !== version) throw new Error("数据库版本不受支持");
			const read = (channel) =>
				db
					.prepare("SELECT seq,device,key,data FROM updates WHERE channel=? AND data IS NOT NULL ORDER BY seq")
					.all(channel)
					.map(stored);
			const tasks = read("tasks");
			return {
				chronicle: read("chronicle"),
				courier: read("courier"),
				...(tasks.length ? { tasks } : {}),
			};
		});
	} finally {
		db.close();
	}
}
