import { admin, arr, bool, int, method, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-roam/v1";
import { chronicle } from "./plugin.ts";

/** 浏览入口与视图权限文案。命名空间与 contract.ts、settings.tsx 分开，避免重复注册。 */
export const browseMessages = chronicle.messages(
	{
		en: { title: "Chronicle", view: "Browse the archive", curate: "Keep or delete this device's archives" },
		"zh-Hans": { title: "编年史", view: "浏览档案", curate: "永久收录或删除本机来源的档案" },
	},
	"browse",
);

const device = str({ min: 1, max: 40 });
const session = str({ min: 1, max: 100 });
const conversation = str({ min: 1, max: 100 });
const epoch = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const entry = int({ min: 1, max: Number.MAX_SAFE_INTEGER });
const count = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const limit = int({ min: 1, max: 50 });

export const SessionCursor = obj({ at: epoch, device, session });
export type SessionCursor = Static<typeof SessionCursor>;

export const MessageCursor = obj({ entry, conversation });
export type MessageCursor = Static<typeof MessageCursor>;

/**
 * 一个会话的收录状态。
 * - `local`：会话来源于本机，只有这类会话可以在本机操作。
 * - `phase`：`active` 为等待永久收录，`unresolved` 为最后活动尚未核实，`unknown` 为无法确认。
 *   `removing` 为原会话已删除，并已决定移除档案，正在等待核实和执行。此时不能再永久收录。
 * - `revision`：标识读取时的设备、档案、阶段、消息、授权和配置，操作时用于发现变化。
 * - `due`：没有新消息时永久收录的时间。
 * - `sync`：永久状态的同步情况，`local` 为仅保存在本机，`confirmed` 为传输端已确认。
 */
export const RetentionInfo = obj({
	local: bool(),
	phase: oneOf("active", "permanent", "unresolved", "removing", "unknown"),
	revision: str({ max: 200 }),
	due: opt(epoch),
	sync: oneOf("local", "pending", "confirmed", "unknown"),
	transport: opt(oneOf("homes", "folder", "github")),
});
export type RetentionInfo = Static<typeof RetentionInfo>;

export const SessionSummary = obj({
	device,
	session,
	title: opt(str()),
	preview: str(),
	at: epoch,
	count,
	match: opt(MessageCursor),
	retention: opt(RetentionInfo),
});
export type SessionSummary = Static<typeof SessionSummary>;

export const PageMessage = obj({
	conversation,
	entry,
	at: epoch,
	role: oneOf("user", "assistant"),
	text: str(),
});
export type PageMessage = Static<typeof PageMessage>;

export const SessionsQuery = obj({
	device: opt(device),
	query: opt(str({ max: 256 })),
	before: opt(SessionCursor),
	limit: opt(limit),
});
export type SessionsQuery = Static<typeof SessionsQuery>;

export const SessionsPage = obj({
	ready: bool(),
	devices: arr(device),
	sessions: arr(SessionSummary),
	more: bool(),
});
export type SessionsPage = Static<typeof SessionsPage>;

export const MessagesQuery = obj({
	device,
	session,
	direction: oneOf("older", "newer", "around"),
	cursor: opt(MessageCursor),
	limit: opt(limit),
});
export type MessagesQuery = Static<typeof MessagesQuery>;

const messagesPage = {
	ready: bool(),
	title: opt(str()),
	messages: arr(PageMessage),
	hasBefore: bool(),
	hasAfter: bool(),
	/** 与本页消息取自同一读取快照。 */
	retention: opt(RetentionInfo),
};
export const MessagesPage = obj(messagesPage);
export type MessagesPage = Static<typeof MessagesPage>;

/** 只读一个分支：`conversation` 及其各级父对话分叉点之前的消息。游标处的条目可以没有收录。 */
export const BranchQuery = obj({
	device,
	session,
	conversation,
	direction: oneOf("older", "newer", "around"),
	cursor: opt(MessageCursor),
	limit: opt(limit),
});
export type BranchQuery = Static<typeof BranchQuery>;

export const BranchPage = obj({
	...messagesPage,
	/** 组成此分支的对话，以及各自最后一条属于此分支的编号。 */
	path: arr(obj({ conversation, through: epoch })),
	/** 是否追溯到会话开头。 */
	complete: bool(),
});
export type BranchPage = Static<typeof BranchPage>;

const point = obj({ device, session, conversation, entry: epoch });
/** 与 `Continuation` 相同，只含编号。 */
export const Link = obj({ id: str({ min: 1, max: 200 }), at: epoch, from: point, to: point });
export const ConnectionsQuery = obj({ device: opt(device), session: opt(session) });
export type ConnectionsQuery = Static<typeof ConnectionsQuery>;
export const Connections = obj({ links: arr(Link) });

export const CurateTarget = obj({ device, session, revision: str({ min: 1, max: 200 }) });
export type CurateTarget = Static<typeof CurateTarget>;

/** `stale` 为档案在读取后有变化，未执行操作；`missing` 为档案已不存在。无权操作时服务端抛出错误。 */
export const CurateResult = obj({ status: oneOf("kept", "removed", "stale", "missing") });
export type CurateResult = Static<typeof CurateResult>;

const BrowseV1 = chronicle.thing("browse", {
	version: 1,
	seed: { name: "编年史", input: {} },
	methods: {
		sessions: method(SessionsQuery, SessionsPage),
		messages: method(MessagesQuery, MessagesPage),
		keep: method(CurateTarget, CurateResult),
		remove: method(CurateTarget, CurateResult),
	},
	ticks: {
		view: {
			label: browseMessages.message("view"),
			for: "people",
			gives: ["sessions", "messages"],
			atLeast: admin,
		},
		curate: {
			label: browseMessages.message("curate"),
			for: "people",
			gives: ["keep", "remove"],
			atLeast: admin,
		},
	},
});

/**
 * 编年史浏览对象，独立于 Archive 管理契约，仅向人类所有者开放。
 * `view` 只读。`curate` 只作用于本机来源的会话，`remove` 删除档案并永久禁录，不影响 Pi 中的原会话。
 * 第 2 版加入单分支阅读和跨设备接续关系。服务端注册时须写明 `accepts: { 1: {} }`，仍持有第 1 版的页面才能继续使用。
 */
export const Browse = BrowseV1.evolve((e) =>
	e
		.addMethod("branch", BranchQuery, BranchPage)
		.addMethod("connections", ConnectionsQuery, Connections)
		.changeTick("view", { gives: ["sessions", "messages", "branch", "connections"] }),
);
