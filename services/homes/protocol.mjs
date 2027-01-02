import { checkDevice } from "../../packages/core/device.ts";
import { archiveTime } from "../../packages/core/homes.ts";
import { isPermanent } from "../../packages/core/retention-wire.ts";
import { parseTask } from "./task-protocol.mjs";

export const maxBody = 512 * 1024;
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const sessionPattern = new RegExp(`^${uuid}$`);
const topicPattern = new RegExp(`^([a-z0-9][a-z0-9_-]{0,39})/${uuid}$`);
const idPattern = /^[a-z0-9][a-z0-9_-]{0,39}\/[A-Za-z0-9_-]{1,64}$/;
const revisionPattern = /^[a-f0-9]{32}\.[a-f0-9]{32}$/;
const actions = new Set(["received", "reply", "decline", "ready", "release", "take", "return", "cancel"]);

const codes = {
	400: "invalid",
	401: "unauthorized",
	403: "forbidden",
	404: "missing",
	405: "method",
	409: "conflict",
	429: "busy",
};

/**
 * 可以直接返回给客户端的错误。message 不得包含消息正文、题名或凭据。
 * 客户端需要专门处理的错误另传 code，响应中只有该错误码。
 */
export class Refusal extends Error {
	/** @param {number} status @param {string} message @param {string} [code] */
	constructor(status, message, code) {
		super(message);
		this.status = status;
		/** @type {{error:string,message?:string}} */
		this.body = code ? { error: code } : { error: codes[status] ?? "unavailable", message };
	}
}
/** @returns {asserts ok} */
function need(ok, message) {
	if (!ok) throw new Refusal(400, message);
}

/** 拒绝多余字段，防止客户端自行填写 device、seq 等身份信息。 */
function fields(value, required, optional = []) {
	need(value !== null && typeof value === "object" && !Array.isArray(value), "内容应为 JSON 对象");
	need(
		Object.keys(value).every((name) => required.includes(name) || optional.includes(name)),
		"内容含有不支持的字段",
	);
	need(
		required.every((name) => Object.hasOwn(value, name)),
		"内容缺少必填字段",
	);
	return value;
}
function text(value, max, message) {
	need(typeof value === "string" && value.length <= max && value.trim(), message);
	return value;
}
/** 备份按北京时间分目录，超出可表示范围的时间会使整次备份失败，因此在入库前拒绝。 */
function time(value) {
	try {
		archiveTime(value);
	} catch {
		throw new Refusal(400, "时间超出支持范围");
	}
	return value;
}

/** 对话编号和其中的条目位置。 */
function parseBranch({ conversation, entry }) {
	need(Number.isSafeInteger(entry) && entry >= 0, "对话位置格式错误");
	return { conversation: text(conversation, 100, "对话编号格式错误"), entry };
}
function parsePoint(input) {
	const value = fields(input, ["session", "conversation", "entry"]);
	need(typeof value.session === "string" && sessionPattern.test(value.session), "会话 ID 格式错误");
	need(value.entry !== 0, "对话位置格式错误");
	return { session: value.session, ...parseBranch(value) };
}

function parseArchive(input) {
	if (input?.kind === "forget") {
		const { session } = fields(input, ["kind", "session"]);
		need(typeof session === "string" && sessionPattern.test(session), "会话 ID 格式错误");
		return { kind: "forget", session };
	}
	const { kind, session, conversation, parent, title, messages } = fields(
		input,
		["kind", "session", "conversation", "messages"],
		["parent", "title"],
	);
	need(kind === "page", "归档类型错误");
	need(typeof session === "string" && sessionPattern.test(session), "会话 ID 格式错误");
	need(title === undefined || typeof title === "string", "会话题名格式错误");
	const named = title?.replace(/[\p{Cc}\s]+/gu, " ").trim();
	need(named === undefined || (named.length >= 1 && named.length <= 1000), "会话题名为空或过长");
	const branch = parent === undefined ? undefined : parseBranch(fields(parent, ["conversation", "entry"]));
	need(branch?.conversation !== conversation, "父对话不能是对话自身");
	need(Array.isArray(messages) && messages.length >= 1 && messages.length <= 64, "每批应有 1 至 64 条消息");
	return {
		kind,
		session,
		conversation: text(conversation, 100, "对话编号格式错误"),
		...(branch ? { parent: branch } : {}),
		...(named === undefined ? {} : { title: named }),
		messages: messages.map((message) => {
			const { entry, at, role, text } = fields(message, ["entry", "at", "role", "text"]);
			need(Number.isSafeInteger(entry) && entry > 0, "消息编号格式错误");
			need(role === "user" || role === "assistant", "消息角色错误");
			need(typeof text === "string" && text.length >= 1 && text.length <= 131072, "消息正文为空或过长");
			return { entry, at: time(at), role, text };
		}),
	};
}

