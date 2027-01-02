import {
	checkValue,
	lit,
	method,
	nul,
	obj,
	oneOf,
	Server,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Letter } from "./contract.ts";
import { courier } from "./plugin.ts";
import { TaskView } from "./task-schema.ts";

// 聊天条目只保存引用。引用不能证明身份或授权，也不携带标题和正文。
const id = str({ min: 1, max: 256 });
export const CardRef = obj({ kind: oneOf("mail", "task"), id });
// update 只标记聊天中的后续提醒，不属于 Cards.get 或 CardWriter.show 的第 1 版参数。
const Update = obj({ kind: lit("mail"), id, update: lit(true) });
export type CardRef = Static<typeof CardRef> | Static<typeof Update>;
export const Delivery = courier.entry<CardRef>("delivery");

/** 持久化的条目未经类型检查，只接受普通引用或交接进度标记。 */
export function cardRef(value: unknown): CardRef | undefined {
	if (!checkValue(Update, value)) return { kind: "mail", id: (value as CardRef).id, update: true };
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

const candidate = { id: str({ min: 1, max: 110 }), state: oneOf("sent", "received", "ready") };
const revision = str({ min: 64, max: 64 });
/** 只能申请取消本机发起、尚未放行的自动交接。版本供确认时复核，不是权限凭证。 */
export const CancelHandoff = courier.remote(
	"cancel-handoff",
	{
		version: 1,
		params: { session: SessionId },
		hostAddress: () => Server(),
		admission: obj({}),
		methods: {
			check: method(obj(candidate), union([obj({ revision }), lit("pending"), nul()])),
			cancel: method(obj({ ...candidate, revision })),
		},
	},
	{ linger: false },
);
