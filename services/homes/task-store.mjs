import { Refusal } from "./protocol.mjs";
import {
	maxTaskExpiresMs,
	maxTaskRounds,
	taskClockSkewMs,
	taskContinueReportKinds,
	taskFinalReportKinds,
	taskTerminalReportKinds,
} from "./task-protocol.mjs";

/**
 * 为 tasks 通道补建局部索引。保持数据库 user_version 不变，兼容既有库和只读快照。
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function ensureTaskIndexes(db) {
	db.exec(`CREATE INDEX IF NOT EXISTS task_policy ON updates(device,recipient,seq) WHERE channel='tasks' AND kind='policy';
CREATE INDEX IF NOT EXISTS task_kind ON updates(letter,kind,seq) WHERE channel='tasks' AND letter IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_request ON updates(letter,action,kind) WHERE channel='tasks' AND action IS NOT NULL;`);
}

/** @param {string} id @returns {[string, string]} */
function splitId(id) {
	const slash = id.indexOf("/");
	return [id.slice(0, slash), id.slice(slash + 1)];
}

/**
 * 读取一对设备间按服务端 seq 排序的最新策略事件。
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} from
 * @param {string} to
 */
function latestPolicy(db, from, to) {
	const row = db
		.prepare(
			"SELECT device,key,data FROM updates WHERE channel='tasks' AND kind='policy' AND device=? AND recipient=? ORDER BY seq DESC LIMIT 1",
		)
		.get(from, to);
	if (!row) return undefined;
	const parsed = JSON.parse(String(row.data));
	return { id: `${row.device}/${row.key}`, send: Boolean(parsed.send), receive: Boolean(parsed.receive) };
}

/**
 * 校验派发时绑定的双方策略是否仍是各自最新策略且对应方向处于开启状态。
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} origin
 * @param {string} worker
 * @param {string} consent
 * @param {string} grant
 */
function hasCurrentPolicy(db, origin, worker, consent, grant) {
	const originPolicy = latestPolicy(db, origin, worker);
	const workerPolicy = latestPolicy(db, worker, origin);
	return Boolean(
		originPolicy &&
			workerPolicy &&
			originPolicy.id === consent &&
			originPolicy.send &&
			workerPolicy.id === grant &&
			workerPolicy.receive,
	);
}

/**
 * 校验派发与追问的时间边界：at 不得超前服务端超过 5 分钟，expires 不得晚于服务端时间 + 24h + 5min，且尚未过期。
 * @param {number} at @param {number} expires @param {number} now
 */
function checkTiming(at, expires, now) {
	if (at > now + taskClockSkewMs) throw new Refusal(400, "任务时间超前服务端超过允许范围");
	if (expires > now + maxTaskExpiresMs + taskClockSkewMs) throw new Refusal(400, "任务到期时间超出允许范围");
	if (expires <= now) throw new Refusal(409, "任务请求已过期");
}

/**
 * 在写入事务内校验 tasks 通道状态机约束。所有查询均命中局部索引，避免扫描整表。
 * @param {{
 *   db: import("node:sqlite").DatabaseSync,
 *   active: (device: string) => boolean,
 *   known: (device: string) => boolean,
 *   device: string,
 *   data: import("../../packages/core/homes.ts").TaskUpdate,
 *   now?: number,
 * }} args
 */
