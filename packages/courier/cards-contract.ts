import { checkValue, lit, method, nul, obj, oneOf, Server, type Static, str, union, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Letter } from "./contract.ts";
import { courier } from "./plugin.ts";
import { TaskView } from "./task-schema.ts";

// 聊天条目只保存引用。引用不能证明身份或授权，也不携带标题和正文。
const id = str({ min: 1, max: 256 });
export const CardRef = obj({ kind: oneOf("mail", "task"), id });
export type CardRef = Static<typeof CardRef>;
export const Delivery = courier.entry<CardRef>("delivery");

/** 持久化的条目未经类型检查，仅读取卡片引用的两个字段。 */
export function cardRef(value: unknown): CardRef | undefined {
	if (checkValue(CardRef, value)) return undefined;
	const { kind, id } = value as CardRef;
	return { kind, id };
}

/** Code Mode 结束后不保留嵌套调用的 details。只从工具成功返回的 details 提取引用。 */
export function cardSubject(_args: object, outcome?: { readonly details?: unknown }) {
	return cardRef(outcome?.details) ?? {};
}

export { TaskView };

export const CardView = union([obj({ kind: lit("mail"), letter: Letter }), obj({ kind: lit("task"), task: TaskView })]);
export type CardView = Static<typeof CardView>;

/** 仅供所有者查看。服务端须按当前私人会话及其绑定复核每次读取，失效时不返回内容。 */
export const Cards = courier.remote("cards", {
	version: 1,
	params: { session: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { get: method(CardRef, union([CardView, nul()])) },
});
