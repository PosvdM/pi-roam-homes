import { Button } from "@earendil-works/elanor-react";
import { checkValue } from "@earendil-works/pi-roam/v1";
import { type RouteShape, type ThingViewProps, useMe, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Route } from "./connections-view.tsx";
import { BranchQuery, type Browse, MessageCursor, SessionCursor } from "./page-kind.ts";
import { SessionList } from "./page-list.tsx";
import { Reader } from "./page-reader.tsx";
import { Blank, Filters, keyOf, Listing, words } from "./page-shared.tsx";
import { chronicle } from "./plugin.ts";

export const BrowseView = chronicle.view("browse");

type PageProps = ThingViewProps<typeof Browse, readonly [], Route>;

/** 此段不是数字，不会与消息编号混淆。 */
const BRANCH = "branch";
function parseBranch(device: string, session: string, [conversation, entry, ...rest]: readonly string[]) {
	const from = entry === undefined ? {} : { entry: Number(entry) };
	const query = { device, session, conversation, direction: "older" };
	if (rest.length > 0 || checkValue(BranchQuery, query) !== undefined) return undefined;
	if (from.entry !== undefined && !(Number.isSafeInteger(from.entry) && from.entry >= 0)) return undefined;
	return { value: { kind: "branch", device, session, conversation: conversation as string, ...from } as const, inner: [] };
}

/**
 * 地址依次为设备、会话，从搜索结果打开时另有消息编号和所在对话。
 * 只看一个分支时，会话之后为 `branch`、对话和可选的定位编号。
 */
export const placeRoute: RouteShape<Route> = {
	parse: ([device, session, entry, conversation, ...rest]) => {
		if (device === undefined) return { value: { kind: "list" }, inner: [] };
		if (session !== undefined && entry === BRANCH)
			return parseBranch(device, session, conversation === undefined ? [] : [conversation, ...rest]);
		if (rest.length > 0 || checkValue(SessionCursor, { at: 0, device, session }) !== undefined) return undefined;
		const opened = { kind: "session", device, session: session as string } as const;
		if (entry === undefined) return { value: opened, inner: [] };
		const cursor = { entry: Number(entry), conversation: conversation as string };
		return checkValue(MessageCursor, cursor) === undefined ? { value: { ...opened, cursor }, inner: [] } : undefined;
	},
	format: (place) => {
		if (place.kind === "list") return [];
		if (place.kind === "branch") {
			const { device, session, conversation, entry } = place;
			return [device, session, BRANCH, conversation, ...(entry === undefined ? [] : [String(entry)])];
		}
		const { device, session, cursor } = place;
		return cursor === undefined ? [device, session] : [device, session, String(cursor.entry), cursor.conversation];
	},
};

/** 编年史阅读页面。读取本机已收录的内容，可以永久收录或删除本机来源的档案，不修改授权。 */
export function BrowsePage({ held, route: { value: place, go } }: PageProps) {
	const { t } = useMessages(words);
	const me = useMe();
	const [refused, setRefused] = useState(false);
	const [, setFilters] = usePageSlot(Filters);
	const [, setListing] = usePageSlot(Listing);
	/** 打开会话前的列表位置。页内返回会新增一条历史记录，宿主不会恢复它的滚动位置。 */
	const left = useRef<{ readonly top: number; readonly key: string }>(undefined);
	const { view, curate } = held.can;
	const allowed = me?.kind === "person" && me.owner && view !== undefined && !refused;
	const denied = me !== undefined && !allowed;
	useEffect(() => {
		if (!denied) return;
		left.current = undefined;
		setListing(undefined);
		setFilters({ query: "", device: "" });
	}, [denied, setFilters, setListing]);
	const refuse = useCallback(() => setRefused(true), []);
	if (me === undefined) return null;
	if (!allowed)
		return (
			<Blank state="denied" title={t("ownerOnly")} note={t("ownerOnlyNote")}>
				{refused ? (
					<Button hierarchy="secondary" onClick={() => setRefused(false)}>
						{t("retry")}
					</Button>
				) : undefined}
			</Blank>
		);
	if (place.kind === "list")
		return (
			<SessionList
				left={left}
				refuse={refuse}
				view={view}
				open={({ device, session, match }) =>
					go({ kind: "session", device, session, ...(match === undefined ? {} : { cursor: match }) })
				}
			/>
		);
	const { device, session } = place;
	const cursor = place.kind === "session" ? place.cursor : undefined;
	const branch = place.kind === "branch" ? { conversation: place.conversation, entry: place.entry } : undefined;
	return (
		<Reader
			// 每个会话、分支和命中位置各自挂载，迟到的读取结果不会显示在另一个会话中。
			key={JSON.stringify([device, session, cursor && keyOf(cursor), branch])}
			device={device}
			session={session}
			cursor={cursor}
			branch={branch}
			go={go}
			curate={curate}
			refuse={refuse}
			view={view}
			back={() => go({ kind: "list" })}
		/>
	);
}
