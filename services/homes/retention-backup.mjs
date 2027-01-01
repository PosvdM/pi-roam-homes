import { BackupSafetyError } from "./backup-errors.mjs";
import {
	CUTOVER_DEVICE,
	CUTOVER_KEY,
	chronicleEntityHash,
	courierEntityHash,
	cutoverHash,
	SHORT_HEX,
	taskEventEntityHash,
	updateHash,
} from "./backup-lineage.mjs";

/** 已切换到永久收录备份的数据库版本。旧版服务和备份脚本只接受 2，因此会拒绝打开。 */
export const retentionVersion = 3;
const anchorPattern = /^[0-9a-f]{32}$/;
const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function need(ok, problem) {
	if (!ok)
		throw new BackupSafetyError(
			`Homes 数据库的永久收录记录无效（${problem}），已中止备份。请勿修改数据库，先用切换后的离线副本核对。`,
			"INVALID_CUTOVER",
		);
}
function parse(text) {
	try {
		return JSON.parse(text);
	} catch {
		need(false, "记录不是 JSON");
	}
}

/** 事件的来源标识，只用索引列，不读取正文。 */
function entityOf({ channel, kind, device, key, session, letter, anchor }) {
	const id = `${device}/${key}`;
	switch (channel) {
		case "chronicle":
			need((kind === "page" || kind === "forget") && session, "对话记录格式错误");
			return chronicleEntityHash(device, session);
		case "retention":
			return chronicleEntityHash(device, session);
		case "courier":
			return courierEntityHash(id);
		case "tasks":
			return taskEventEntityHash(kind, id, letter);
		case "cutover":
			return cutoverHash(anchor);
		default:
			return need(false, "频道未知");
	}
}

const columns = "seq,anchor,channel,device,key,kind,session,letter,data IS NOT NULL AS filled";

/**
 * 序号不超过 limit 的全部事件，不含正文。limit 省略时返回全部。
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function readEvents(db, limit = Number.MAX_SAFE_INTEGER) {
	return db
		.prepare(`SELECT ${columns} FROM updates WHERE seq<=? ORDER BY seq`)
		.all(limit)
		.map((row) => ({ ...row, e: entityOf(row), u: updateHash(row.channel, `${row.device}/${row.key}`) }));
}

/** 切换事件必须有且只有一条，内容与切换前的历史相符。 */
function findCutover(db, events) {
	const rows = events.filter(({ channel, device }) => channel === "cutover" || device === CUTOVER_DEVICE);
	need(rows.length === 1, "切换事件缺失或重复");
	const [row] = rows;
	need(row.channel === "cutover" && row.kind === "cutover" && row.device === CUTOVER_DEVICE && row.key === CUTOVER_KEY, "切换事件");
	need(row.session === null && row.filled && anchorPattern.test(row.anchor), "切换事件");
	const text = db.prepare("SELECT data FROM updates WHERE seq=?").get(row.seq).data;
	const data = parse(text);
	need(data && typeof data === "object", "切换事件");
	const { freeze, tip } = data;
	need(Number.isSafeInteger(freeze) && freeze >= 0 && freeze < row.seq, "切换序号");
	need(freeze === 0 ? tip === null : SHORT_HEX.test(tip?.e) && SHORT_HEX.test(tip?.u), "切换前的历史");
	need(text === cutoverData(freeze, tip), "切换事件");
	if (tip) {
		const event = events.find(({ seq }) => seq === freeze);
		need(event?.e === tip.e && event.u === tip.u, "切换前的历史");
	}
	return { row, data: { kind: "cutover", freeze, tip }, cutover: { id: row.e, seq: row.seq, freeze, tip } };
}
export function cutoverData(freeze, tip) {
	return JSON.stringify({ kind: "cutover", freeze, tip: tip && { e: tip.e, u: tip.u } });
}

/**
 * 读取已切换的库。对话只含已永久收录的会话，以及切换前已经备份过的页。其余对话只给出不含正文的事件标识。
 * 须在调用方的读取事务内调用，保证各次查询来自同一时刻。
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {import("../../packages/core/homes.ts").BackupSnapshot & {retention: import("../../packages/core/retention-backup.ts").BackupRetention}}
 */
export function readRetentionSnapshot(db) {
	if (!db.isTransaction) throw new Error("读取备份快照须在事务内进行");
	need(db.prepare("PRAGMA user_version").get().user_version === retentionVersion, "数据库版本");
	const rows = readEvents(db);
	const { row: marker, data: markerData, cutover } = findCutover(db, rows);
	const bodyOf = db.prepare("SELECT data FROM updates WHERE seq=?");

	const forgotten = new Set(rows.filter(({ channel, kind }) => channel === "chronicle" && kind === "forget").map(({ e }) => e));
	for (const { device, session } of db.prepare("SELECT device,session FROM forgotten").all())
		forgotten.add(chronicleEntityHash(device, session));
	const permanent = new Set();
	for (const row of rows) {
		if (row.channel !== "retention") continue;
		const { seq, kind, key, session, e } = row;
		need(seq > cutover.seq && kind === "permanent" && sessionPattern.test(session) && key === `p-${session}`, "永久收录事件");
		need(bodyOf.get(seq).data === JSON.stringify({ kind: "permanent", session }), "永久收录事件");
		if (!forgotten.has(e)) permanent.add(e);
	}

	const stored = ({ seq, device, key }, data) => ({ key, data, id: `${device}/${key}`, device, seq });
	/** @type {{chronicle:any[],courier:any[],tasks:any[]}} */
	const bodies = { chronicle: [stored(marker, markerData)], courier: [], tasks: [] };
	const events = rows.map((row) => {
		const { seq, e, u, channel, kind, filled } = row;
		const event = (kind) => ({ seq, e, u, kind });
		const page = channel === "chronicle" && kind === "page";
		need(filled || page, "记录缺少内容");
		if (!Object.hasOwn(bodies, channel) || kind === "forget" || !filled || (page && forgotten.has(e))) return event("mark");
		if (page && seq > cutover.freeze && !permanent.has(e)) return event("active");
		const data = parse(bodyOf.get(seq).data);
		need(data?.kind === kind && (!page || data.session === row.session), "记录内容与索引不符");
		bodies[channel].push(stored(row, data));
		return event("body");
	});
	const { chronicle, courier, tasks } = bodies;
	return {
		chronicle,
		courier,
		...(tasks.length ? { tasks } : {}),
		retention: { v: 1, cutover, permanent: [...permanent], forgotten: [...forgotten], events },
	};
}
