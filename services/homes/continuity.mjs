import { randomBytes, randomUUID } from "node:crypto";
import { Refusal } from "./protocol.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {import("../../packages/core/homes.ts").Continuation} Continuation */
/** @typedef {import("../../packages/core/homes.ts").HandoffPermit} HandoffPermit */

const maxLinks = 500;
const maxLinkBytes = 256 * 1024;

/**
 * 补建局部索引和设备登记版本。与任务索引相同，不改变数据库的 user_version，须在写入事务内调用。
 *
 * 登记版本是随机值，与令牌无关，可以发给客户端。它由触发器维护，旧版程序撤销或登记设备时同样会更换。
 * @param {DatabaseSync} db
 */
export function ensureContinuity(db) {
	db.exec(`CREATE INDEX IF NOT EXISTS handoff_policy ON updates(device,recipient,seq) WHERE channel='courier' AND kind='handoffPolicy';
CREATE INDEX IF NOT EXISTS handoff_take ON updates(seq) WHERE channel='courier' AND action='take';
CREATE TABLE IF NOT EXISTS registrations(device TEXT PRIMARY KEY,version TEXT NOT NULL) STRICT;
INSERT OR IGNORE INTO registrations SELECT name,lower(hex(randomblob(16))) FROM devices;
CREATE TRIGGER IF NOT EXISTS registration_added AFTER INSERT ON devices BEGIN
 INSERT OR REPLACE INTO registrations VALUES(NEW.name,lower(hex(randomblob(16))));
END;
CREATE TRIGGER IF NOT EXISTS registration_changed AFTER UPDATE OF token ON devices WHEN OLD.token IS NOT NEW.token BEGIN
 INSERT OR REPLACE INTO registrations VALUES(NEW.name,lower(hex(randomblob(16))));
END;`);
	closePolicies(db);
}

/** 步骤引用的原信。信件编号为 device/key，设备名不含斜杠。 */
const originalOf = (step, original) =>
	`${original}.channel='courier' AND ${original}.device=substr(${step}.letter,1,instr(${step}.letter,'/')-1) AND ${original}.key=substr(${step}.letter,instr(${step}.letter,'/')+1)`;

/**
 * 客户端未声明支持时使用的筛选条件，排除交接策略、自动交接及其全部步骤。0.3.0 客户端会把这些记录报告为格式错误。
 * 客户端升级后按自己保存的位置重新拉取，不会因此漏收。
 */
export const withoutContinuity = `(u.channel<>'courier' OR CASE u.kind
 WHEN 'handoffPolicy' THEN 0
 WHEN 'step' THEN NOT EXISTS (SELECT 1 FROM updates AS o WHERE ${originalOf("u", "o")} AND json_extract(o.data,'$.permit') IS NOT NULL)
 ELSE json_extract(u.data,'$.permit') IS NULL END)`;

/**
 * 两台设备之间授权时须绑定的登记版本。按设备名排序，与方向无关，须与 Hub.handoffRevision 一致。
 * @param {DatabaseSync} db @param {string} first @param {string} second
 */
function revisionOf(db, first, second) {
	const version = db.prepare("SELECT version FROM registrations WHERE device=?");
	return [first, second]
		.sort()
		.map((device) => version.get(device)?.version)
		.join(".");
}

/** @param {DatabaseSync} db @param {string} from @param {string} to */
function latestPolicy(db, from, to) {
	const row = db
		.prepare(
			"SELECT device,key,data FROM updates WHERE channel='courier' AND kind='handoffPolicy' AND device=? AND recipient=? ORDER BY seq DESC LIMIT 1",
		)
		.get(from, to);
	if (!row) return;
	const { send, receive, revision } = JSON.parse(String(row.data));
	if (revision !== revisionOf(db, from, to)) return;
	return { id: `${row.device}/${row.key}`, send: send === true, receive: receive === true };
}

/**
 * 授权的两个编号仍是双方各自最新的策略，且方向仍开启。编号一旦被取代就不会再次成为最新，因此失效不可恢复。
 * @param {DatabaseSync} db @param {string} sender @param {string} recipient @param {HandoffPermit} permit
 */
function permitted(db, sender, recipient, { consent, grant }) {
	const sending = latestPolicy(db, sender, recipient);
	const receiving = latestPolicy(db, recipient, sender);
	return Boolean(sending?.send && sending.id === consent && receiving?.receive && receiving.id === grant);
}

/**
 * 防止同一主题由两台设备同时接手。已有交接完成接手时，只有最近的接手方能继续转出。
 * 已 release 的交接在 take 或 return 之前一直占用主题，撤权也不例外，因为接手方可能已经开始工作。
 * 尚未 release 的自动交接在授权有效期间占用主题，失效后无法再推进，不再占用。尚未 release 的手动交接不占用主题。
 * @param {DatabaseSync} db
 * @param {{topic:string,sender:string,letter?:string,automatic:boolean}} handoff letter 是正在推进的信，提交原信时省略。
 */
