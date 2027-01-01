import type { PermanentUpdate } from "./homes.ts";

/** 永久收录通道的格式约定，服务端与客户端共用。此模块不依赖 Roam 运行时。 */
const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

/** 幂等键由会话 ID 决定，同一会话在一台设备上只有一条永久标记。 */
export function permanentKey(session: string): string {
	if (typeof session !== "string" || !sessionPattern.test(session)) throw new Error("会话 ID 格式错误");
	return `p-${session}`;
}

/** 内容只有 kind 和 session，且幂等键与会话对应。 */
export function isPermanent(key: unknown, data: unknown): data is PermanentUpdate {
	if (!data || typeof data !== "object" || Object.keys(data).length !== 2) return false;
	const { kind, session } = data as Partial<PermanentUpdate>;
	return kind === "permanent" && typeof session === "string" && sessionPattern.test(session) && key === permanentKey(session);
}
