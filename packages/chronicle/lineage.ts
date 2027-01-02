import type { BranchPoint } from "../core/homes.ts";
import type { Page } from "./store.ts";

/** 分支路径中的一段：`conversation` 中编号大于 `after` 且不超过 `through` 的条目。 */
export type Segment = { conversation: string; after: number; through: number };
export type Lineage = {
	/** 从指定对话开始，依次是各级父对话。 */
	segments: Segment[];
	/** 是否追溯到会话的根对话。旧档案没有分支来源，或来源有冲突时为 false。 */
	complete: boolean;
};

/** Durable 根对话的编号固定。其他对话没有来源信息时，无法区分它是否继承了内容。 */
const ROOT = "1";
const MAX_SEGMENTS = 512;

/**
 * 从 `start` 起逐级追溯父对话，每级只取到分叉点，不含旁支和截止编号之后的内容。
 * 来源成环时无法判断哪一级有误，只保留起始对话。
 */
export function lineageOf(parentOf: (conversation: string) => BranchPoint | undefined, start: BranchPoint): Lineage {
	const segments: Segment[] = [];
	const seen = new Set<string>();
	let { conversation, entry: through } = start;
	for (;;) {
		if (seen.has(conversation)) return { segments: segments.slice(0, 1), complete: false };
		if (segments.length >= MAX_SEGMENTS) return { segments, complete: false };
		seen.add(conversation);
		const parent = parentOf(conversation);
		segments.push({ conversation, after: parent?.entry ?? 0, through });
		if (parent === undefined) return { segments, complete: conversation === ROOT };
		through = Math.min(through, parent.entry);
		if (through <= 0) return { segments, complete: true };
		conversation = parent.conversation;
	}
}

/** 页面附带的分支来源。格式有误或与本页消息矛盾时忽略来源，消息照常收录。 */
export function parentOf({ conversation, parent, messages }: Page): BranchPoint | undefined {
	if (parent === null || typeof parent !== "object") return undefined;
	const { conversation: from, entry } = parent;
	if (typeof from !== "string" || from === "" || from.length > 100 || from === conversation) return undefined;
	if (!Number.isSafeInteger(entry) || entry < 0 || messages.some((message) => message.entry <= entry)) return undefined;
	return { conversation: from, entry };
}