function requireTopic(db, { topic, sender, letter, automatic }) {
	const handoffs = db
		.prepare("SELECT device,key,recipient,data FROM updates WHERE channel='courier' AND topic=? AND kind='handoff'")
		.all(topic)
		.map(({ device, key, recipient, data }) => ({
			id: `${device}/${key}`,
			device: String(device),
			recipient: String(recipient),
			permit: JSON.parse(String(data)).permit,
		}))
		.filter(({ id }) => id !== letter);
	// 从未使用自动交接的主题保留原有的手动规则。
	if (!automatic && !handoffs.some(({ permit }) => permit)) return;
	const stepsOf = db.prepare("SELECT seq,action,device FROM updates WHERE channel='courier' AND letter=?");
	let holder = { seq: 0, device: sender };
	for (const { id, device, recipient, permit } of handoffs) {
		const steps = new Map(stepsOf.all(id).map((step) => [step.action, step]));
		const take = steps.get("take");
		if (take) {
			if (Number(take.seq) > holder.seq) holder = { seq: Number(take.seq), device: String(take.device) };
			continue;
		}
		if (["decline", "return", "cancel"].some((action) => steps.has(action))) continue;
		if (steps.has("release") || (permit && permitted(db, device, recipient, permit)))
			throw new Refusal(409, "该主题已有进行中的交接");
	}
	if (holder.device !== sender) throw new Refusal(409, "该主题已由其他设备接手");
}

/**
 * 提交交接原信，以及推进它的 ready、release、take 时，在写入事务内核对授权和主题占用情况。
 * 手动交接的原信和 ready 不受限制，在 release 和 take 时才核对主题。
 * @param {DatabaseSync} db
 * @param {{sender:string,recipient:string,permit?:HandoffPermit,topic?:string,letter?:string,action?:string}} handoff
 */
export function requireHandoff(db, { sender, recipient, permit, topic, letter, action }) {
	if (permit && !permitted(db, sender, recipient, permit)) throw new Refusal(403, "双方的自动交接授权未开启或已变更");
	if (topic && (permit || action === "release" || action === "take"))
		requireTopic(db, { topic, sender, letter, automatic: Boolean(permit) });
}

/** 服务端代写全关策略。这是代写的唯一情形，只会收回授权。 */
function closePolicy(db, from, to) {
	const data = { kind: "handoffPolicy", at: Date.now(), to, send: false, receive: false };
	db.prepare("INSERT INTO updates(anchor,channel,device,key,kind,data,recipient) VALUES (?,'courier',?,?,'handoffPolicy',?,?)").run(
		randomBytes(16).toString("hex"),
		from,
		`revoked-${randomUUID()}`,
		JSON.stringify(data),
		to,
	);
}

/**
 * 关闭登记版本已不相符的开启策略，双方客户端据此显示实际状态。设备撤销或重新登记后，以及打开数据库时，在写入事务内调用。
 * @param {DatabaseSync} db
 */
export function closePolicies(db) {
	const rows = db
		.prepare(
			"SELECT device,recipient,data,max(seq) FROM updates WHERE channel='courier' AND kind='handoffPolicy' GROUP BY device,recipient",
		)
		.all();
	for (const { device, recipient, data } of rows) {
		const { send, receive, revision } = JSON.parse(String(data));
		const [from, to] = [String(device), String(recipient)];
		if ((send || receive) && revision !== revisionOf(db, from, to)) closePolicy(db, from, to);
	}
}

/**
 * 核对设备提交的策略是否针对双方当前的登记。全关策略不核对，撤权不受影响。
 * 不相符时关闭该方向现有的授权，避免缩小权限的请求被拒绝后仍保留较大的权限。
 * @param {DatabaseSync} db @param {string} from @param {import("../../packages/core/homes.ts").HandoffPolicy} policy
 * @returns {Refusal|undefined} 调用方须先提交事务，再抛出返回的错误。
 */
export function refusePolicy(db, from, { to, send, receive, revision }) {
	if ((!send && !receive) || revision === revisionOf(db, from, to)) return;
	const current = latestPolicy(db, from, to);
	if (current?.send || current?.receive) closePolicy(db, from, to);
	return new Refusal(403, "设备登记已变化，请重新确认自动交接授权");
}

/**
 * 请求设备参与的、已完成接手的自动交接，按接手顺序排列。数量或大小超限时只保留最近的部分。
 * 任一方会话已禁录时不返回。
 * @param {DatabaseSync} db @param {string} device
 * @param {number} since 客户端已处理到的位置。此后没有新的接手或禁录时返回 undefined，0 表示客户端没有缓存。
 * @returns {Continuation[] | undefined}
 */
export function continuationsOf(db, device, since) {
	const changed =
		since === 0 ||
		db
			.prepare(
				`SELECT 1 FROM updates WHERE channel='courier' AND action='take' AND seq>? AND (device=? OR recipient=?)
UNION ALL SELECT 1 FROM updates WHERE channel='chronicle' AND kind='forget' AND seq>? LIMIT 1`,
			)
			.get(since, device, device, since);
	if (!changed) return;
	const forgotten = db.prepare("SELECT 1 FROM forgotten WHERE device=? AND session=?");
	const rows = db
		.prepare(
			`SELECT s.letter,s.data AS step,s.device AS taker,o.device AS sender,o.data AS original FROM updates AS s JOIN updates AS o ON ${originalOf("s", "o")}
WHERE s.channel='courier' AND s.action='take' AND (s.device=? OR s.recipient=?) ORDER BY s.seq DESC`,
		)
		.iterate(device, device);
	/** @type {Continuation[]} */
	const links = [];
	let bytes = 0;
	for (const row of rows) {
		const original = JSON.parse(String(row.original));
		const { at, point } = JSON.parse(String(row.step));
		if (!original.permit || !original.point || !point) continue;
		const sender = String(row.sender);
		const taker = String(row.taker);
		if (forgotten.get(sender, original.point.session) || forgotten.get(taker, point.session)) continue;
		const link = { id: String(row.letter), at, from: { device: sender, ...original.point }, to: { device: taker, ...point } };
		bytes += Buffer.byteLength(JSON.stringify(link)) + 1;
		if (links.length >= maxLinks || bytes > maxLinkBytes) break;
		links.push(link);
	}
	return links.reverse();
}
