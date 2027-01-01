import { checkDevice } from "../../packages/core/device.ts";

export const maxTaskTitle = 80;
export const maxTaskText = 24_000;
export const maxTaskExpiresMs = 24 * 60 * 60 * 1000;
export const maxTaskRounds = 4;
export const taskClockSkewMs = 5 * 60 * 1000;

export const taskContinueReportKinds = new Set(["result", "question"]);
export const taskTerminalReportKinds = new Set(["failed", "stopped", "refused"]);
export const taskFinalReportKinds = new Set([...taskContinueReportKinds, ...taskTerminalReportKinds]);
export const taskReportKinds = new Set(["running", ...taskFinalReportKinds]);

/**
 * 校验并按固定字段顺序重建跨设备任务事件，保证幂等重试时可直接比较序列化结果。
 * @param {unknown} input
 * @param {{
 *   Refusal: new (status: number, message: string, code?: string) => Error,
 *   need: (ok: unknown, message: string) => void,
 *   fields: (value: unknown, required: string[], optional?: string[]) => Record<string, any>,
 *   text: (value: unknown, max: number, message: string) => string,
 *   time: (value: unknown) => number,
 *   idPattern: RegExp,
 * }} helpers
 * @returns {import("../../packages/core/homes.ts").TaskUpdate}
 */
export function parseTask(input, { Refusal, need, fields, text, time, idPattern }) {
	need(input !== null && typeof input === "object" && !Array.isArray(input), "内容应为 JSON 对象");
	const kind = /** @type {Record<string, unknown>} */ (input).kind;
	const recipient = (value) => {
		try {
			checkDevice(value);
		} catch {
			throw new Refusal(400, "收件设备名格式错误");
		}
		return /** @type {string} */ (value);
	};
	const ref = (value, message) => {
		need(typeof value === "string" && idPattern.test(value), message);
		return /** @type {string} */ (value);
	};

	if (kind === "policy") {
		const value = fields(input, ["kind", "to", "at", "send", "receive"]);
		const to = recipient(value.to);
		const at = time(value.at);
		need(typeof value.send === "boolean" && typeof value.receive === "boolean", "策略开关必须为布尔值");
		return { kind: "policy", to, at, send: value.send, receive: value.receive };
	}

	if (kind === "dispatch") {
		const value = fields(input, ["kind", "to", "at", "grant", "consent", "title", "text", "expires"]);
		const to = recipient(value.to);
		const at = time(value.at);
		const expires = time(value.expires);
		need(expires > at && expires <= at + maxTaskExpiresMs, "任务到期时间超出允许范围");
		return {
			kind: "dispatch",
			to,
			at,
			grant: ref(value.grant, "授权策略编号格式错误"),
			consent: ref(value.consent, "同意策略编号格式错误"),
			title: text(value.title, maxTaskTitle, "任务标题为空或过长"),
			text: text(value.text, maxTaskText, "任务正文为空或过长"),
			expires,
		};
	}

	if (kind === "followup") {
		const value = fields(input, ["kind", "to", "at", "task", "after", "text", "expires"]);
		const to = recipient(value.to);
		const at = time(value.at);
		const expires = time(value.expires);
		need(expires > at && expires <= at + maxTaskExpiresMs, "追问到期时间超出允许范围");
		return {
			kind: "followup",
			to,
			at,
			task: ref(value.task, "任务编号格式错误"),
			after: ref(value.after, "上一轮事件编号格式错误"),
			text: text(value.text, maxTaskText, "追问正文为空或过长"),
			expires,
		};
	}

	if (kind === "stop") {
		const value = fields(input, ["kind", "to", "at", "task"]);
		return {
			kind: "stop",
			to: recipient(value.to),
			at: time(value.at),
			task: ref(value.task, "任务编号格式错误"),
		};
	}

	if (typeof kind === "string" && taskReportKinds.has(kind)) {
		const value = fields(input, ["kind", "to", "at", "task", "request", "text"]);
		const to = recipient(value.to);
		const at = time(value.at);
		const task = ref(value.task, "任务编号格式错误");
		const request = ref(value.request, "请求事件编号格式错误");
		if (kind === "running") need(value.text === "", "运行中报告的正文必须为空");
		else text(value.text, maxTaskText, "任务报告正文为空或过长");
		return {
			kind: /** @type {"running"|"result"|"question"|"failed"|"stopped"|"refused"} */ (kind),
			to,
			at,
			task,
			request,
			text: value.text,
		};
	}

	throw new Refusal(400, "任务事件类型错误");
}
