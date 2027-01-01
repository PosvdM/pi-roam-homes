import { arr, bool, int, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-roam/v1";

// 此模块只依赖 Roam 的结构定义。contract.ts 和 cards-contract.ts 都引用它，因此不能反向导入两者。
const id = str({ min: 1, max: 256 });
const device = str({ min: 1, max: 40 });
const key = str({ min: 1, max: 64 });
const title = str({ min: 1, max: 80 });
const text = str({ min: 1, max: 24_000 });

const event = obj({
	id,
	from: device,
	at: int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
	kind: oneOf("dispatch", "followup", "stop", "running", "result", "question", "failed", "stopped", "refused"),
	text: str(),
});
export const TaskView = obj({
	id,
	from: device,
	to: device,
	title: str(),
	state: oneOf("queued", "sent", "running", "result", "question", "failed", "stopped", "refused", "stopping", "expired"),
	events: arr(event),
});
export type TaskView = Static<typeof TaskView>;
export const TaskViews = obj({ tasks: arr(TaskView) });
export type TaskViews = Static<typeof TaskViews>;

export const Spawn = obj({ key, to: device, title, text });
export type Spawn = Static<typeof Spawn>;
/** after 是该任务最近一次 result 或 question 的事件编号。 */
export const Followup = obj({ key, id, after: id, text });
export type Followup = Static<typeof Followup>;
export const StopTask = obj({ id });
export type StopTask = Static<typeof StopTask>;
export const TaskList = obj({ id: opt(id) });
export type TaskList = Static<typeof TaskList>;

/** 本机对一台设备的预设。revision 是依据的本机策略编号，从未设置时为空串，写入时与最新编号不符即拒绝。 */
const policy = { peer: device, send: bool(), receive: bool(), revision: str({ max: 256 }) };
export const PeerPolicy = obj(policy);
export type PeerPolicy = Static<typeof PeerPolicy>;
/** send 和 receive 只表示本机已同意，canSend 和 canReceive 表示双方的预设已匹配。 */
export const TaskPeer = obj({ ...policy, canSend: bool(), canReceive: bool() });
export type TaskPeer = Static<typeof TaskPeer>;
/** supported 表示使用的 Homes 服务支持任务。enabled 表示本机还开启了按任务分信和新来信提醒。 */
export const TaskAccess = obj({ supported: bool(), enabled: bool(), peers: arr(TaskPeer) });
export type TaskAccess = Static<typeof TaskAccess>;
