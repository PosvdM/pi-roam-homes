import { createHash } from "node:crypto";
import { BackupSafetyError } from "./backup-errors.mjs";

/** @typedef {import("../../packages/core/retention-backup.ts").BackupRetention} BackupRetention */

export const SHORT_HEX = /^[0-9a-f]{16}$/;
/** 不是合法的设备名，不会与已登记的设备冲突。 */
export const CUTOVER_DEVICE = "@server";
export const CUTOVER_KEY = "v1";
export const CUTOVER_ID = `${CUTOVER_DEVICE}/${CUTOVER_KEY}`;

export function compareText(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}
export function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}
const short = (...parts) => sha256Hex(parts.join("\0")).slice(0, 16);

// 这些哈希已写入现有备份。修改算法会使已有仓库无法通过来源校验。
export const chronicleEntityHash = (device, session) => short("chronicle", device, session);
export const topicEntityHash = (topic) => short("topic", topic);
export const courierEntityHash = (id) => short("courier", id);
export const taskEntityHash = (taskId) => short("task", taskId);
export const updateHash = (channel, id) => short("update", channel, id);
export const cutoverHash = (anchor) => short("cutover", anchor);
export function taskEventEntityHash(kind, id, task) {
	if (kind === "policy") return short("task-policy", id);
	if (kind === "dispatch") return taskEntityHash(id);
	return typeof task === "string" && task ? taskEntityHash(task) : short("task-update", id);
}

/** 取最早与最晚各最多 4 个实体哈希作为不透明锚点：既锚定库起点，也锚定前沿，用来识别回滚和分叉。 */
export function anchorsOf(events) {
	const stats = new Map();
	for (const { entity, seq } of events) {
		const stat = stats.get(entity);
		if (!stat) stats.set(entity, { entity, firstSeq: seq, lastSeq: seq });
		else if (seq > stat.lastSeq) stat.lastSeq = seq;
	}
	const list = [...stats.values()];
	const earliest = [...list].sort((a, b) => a.firstSeq - b.firstSeq || compareText(a.entity, b.entity)).slice(0, 4);
	const latest = [...list].sort((a, b) => b.lastSeq - a.lastSeq || compareText(b.entity, a.entity)).slice(0, 4);
	return [...new Set([...earliest, ...latest].map(({ entity }) => entity))].sort(compareText);
}

/** 全部事件的顺序摘要。锚点和末尾事件都相同的分叉也能识别。 */
export function historyHash(events) {
	return short("history", events.map(({ seq, e, u }) => `${seq}:${e}:${u}`).join("\n"));
}

function need(ok, problem) {
	if (!ok)
		throw new BackupSafetyError(
			`备份快照不完整（${problem}），已中止。请使用同一版本的读取和渲染程序，并原样传递整个快照。`,
			"INVALID_RETENTION",
		);
}
const isTip = (value) => SHORT_HEX.test(value?.e) && SHORT_HEX.test(value?.u);
const hashList = (value) => {
	need(Array.isArray(value) && value.every((item) => SHORT_HEX.test(item)), "会话状态格式错误");
	const set = new Set(value);
	need(set.size === value.length, "会话状态重复");
	return set;
};

/** 快照中的正文与事件列表逐条对应，缺少、多出或不应导出的内容都会中止。 */
function checkBodies(snapshot, bodies, allowed) {
	const pending = new Map(bodies.map((event) => [event.seq, event]));
	const match = (update, entity, channel) => {
		const event = pending.get(update.seq);
		need(event?.e === entity && event.u === updateHash(channel, update.id), "正文与事件记录不符");
		pending.delete(update.seq);
	};
	for (const name of ["chronicle", "courier"]) need(Array.isArray(snapshot[name]), "缺少频道");
	need(snapshot.tasks === undefined || Array.isArray(snapshot.tasks), "任务频道格式错误");
	const updates = [...snapshot.chronicle, ...snapshot.courier, ...(snapshot.tasks ?? [])];
	need(
		updates.every((update) => typeof update?.id === "string" && typeof update.device === "string" && update.data),
		"正文格式错误",
	);
	let markers = 0;
	for (const update of snapshot.chronicle) {
		if (update.id === CUTOVER_ID) {
			markers++;
			continue;
		}
		need(update.data.kind === "page", "对话频道含有其他记录");
		const entity = chronicleEntityHash(update.device, update.data.session);
		need(allowed(entity, update.seq), "含有不应导出的对话");
		match(update, entity, "chronicle");
	}
	need(markers === 1, "缺少切换标记");
	for (const update of snapshot.courier) match(update, courierEntityHash(update.id), "courier");
	for (const update of snapshot.tasks ?? [])
		match(update, taskEventEntityHash(update.data.kind, update.id, update.data.task), "tasks");
	need(pending.size === 0, "缺少正文");
}

/**
 * 校验切换后的快照并返回其中的 retention。未切换的库没有此字段，返回 undefined。
 * 切换后的快照在 chronicle 中另有一条切换标记，中途丢掉 retention 时据此中止，不会当作旧快照处理。
 * @returns {BackupRetention | undefined}
 */
export function checkRetention(snapshot) {
	const { retention } = snapshot;
	if (retention === undefined) {
		const marked = Array.isArray(snapshot.chronicle) && snapshot.chronicle.some((update) => update?.device === CUTOVER_DEVICE);
		need(!marked, "缺少永久收录信息");
		return;
	}
	need(retention?.v === 1 && retention.cutover && Array.isArray(retention.events), "永久收录信息格式错误");
	const { cutover, events } = retention;
	const { seq, freeze, tip, id } = cutover;
	need(SHORT_HEX.test(id) && Number.isSafeInteger(seq) && Number.isSafeInteger(freeze), "切换信息格式错误");
	need(freeze >= 0 && freeze < seq && (freeze ? isTip(tip) : tip === null), "切换信息格式错误");
	const permanent = hashList(retention.permanent);
	const forgotten = hashList(retention.forgotten);
	need(
		[...permanent].every((entity) => !forgotten.has(entity)),
		"会话状态冲突",
	);
	const allowed = (entity, at) => !forgotten.has(entity) && (at <= freeze || permanent.has(entity));
	let last = 0;
	for (const event of events) {
		need(Number.isSafeInteger(event?.seq) && event.seq > last && isTip(event), "事件记录格式错误");
		last = event.seq;
		if (event.kind === "active") need(!forgotten.has(event.e) && !allowed(event.e, event.seq), "会话状态不符");
		else need(event.kind === "body" || event.kind === "mark", "事件记录格式错误");
	}
	const at = new Map(events.map((event) => [event.seq, event]));
	need(at.get(seq)?.e === id && at.get(seq)?.u === updateHash("cutover", CUTOVER_ID), "缺少切换事件");
	if (tip) need(at.get(freeze)?.e === tip.e && at.get(freeze)?.u === tip.u, "切换前的历史不符");
	checkBodies(
		snapshot,
		events.filter(({ kind }) => kind === "body"),
		allowed,
	);
	return retention;
}
