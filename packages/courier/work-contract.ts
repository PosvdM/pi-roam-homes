import { bool, method, obj, oneOf, Server, Session, type Static, sessionOf, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { courier } from "./plugin.ts";

/** 任务正文和每轮报告的字数上限，按 UTF-16 代码单元计。 */
export const WORK_TEXT_MAX = 24_000;
const id = str({ min: 1, max: 120 });
const text = str({ min: 1, max: WORK_TEXT_MAX });
export const WorkRound = obj({ task: id, round: id });
/** title 用作子代理名称。同一任务只在首轮使用。 */
export const WorkSubmit = obj({ task: id, round: id, title: str({ min: 1, max: 80 }), text });
export type WorkSubmit = Static<typeof WorkSubmit>;
export const WorkReport = obj({
	task: id,
	round: id,
	kind: oneOf("result", "question", "failed", "stopped", "refused"),
	text,
});
export type WorkReport = Static<typeof WorkReport>;

/**
 * 除 result 外，会话进程只回传这些固定文案，不含模型报错原文、堆栈和本机信息。
 * 服务端据此核对，kind 和 text 不在其中的报告不得送出。
 */
export const WORK_NOTICES = {
	stopped: { kind: "stopped", text: "任务已停止。" },
	timeout: { kind: "failed", text: "超过运行时限，已中断。" },
	empty: { kind: "failed", text: "没有得到文字结果。" },
	// 不送出部分正文：截断会破坏服务端对凭据的识别。
	tooLong: { kind: "failed", text: `结果超过 ${WORK_TEXT_MAX} 字，未送出。全文在接收设备的任务会话中。` },
	noModel: { kind: "failed", text: "接收设备没有可用的模型。" },
	modelError: { kind: "failed", text: "接收设备的模型请求失败。" },
	interrupted: { kind: "failed", text: "任务运行中断，没有得到结果。" },
	unauthorized: { kind: "refused", text: "接收设备上的授权已失效，任务未完成。" },
	changed: { kind: "refused", text: "接收设备上的任务会话已被改动，结果未送出。" },
} as const satisfies { [name: string]: Pick<WorkReport, "kind" | "text"> };

/**
 * 每轮输入在执行对话中的条目。data 的 drawn 字段只含任务和轮次，界面据此向服务端取原文。
 * 原文已在同一条目的模型输入中，data 不另存一份。
 */
export const WorkEntry = courier.entry<{ task: string; round: string }>("work");

/**
 * 服务端对任务容器的控制，仅服务端可调用。获取对象会启动该会话的进程，未完成的轮次随之继续。
 *
 * - submit：accepted 表示已持久登记，执行和报告随后自动进行；known 表示同一轮次此前已登记，正文相同；
 *   rejected 表示没有写入内容，原因包括会话已结束、任务已停止、容器属于其他任务、同一轮次正文不同。
 * - stop：先持久记录停止，再中断运行。每个未报告的轮次仍各报告一次。对未知任务不做任何事。
 * - inspect：active 表示还有未报告的轮次；stopped 和 done 表示全部轮次已报告或已放弃报告。结果以 Reports 为准。
 */
export const Work = courier.remote("work", {
	version: 1,
	params: { session: WorkspaceId },
	hostAddress: ({ session }) => Session({ session: sessionOf(session) }),
	admission: obj({}),
	methods: {
		submit: method(WorkSubmit, obj({ state: oneOf("accepted", "known", "rejected") })),
		stop: method(obj({ task: id })),
		inspect: method(obj({ task: id }), obj({ state: oneOf("unknown", "active", "stopped", "done") })),
	},
});

/**
 * 任务容器向服务端的回传，仅该会话自己的进程可调用，由服务端实现。
 *
 * - lease：本轮此刻是否仍可执行。在登记子代理前、投递前、运行期间和送出回答前查询，返回 false 时不再执行，也不送出回答。
 * - report：按 [task, round] 幂等，首次写入有效。抛出 forbidden 或 invalid 表示拒收，不再重试；其他错误会退避重试。
 *   failed、stopped 和 refused 结束整个任务，不能再追问，后续轮次由服务端拒绝。
 */
export const Reports = courier.remote("reports", {
	version: 1,
	params: { session: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		lease: method(WorkRound, bool()),
		report: method(WorkReport),
	},
});
