import { Button, Marker } from "@earendil-works/elanor-react";
import { formatTime } from "@earendil-works/pi-roam/v1";
import { CallSplitIcon, SubdirectoryArrowRightIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { Continuation } from "../core/homes.ts";
import styles from "./connections.module.css";
import type { BranchPage, PageMessage } from "./page-kind.ts";
import { type Place, usePoll, useReading, type View } from "./page-shared.tsx";
import { chronicle } from "./plugin.ts";

/** 分支阅读和接续关系的文案。 */
export const connectionWords = chronicle.messages(
	{
		en: {
			from: (device: string, at: number) => `Continued from ${device} · ${when(at)}`,
			to: (device: string, at: number) => `Continued on ${device} · ${when(at)}`,
			openFrom: "View the earlier part",
			openTo: "View what followed",
			only: "Show this branch only",
			one: "One branch of this session",
			reading: "Showing one branch of this session",
			all: "Show all messages",
			incomplete: "Where this branch started isn't recorded. Earlier messages may be missing.",
		},
		"zh-Hans": {
			from: (device: string, at: number) => `接自 ${device} · ${when(at)}`,
			to: (device: string, at: number) => `由 ${device} 接续 · ${when(at)}`,
			openFrom: "查看交接前的对话",
			openTo: "查看后续对话",
			only: "只看此分支",
			one: "此会话的一个分支",
			reading: "只显示此会话的一个分支",
			all: "显示全部消息",
			incomplete: "档案中没有此分支的来源，更早的消息可能未显示。",
		},
	},
	"connections",
);
const when = (at: number) => formatTime(at, { dateStyle: "medium", timeStyle: "short" });

/** 单分支阅读的位置。`entry` 是定位用的边界编号，该条目不一定已收录。 */
export type BranchPlace = {
	readonly kind: "branch";
	readonly device: string;
	readonly session: string;
	readonly conversation: string;
	readonly entry?: number;
};
export type Route = Place | BranchPlace;

/** 当前会话在一次接续中的位置，以及另一侧的位置。 */
export type Connection = {
	readonly id: string;
	readonly at: number;
	/** `from` 表示当前会话接自另一侧，`to` 表示由另一侧接续。 */
	readonly side: "from" | "to";
	readonly here: Continuation["from"];
	readonly there: Continuation["from"];
};

/** 当前会话的接续关系，定期更新。读取失败时保留已有内容，不影响阅读正文。`changing` 在更新前调用，用于保持阅读位置。 */
export function useConnections(
	view: View,
	refuse: () => void,
	device: string,
	session: string,
	changing: RefObject<(() => void) | undefined>,
) {
	const latest = useRef<readonly Connection[]>([]);
	const [found, setFound] = useState<readonly Connection[]>([]);
	const reading = useReading(view, refuse);
	const alive = useRef(true);
	const load = useCallback(async () => {
		const answer = await reading((ctx) => view.connections({ device, session }, ctx));
		if (!alive.current || answer.kind === "failed") return;
		const next = answer.value.links.flatMap(({ id, at, from, to }): Connection[] => {
			const mine = (point: Continuation["from"]) => point.device === device && point.session === session;
			return [
				...(mine(from) ? [{ id, at, side: "to", here: from, there: to } as const] : []),
				...(mine(to) ? [{ id, at, side: "from", here: to, there: from } as const] : []),
			];
		});
		if (JSON.stringify(latest.current) === JSON.stringify(next)) return;
		latest.current = next;
		changing.current?.();
		setFound(next);
	}, [reading, view, device, session, changing]);
	useEffect(() => {
		alive.current = true;
		void load();
		return () => {
			alive.current = false;
		};
	}, [load]);
	usePoll(() => void load());
	return found;
}

type Window = {
	readonly messages: readonly PageMessage[];
	readonly hasBefore: boolean;
	readonly hasAfter: boolean;
	readonly path?: BranchPage["path"];
};

/** 按编号把接续事件排入已显示的消息，键为其后一条消息的序号。未加载的范围和其他分支上的事件不返回。 */
export function placeConnections(
	connections: readonly Connection[],
	{ messages, hasBefore, hasAfter, path }: Window,
): ReadonlyMap<number, readonly Connection[]> {
	const placed = new Map<number, Connection[]>();
	for (const connection of [...connections].sort((a, b) => a.here.entry - b.here.entry || a.at - b.at)) {
		const { conversation, entry } = connection.here;
		if (path !== undefined && !path.some((part) => part.conversation === conversation && entry <= part.through)) continue;
		const next = messages.findIndex((message) => message.entry > entry);
		const index = next < 0 ? messages.length : next;
		if ((index === 0 && hasBefore) || (index === messages.length && hasAfter)) continue;
		placed.set(index, [...(placed.get(index) ?? []), connection]);
	}
	return placed;
}

/** 消息流中的一次接续，可打开另一侧对应的位置。 */
export function ConnectionMarker({ connection, go }: { readonly connection: Connection; readonly go: (place: Route) => void }) {
	const { t } = useMessages(connectionWords);
	const { side, at, here, there } = connection;
	const { device, session, conversation, entry } = there;
	const label = t(side, device, at);
	return (
		<Marker.Root data-chronicle-connection={side} data-entry={here.entry}>
			<Marker.Label title={label}>
				<SubdirectoryArrowRightIcon />
				{label}
			</Marker.Label>
			<Marker.Action data-chronicle-connection-open="" onClick={() => go({ kind: "branch", device, session, conversation, entry })}>
				{t(side === "from" ? "openFrom" : "openTo")}
			</Marker.Action>
		</Marker.Root>
	);
}

/** 标出此后的消息所属的分支，可切换为只看该分支。没有 `label` 时用于已显示的首条消息。 */
export function BranchMarker({ label, onOnly }: { readonly label?: string; readonly onOnly?: () => void }) {
	const { t } = useMessages(connectionWords);
	return (
		<Marker.Root {...(label === undefined ? { "data-chronicle-branch-first": "" } : { "data-chronicle-branch": "" })}>
			<Marker.Label>
				<CallSplitIcon />
				{label ?? t("one")}
			</Marker.Label>
			{onOnly === undefined ? null : (
				<Marker.Action data-chronicle-branch-only="" onClick={onOnly}>
					{t("only")}
				</Marker.Action>
			)}
		</Marker.Root>
	);
}

/** 单分支阅读的提示和返回原时间线的操作。 */
export function BranchMode({ onAll }: { readonly onAll: () => void }) {
	const { t } = useMessages(connectionWords);
	return (
		<div className={styles.mode} data-chronicle-branch-mode="">
			<span>{t("reading")}</span>
			<Button data-chronicle-branch-all="" density="compact" hierarchy="tertiary" onClick={onAll}>
				{t("all")}
			</Button>
		</div>
	);
}

/** 分支来源未知时，提示更早的内容可能不全。 */
export function BranchGap() {
	const { t } = useMessages(connectionWords);
	return (
		<Marker.Root data-chronicle-branch-gap="" placement="start">
			<Marker.Label style={{ whiteSpace: "normal" }}>{t("incomplete")}</Marker.Label>
		</Marker.Root>
	);
}

/** 边界处的滚动位置：接续事件或边界前最后一条消息的末尾停在可见区域中部偏下，便于看到前文。 */
export function boundaryTop(element: HTMLElement, entry: number): number {
	const event = element.querySelector<HTMLElement>(`[data-chronicle-connection][data-entry="${entry}"]`);
	const before = [...element.querySelectorAll<HTMLElement>("[data-scroll-anchor]")].filter(
		(row) => Number(row.dataset.scrollAnchor?.split("~", 1)[0]) <= entry,
	);
	const target = event ?? before.at(-1);
	if (target === undefined) return 0;
	return (
		element.scrollTop + target.getBoundingClientRect().bottom - element.getBoundingClientRect().top - element.clientHeight * 0.6
	);
}