function parseChecklist(input) {
	const names = ["authorization", "progress", "revision", "changes", "files"];
	const value = fields(input, names);
	return Object.fromEntries(names.map((name) => [name, text(value[name], 512, "交接核对项为空或过长")]));
}

function parsePermit(input) {
	const { consent, grant } = fields(input, ["consent", "grant"]);
	need(
		[consent, grant].every((id) => typeof id === "string" && idPattern.test(id)),
		"授权策略编号格式错误",
	);
	return { consent, grant };
}

function parseMail(input) {
	const step = input?.kind === "step";
	const policy = input?.kind === "handoffPolicy";
	const value = policy
		? fields(input, ["kind", "at", "to", "send", "receive"], ["revision"])
		: step
			? fields(input, ["kind", "at", "to", "text", "letter", "parent", "action"], ["checklist", "point"])
			: fields(input, ["kind", "at", "to", "text"], ["checklist", "topic", "title", "permit", "point"]);
	try {
		checkDevice(value.to);
	} catch {
		throw new Refusal(400, "收件设备名格式错误");
	}
	if (policy) {
		const { send, receive, revision } = value;
		need(typeof send === "boolean" && typeof receive === "boolean", "策略开关必须为布尔值");
		need(revision === undefined || (typeof revision === "string" && revisionPattern.test(revision)), "登记版本格式错误");
		return {
			kind: "handoffPolicy",
			at: time(value.at),
			to: value.to,
			send,
			receive,
			...(revision === undefined ? {} : { revision }),
		};
	}
	const common = { kind: value.kind, at: time(value.at), to: value.to };
	const checklist = value.checklist === undefined ? {} : { checklist: parseChecklist(value.checklist) };
	if (step) {
		const { letter, parent, action } = value;
		need(actions.has(action), "步骤类型错误");
		need(
			[letter, parent].every((id) => typeof id === "string" && idPattern.test(id)),
			"信件编号格式错误",
		);
		need(!["ready", "release", "take"].includes(action) || value.checklist, "交接步骤缺少核对项");
		need(value.point === undefined || action === "take", "只有接手步骤可以带对话位置");
		const point = value.point === undefined ? {} : { point: parsePoint(value.point) };
		if (action === "received") need(typeof value.text === "string" && value.text.length <= 6000, "正文过长或格式错误");
		else text(value.text, 6000, "正文为空或过长");
		return { ...common, letter, parent, action, text: value.text, ...checklist, ...point };
	}
	const { kind, topic, title } = value;
	need(kind === "message" || kind === "help" || kind === "handoff", "信件类型错误");
	need(kind !== "handoff" || value.checklist, "交接缺少核对项");
	need((topic === undefined) === (title === undefined), "主题编号和题名必须同时提供");
	if (topic !== undefined) {
		need(typeof topic === "string" && topicPattern.test(topic), "主题编号格式错误");
		text(title, 80, "主题名为空或过长");
	}
	const { permit, point } = value;
	need((permit === undefined) === (point === undefined), "授权和对话位置必须同时提供");
	need(permit === undefined || (kind === "handoff" && topic !== undefined), "自动交接必须是带主题的交接信");
	return {
		...common,
		text: text(value.text, 6000, "正文为空或过长"),
		...checklist,
		...(topic === undefined ? {} : { topic, title }),
		...(permit === undefined ? {} : { permit: parsePermit(permit), point: parsePoint(point) }),
	};
}

/**
 * 客户端已知的最大位置及其标识，"0" 表示没有历史。
 * @param {string|string[]|undefined} header @returns {{seq:number,anchor:string}|undefined} 缺少或格式错误时返回 undefined。
 */
export function parseCheckpoint(header) {
	if (header === "0") return { seq: 0, anchor: "" };
	const [, position, anchor] = /^([1-9]\d{0,15}):([a-f0-9]{32})$/.exec(String(header)) ?? [];
	const seq = Number(position);
	return Number.isSafeInteger(seq) ? { seq, anchor } : undefined;
}

/**
 * 校验并按固定字段顺序重建内容，重试时可直接比较序列化结果。
 * @param {import("../../packages/core/homes.ts").Channel} channel
 */
export function parseSubmission(channel, input) {
	const { key, data } = fields(input, ["key", "data"]);
	need(typeof key === "string" && keyPattern.test(key), "幂等键格式错误");
	if (channel === "chronicle") return { key, data: parseArchive(data) };
	if (channel === "courier") return { key, data: parseMail(data) };
	if (channel === "tasks") return { key, data: parseTask(data, { Refusal, need, fields, text, time, idPattern }) };
	if (channel === "retention") {
		need(isPermanent(key, data), "永久收录内容或幂等键格式错误");
		return { key, data: { kind: "permanent", session: data.session } };
	}
	throw new Refusal(400, "频道不受支持");
}

/** @param {string} topic */
export const originOf = (topic) => topic.slice(0, topic.indexOf("/"));
