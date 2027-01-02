import type { DatabaseSync } from "node:sqlite";
import { invalid } from "@earendil-works/pi-roam/v1";
import type { HandoffPermit, SessionPoint } from "../core/homes.ts";
import { sensitive } from "../core/policy.ts";
import type { Letter, Overview, Send, Step } from "./contract.ts";
import type { Row } from "./topics.ts";

export type Offer = { permit: HandoffPermit; point: SessionPoint };
export type Item = {
	/** 授权和边界只供本机核验，不作为信件正文或卡片返回。 */
	offer?: Offer & { seq: number };
	/** 本机可见的接管序号，包括同一主题中的手动交接。 */
	taken?: number;
	/** 供查看的信件。Homes 模式下，本机提交的交接步骤经服务端确认后才会改变这里的状态。 */
	letter: Letter;
	/** 包含本机待确认步骤的信件，用来判断下一步能否提交，避免重复或矛盾的操作。 */
	latest: Letter;
	/** 主题来源是否可信。不可信的信件只供所有者查看。 */
	verified: boolean;
	/** 本机据此信加入主题时保存的来源凭证。undefined 表示不能加入。 */
	via?: string;
};

/** 信件的存储与传输。Mailbox 负责授权和流程，不关心信件经由 Homes 还是旧的签名日志传送。 */
export interface Post {
	readonly db: DatabaseSync;
	readonly device: string;
	/** 当前可通信的其他设备。 */
	readonly peers: string[];
	/** 每轮接收完成后调用。 */
	afterPull?: () => void;
	/** 先回放本地数据。interval 是旧模式的轮询间隔，Homes 客户端自行安排同步。 */
	start(interval: number, signal?: AbortSignal): Promise<void>;
	sync(): Promise<void>;
	close(): Promise<void>;
	atomic(fn: () => void): void;
	status(): Omit<Overview, "peers" | "route" | "topics">;
	items(): Item[];
	get(id: string): Item | undefined;
	/** 本机用此幂等键发出的信件 ID。 */
	idOf(key: string, topic?: string): string;
	/** commit 与信件入队在同一个事务中执行。 */
	send(letter: Omit<Send, "title">, topic?: Row, commit?: () => void, offer?: Offer): void;
	respond(id: string, step: Step, point?: SessionPoint, commit?: () => void): void;
}

export const keyPattern = /^[\w-]{1,64}$/;
export function ensure(ok: unknown, message: string): asserts ok {
	if (!ok) throw invalid("args", message);
}
export function validate(args: Omit<Send, "title" | "key" | "to"> | Step) {
	const checklist = "kind" in args ? args.kind === "handoff" : ["ready", "release", "take"].includes(args.action);
	ensure(
		!checklist || (args.checklist && Object.values(args.checklist).every((v) => v.trim())),
		"交接前必须核对授权、进度、版本、未提交修改和所需文件",
	);
	ensure(("action" in args && args.action === "received") || args.text.trim(), "正文不能为空");
	ensure(![args.text, ...Object.values(args.checklist ?? {})].some(sensitive), "信件可能含有凭据，请去除后再发送");
}

/** 每个步骤完成后的信件状态。 */
export const outcome = {
	received: "received",
	reply: "replied",
	decline: "declined",
	ready: "ready",
	release: "released",
	take: "taken",
	return: "returned",
	cancel: "cancelled",
} as const satisfies Record<Step["action"], Letter["state"]>;

/** sending 表示操作者是原信的发件设备。 */
export function permits({ state, kind }: Letter, action: Step["action"], sending: boolean): boolean {
	const pending = state === "sent" || state === "received";
	const handoff = kind === "handoff";
	return {
		received: !sending && state === "sent",
		reply: !sending && pending && !handoff,
		decline: !sending && pending,
		ready: !sending && pending && handoff,
		release: sending && state === "ready",
		take: !sending && state === "released",
		return: !sending && state === "released",
		cancel: sending && handoff && (pending || state === "ready"),
	}[action];
}
