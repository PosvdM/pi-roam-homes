import { Refusal } from "./protocol.mjs";

const hash = /^[0-9a-f]{16}$/;
const exact = (value, names) =>
	value !== null &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	Object.keys(value).length === names.length &&
	names.every((name) => Object.hasOwn(value, name));

/**
 * 读取并校验启用永久收录时写入的切换记录。记录缺失、重复或无效时抛错，不能当作未启用处理，否则备份会失去新旧会话的分界。
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {{seq:number,freeze:number,tip:{e:string,u:string}|null}}
 */
export function readCutover(db) {
	const rows = db.prepare("SELECT seq,device,key,kind,data,session FROM updates WHERE channel='cutover' LIMIT 2").all();
	const [row] = rows;
	let data;
	try {
		data = JSON.parse(String(row?.data));
	} catch {}
	const valid =
		rows.length === 1 &&
		row.device === "@server" &&
		row.key === "v1" &&
		row.kind === "cutover" &&
		row.session === null &&
		exact(data, ["kind", "freeze", "tip"]) &&
		data.kind === "cutover" &&
		Number.isSafeInteger(data.freeze) &&
		data.freeze >= 0 &&
		data.freeze < Number(row.seq) &&
		(data.freeze === 0 ? data.tip === null : exact(data.tip, ["e", "u"]) && hash.test(data.tip.e) && hash.test(data.tip.u));
	if (!valid) throw new Error("数据库缺少有效的永久收录切换记录");
	return { seq: Number(row.seq), freeze: data.freeze, tip: data.tip };
}

/**
 * 在写入事务内调用，调用前已排除禁录的会话。永久标记可能先于归档页到达，此时返回专用错误码，客户端保留标记并在有新记录后重试。
 * @param {import("node:sqlite").DatabaseSync} db @param {string} device @param {string} session
 */
export function requireArchived(db, device, session) {
	const page = db
		.prepare(
			"SELECT 1 FROM updates WHERE device=? AND session=? AND channel='chronicle' AND kind='page' AND data IS NOT NULL LIMIT 1",
		)
		.get(device, session);
	if (!page) throw new Refusal(409, "会话尚无已确认的归档", "page_missing");
}
