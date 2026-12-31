/** Homes 服务、两个插件和备份导出共用的数据格式。此模块不依赖 Roam 运行时。 */
export const homesPaths = {
	chronicle: "/v1/chronicle",
	courier: "/v1/courier",
	devices: "/v1/devices",
	watch: "/v1/watch",
} as const;

import type { DatabaseSync } from "node:sqlite";

export type Channel = "chronicle" | "courier";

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

/** 客户端在首次入队时生成 key，重试沿用。服务端按认证身份补齐 device 和 id。 */
export type Submission<C extends Channel> = {
	key: string;
	data: C extends "chronicle" ? ArchiveUpdate : MailUpdate;
};
export type StoredUpdate<C extends Channel> = Submission<C> & { id: string; device: string; seq: number };
export type Changes<C extends Channel> = { items: StoredUpdate<C>[]; through: number; more: boolean };
export type Receipt = { id: string; seq: number };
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
	status(): { device: string; status: "ready" | "syncing" | "error"; pending: number; lastSync: number; problem: string };
	atomic(fn: () => void): void;
	/** 在开始联网前回放缓存。consume 同步更新本地视图，不在其中发信。 */
	start(consume: (update: StoredUpdate<C>) => void, signal?: AbortSignal): Promise<void>;
	afterPull?(): void;
	/** 首次入队与 commit 在同一事务中完成。已有同键同内容时返回原记录，不再执行 commit。 */
	publish(input: Submission<C>, commit?: () => void): StoredUpdate<C>;
	sync(): Promise<void>;
	close(): Promise<void>;
}

export type BackupSnapshot = {
	chronicle: StoredUpdate<"chronicle">[];
	courier: StoredUpdate<"courier">[];
};
