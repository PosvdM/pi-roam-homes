import { checkValue } from "@earendil-works/pi-roam/v1";
import type { Continuation, SessionPoint } from "../core/homes.ts";
import { type ConnectionsQuery, Link } from "./page-kind.ts";

/** 一次最多返回的接续关系。 */
const MAX_LINKS = 200;

type Point = SessionPoint & { device: string };
const pointOf = ({ device, session, conversation, entry }: Point): Point => ({ device, session, conversation, entry });

/**
 * 双方档案都可见的接续关系，最近的在前。关系只含编号，不能证明本机有对应的原文，因此逐条核对：
 * 来源一侧在截止编号前、接手一侧在接手的分支上都要有已收录的消息。
 */
export function visibleLinks(
	links: readonly Continuation[],
	{ device, session }: ConnectionsQuery,
	archived: (point: Point) => boolean,
): Continuation[] {
	const touches = (point: Point) =>
		(device === undefined || point.device === device) && (session === undefined || point.session === session);
	const found = new Map<string, Continuation>();
	const recent = links
		.filter((link) => checkValue(Link, link) === undefined && (touches(link.from) || touches(link.to)))
		.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
	for (const link of recent) {
		if (found.size >= MAX_LINKS) break;
		if (found.has(link.id)) continue;
		// 接手时的消息可能不属于收录范围，因此不要求接手点之前有消息。
		if (!archived(link.from) || !archived({ ...link.to, entry: Number.MAX_SAFE_INTEGER })) continue;
		found.set(link.id, { id: link.id, at: link.at, from: pointOf(link.from), to: pointOf(link.to) });
	}
	return [...found.values()];
}