export function validateTaskUpdate({ db, active, known, device, data, now = Date.now() }) {
	if (data.to === device) throw new Refusal(400, "不能给本设备发送任务事件");

	if (data.kind === "policy") {
		if (data.send || data.receive) {
			if (!active(data.to)) throw new Refusal(403, "对方设备未登记或已撤销");
		} else if (!known(data.to)) {
			throw new Refusal(403, "对方设备未登记");
		}
		return;
	}

	if (data.kind === "dispatch") {
		if (!active(data.to)) throw new Refusal(403, "收件设备未登记或已撤销");
		if (!hasCurrentPolicy(db, device, data.to, data.consent, data.grant)) throw new Refusal(403, "双方任务策略未开启或已变更");
		checkTiming(data.at, data.expires, now);
		return;
	}

	const [origin, taskKey] = splitId(data.task);
	const taskRow = db
		.prepare("SELECT device,key,recipient,data FROM updates WHERE channel='tasks' AND device=? AND key=? AND kind='dispatch'")
		.get(origin, taskKey);
	// 任务不存在与无权访问返回相同错误，不向非参与者暴露任务存在性。
	if (!taskRow || (device !== taskRow.device && device !== taskRow.recipient)) throw new Refusal(403, "找不到任务或无权处理");

	const worker = String(taskRow.recipient);
	const dispatchData = JSON.parse(String(taskRow.data));
	const latestFollowup = db
		.prepare("SELECT device,key,data FROM updates WHERE channel='tasks' AND letter=? AND kind='followup' ORDER BY seq DESC LIMIT 1")
		.get(data.task);
	const latestReq = latestFollowup
		? { id: `${latestFollowup.device}/${latestFollowup.key}`, expires: Number(JSON.parse(String(latestFollowup.data)).expires) }
		: { id: data.task, expires: Number(dispatchData.expires) };

	const reports = db
		.prepare("SELECT kind,device,key FROM updates WHERE channel='tasks' AND letter=? AND action=? AND kind<>'followup'")
		.all(data.task, latestReq.id);
	let hasRunning = false;
	/** @type {{ kind: string, id: string } | undefined} */
	let finalReport;
	for (const report of reports) {
		const kind = String(report.kind);
		if (kind === "running") hasRunning = true;
		else if (taskFinalReportKinds.has(kind)) finalReport = { kind, id: `${report.device}/${report.key}` };
	}
	const stopped = Boolean(
		db.prepare("SELECT 1 FROM updates WHERE channel='tasks' AND letter=? AND kind='stop' LIMIT 1").get(data.task),
	);

	if (data.kind === "stop") {
		if (device !== origin || data.to !== worker) throw new Refusal(403, "当前设备不能停止该任务");
		if (stopped) throw new Refusal(409, "任务已停止");
		if (finalReport && taskTerminalReportKinds.has(finalReport.kind)) throw new Refusal(409, "任务已结束，不能再停止");
		return;
	}

	if (data.kind === "followup") {
		if (device !== origin || data.to !== worker) throw new Refusal(403, "当前设备不能追问该任务");
		if (!active(worker)) throw new Refusal(403, "收件设备未登记或已撤销");
		if (!hasCurrentPolicy(db, origin, worker, dispatchData.consent, dispatchData.grant))
			throw new Refusal(403, "双方任务策略未开启或已变更");
		checkTiming(data.at, data.expires, now);
		if (stopped) throw new Refusal(409, "任务已停止，不能继续追问");
		if (!finalReport) throw new Refusal(409, "上一轮任务尚未结束，不能追问");
		if (!taskContinueReportKinds.has(finalReport.kind)) throw new Refusal(409, "任务已结束，不能继续追问");
		if (data.after !== finalReport.id) throw new Refusal(409, "追问必须承接最新一轮结果或问题");
		const followups = Number(
			db.prepare("SELECT count(*) AS total FROM updates WHERE channel='tasks' AND letter=? AND kind='followup'").get(data.task)
				.total,
		);
		if (followups >= maxTaskRounds - 1) throw new Refusal(409, "任务已达到最多 4 轮上限，不能继续追问");
		return;
	}

	// 其余类型均为执行端回报（running / result / question / failed / stopped / refused）。
	if (device !== worker || data.to !== origin) throw new Refusal(403, "当前设备不能回报该任务");
	if (data.request !== latestReq.id) throw new Refusal(409, "回报的请求编号不是当前轮次");
	if (finalReport) throw new Refusal(409, "该轮任务已有最终回报");
	if (data.kind === "running" && hasRunning) throw new Refusal(409, "该轮任务已回报运行中");

	// 停用、撤销、停止或过期后仅允许收尾回报 stopped 或 refused，不再允许产出新的执行状态或内容。
	if (data.kind === "stopped" || data.kind === "refused") return;

	if (stopped) throw new Refusal(409, "任务已停止，不能继续产出内容");
	if (!active(origin)) throw new Refusal(403, "发起设备已撤销");
	if (!hasCurrentPolicy(db, origin, worker, dispatchData.consent, dispatchData.grant))
		throw new Refusal(403, "双方任务策略未开启或已变更");
	// 失效的 dispatch/followup 不得开工；已回报 running 的延迟回报不因超过 expires 被拒。
	if (!hasRunning && latestReq.expires <= now) throw new Refusal(409, "任务请求已过期，不能继续执行");
}
