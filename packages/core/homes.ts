/** Homes 服务、两个插件和备份导出共用的数据格式。此模块不依赖 Roam 运行时。 */
export const homesPaths = {
	chronicle: "/v1/chronicle",
	courier: "/v1/courier",
	tasks: "/v1/tasks",
	retention: "/v1/retention",
	devices: "/v1/devices",
	watch: "/v1/watch",
} as const;

import type { DatabaseSync } from "node:sqlite";

export type Channel = "chronicle" | "courier" | "tasks" | "retention";

/** entry 在来源会话的 Durable 中分配。at 为 Unix 毫秒时间戳，不能用作同步游标。 */
export type ArchivedMessage = {
	entry: number;
	at: number;
	role: "user" | "assistant";
	text: string;
};
export type ArchiveUpdate =
	| { kind: "page"; session: string; conversation: string; title?: string; messages: ArchivedMessage[] }
	| { kind: "forget"; session: string };

export type TransferChecks = {
	authorization: string;
	progress: string;
	revision: string;
	changes: string;
	files: string;
};

/** 同一任务可以有多封信。回复引用原信或前一步的事件编号，不能按标题或发送时间匹配。 */
export type MailUpdate = {
	at: number;
	to: string;
	text: string;
	checklist?: TransferChecks;
} & (
	| { kind: "message" | "help" | "handoff"; topic?: string; title?: string }
	| {
			kind: "step";
			letter: string;
			parent: string;
			action: "received" | "reply" | "decline" | "ready" | "release" | "take" | "return" | "cancel";
	  }
);

/** 跨设备任务事件。所有引用 ID 为服务端分配的 device/key，按服务端 seq 排序。 */
export type TaskUpdate = { to: string; at: number } & (
	| { kind: "policy"; send: boolean; receive: boolean }
	| { kind: "dispatch"; grant: string; consent: string; title: string; text: string; expires: number }
	| { kind: "followup"; task: string; after: string; text: string; expires: number }
	| { kind: "stop"; task: string }
	| { kind: "running" | "result" | "question" | "failed" | "stopped" | "refused"; task: string; request: string; text: string }
);

/** 来源设备将自己的一个会话标为永久收录。没有撤销事件，禁录始终优先于永久标记。 */
export type PermanentUpdate = { kind: "permanent"; session: string };

/** 客户端在首次入队时生成 key，重试沿用。服务端按认证身份补齐 device 和 id。 */
export type Submission<C extends Channel> = {
	key: string;
	data: C extends "chronicle"
		? ArchiveUpdate
		: C extends "courier"
			? MailUpdate
			: C extends "retention"
				? PermanentUpdate
				: TaskUpdate;
};
export type StoredUpdate<C extends Channel> = Submission<C> & { id: string; device: string; seq: number };
/**
 * anchor 是 through 或 seq 处事件的随机标识（32 位小写十六进制），through 为 0 时为空串。
 * 客户端保存见过的最大编号及其 anchor，用来发现服务端还原旧备份后编号重新追平的情况。
 */
export type Changes<C extends Channel> = { items: StoredUpdate<C>[]; through: number; anchor: string; more: boolean };
export type Receipt = { id: string; seq: number; anchor: string };
export type DevicePresence = { device: string; online: boolean; lastSeen: number };

/** 推送只需提示客户端拉取。断线期间的变化从本地已提交的 through 续读。 */
export type Wake = { channel: Channel };

/** 备份路径和时间线都用北京时间，不能取服务器所在时区，也不能取补传时间。 */
const clock = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});

export function archiveTime(at: number): { day: string; time: string } {
	if (!Number.isSafeInteger(at) || at < 0) throw new RangeError("消息时间必须是非负整数毫秒");
	const { year, month, day, hour, minute, second } = Object.fromEntries(
		clock.formatToParts(at).map(({ type, value }) => [type, value]),
	);
	if (year?.length !== 4) throw new RangeError("消息年份超出备份范围");
	return { day: `${year}/${month}/${day}`, time: `${hour}:${minute}:${second}` };
}

/** 本地缓存与队列的接口。seq 为 0 表示尚未经服务端确认，消费方按 id 去重。 */
export interface Hub<C extends Channel> {
	readonly channel: C;
	readonly db: DatabaseSync;
	readonly device: string;
	devices(): DevicePresence[];
	/** 仅在 /v1/devices 成功响应携带 X-Homes-Tasks: 1 时为真。 */
	supportsTasks?(): boolean;
	/** 仅在 /v1/devices 成功响应携带 X-Homes-Retention: 1 时为真，任一通道的 Hub 都可查询。 */
	supportsRetention?(): boolean;
	/** 当前进程已完成至少一次完整拉取（more=false），且最近一轮未失败、未暂停、未关闭、距上次完整拉取不超过 90 秒时为真。 */
	live?(): boolean;
	status(): { device: string; status: "ready" | "syncing" | "error"; pending: number; lastSync: number; problem: string };
	atomic(fn: () => void): void;
	/** 在开始联网前回放缓存。consume 同步更新本地视图，不在其中发信。 */
	start(consume: (update: StoredUpdate<C>) => void, signal?: AbortSignal): Promise<void>;
	afterPull?(): void;
	/**
	 * 仅 tasks 和 retention 通道在真正上传待发记录前同步调用（tasks 的 stop、stopped、refused 与全关 policy 始终放行）。未设置时全部放行。
	 * 返回 false 或抛错时取消上传、从待发队列安全移除并以 status=0 触发 onRejected 清理临时视图，不阻塞其余队列。
	 */
	beforePush?(update: StoredUpdate<C>): boolean;
	/**
	 * 仅 retention 通道在上传每条待发记录前同步调用，先于 beforePush。返回 false 或抛错时暂缓上传，队列保留，也不算拒收，拉取照常进行。
	 * 下一轮同步再次核对；条件恢复时可调用 wake 提前补发。未设置时不暂缓。
	 */
	canPush?(): boolean;
	/**
	 * 本机记录未被接受，须按 id 撤回 seq 为 0 的临时视图。重启后不回放该记录。status 为 HTTP 状态码，0 表示未能写入本机缓存或发送前被本地拦下。
	 * forget 被拒时仍在本机生效并继续重试，不触发此回调。永久标记除会话已禁录外也是如此。
	 */
	onRejected?(item: StoredUpdate<C>, status: number): void;
	/** 首次入队与 commit 在同一事务中完成。已有同键同内容时返回原记录，不再执行 commit。 */
	publish(input: Submission<C>, commit?: () => void): StoredUpdate<C>;
	/** 仅用于使用者手动同步，会清除状态中以前的拒绝提示。自动同步由 Hub 自行安排。 */
	sync(): Promise<void>;
	/** 由程序触发一轮同步，不清除以前的拒绝提示。 */
	wake?(): void;
	close(): Promise<void>;
}

/** 离线启用永久收录时写入的切换记录。只出现在备份快照中，不经同步接口收发，因此不属于 ArchiveUpdate。 */
export type BackupCutover = {
	id: "@server/v1";
	key: "v1";
	device: "@server";
	seq: number;
	data: { kind: "cutover"; freeze: number; tip: import("./retention-backup.ts").BackupTip | null };
};
export type BackupSnapshot = {
	/** 启用永久收录后含一条切换记录。 */
	chronicle: (StoredUpdate<"chronicle"> | BackupCutover)[];
	courier: StoredUpdate<"courier">[];
	tasks?: StoredUpdate<"tasks">[];
	/** 仅在数据库启用永久收录后提供。此时 chronicle 不含尚未永久收录的新页。 */
	retention?: import("./retention-backup.ts").BackupRetention;
};
