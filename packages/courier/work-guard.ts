import { CodemodeKind } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { CompactionEntry, type ConversationId, InboxDoc, LiveDoc, type Tx } from "@earendil-works/pi-roam/v1/worker";
import type { Holding } from "@earendil-works/pi-roam/v1/worker/harness";
import { WorkEntry } from "./work-contract.ts";

// 来自本机说明、AGENTS.md 和 Skills 的系统提示段落。AGENTS.md 各文件的段落以完整路径为名，另按路径分隔符识别。
const LOCAL_SECTIONS = new Set(["workspace_instructions", "project_context", "skills", "instructions"]);

/**
 * 会话是否仍是隔离的任务容器：隐藏上级内容，代理只持有模型来源和会话自己的代码模式开关。
 * 普通会话显示上级内容，因此不会被当作容器。插件重新载入等时刻无法判断，返回 undefined。
 */
export function isolated(holding: Holding | null | undefined) {
	if (!holding || holding.here.state.value.kind !== "live") return undefined;
	const info = holding.here.info.value;
	if (!info.present || info.showsThings) return false;
	for (const things of holding.things.values())
		for (const { kind, depth, implements: as } of things)
			if (as !== ModelProvider.name && !(kind === CodemodeKind.name && depth === 0)) return false;
	return true;
}

/** 执行对话是否只含本任务的输入，且模型从未得到工具或本机说明。检查全部历史，出现过一次即不再可信。 */
export async function clean(tx: Tx, conversation: ConversationId) {
	let cursor: Parameters<Tx["scanEntries"]>[2];
	do {
		const page = await tx.scanEntries({ conversationId: conversation }, 200, cursor);
		for (const entry of page.items) {
			for (const message of entry.model ?? []) {
				if (message.role === "user") {
					// 自动压缩的摘要也是用户消息，由宿主从已检查的历史生成。人工压缩可附带要求，按插话处理。
					const summary = CompactionEntry.is(entry) && entry.data.reason !== "manual";
					if (entry.kind !== WorkEntry.kind && !summary) return false;
				}
				if (message.role !== "system") continue;
				if (message.toolsAdded?.length) return false;
				for (const [key, text] of Object.entries(message.sections ?? {}))
					if (text !== null && (LOCAL_SECTIONS.has(key) || /[\\/]/.test(key))) return false;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return true;
}

/** 对话是否空闲。轮次逐个投递，投递前已有运行或排队的输入，说明有人介入。 */
export const idle = async (tx: Tx, conversation: ConversationId) =>
	(await tx.doc(LiveDoc, conversation)).run === undefined && (await tx.doc(InboxDoc, conversation)).items.length === 0;
