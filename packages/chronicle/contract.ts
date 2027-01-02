import { admin, arr, bool, int, method, obj, oneOf, opt, type Static, str, viewer } from "@earendil-works/pi-roam/v1";
import { chronicle } from "./plugin.ts";
export const messages = chronicle.messages({
	en: { title: "Chronicle", search: "Query the archive", manage: "Manage archive access" },
	"zh-Hans": { title: "编年史", search: "查询档案", manage: "管理归档授权" },
});
const device = str({ min: 1, max: 40 });
const session = str({ min: 1, max: 100 });
const conversation = str({ min: 1, max: 100 });
const epoch = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
export const Query = obj({
	query: str({ max: 256 }),
	device: opt(device),
	from: opt(epoch),
	to: opt(epoch),
	limit: opt(int({ min: 1, max: 30 })),
});
const address = { device, session, conversation, entry: int({ min: 1, max: Number.MAX_SAFE_INTEGER }) };
export const Around = obj({ ...address, radius: opt(int({ min: 0, max: 6 })) });
const Result = obj({ ...address, at: epoch, role: oneOf("user", "assistant"), text: str() });
export const Results = obj({ messages: arr(Result) });
export const Path = obj({ ...address, limit: opt(int({ min: 1, max: 30 })) });
export const PathResults = obj({
	messages: arr(Result),
	/** 还有更早的消息时，用此位置继续读取。 */
	earlier: opt(obj({ conversation, entry: address.entry })),
	/** 分支来源是否能追溯到会话开头。为 false 时，此分支可能还有未列出的内容。 */
	complete: bool(),
});
export type PathResults = Static<typeof PathResults>;
export const Grant = obj({ session, archive: oneOf("off", "new", "all"), read: bool() });
export const Defaults = obj({ archive: bool(), read: bool() });
export type Defaults = Static<typeof Defaults>;
export const Progress = obj({ total: epoch, done: epoch, failed: epoch, running: bool() });
export type Progress = Static<typeof Progress>;
export const Transport = oneOf("homes", "github", "folder");
export type Transport = Static<typeof Transport>;
export const DevicePresence = obj({ device, online: bool(), lastSeen: epoch });
export type DevicePresence = Static<typeof DevicePresence>;
export const Overview = obj({
	device: str(),
	status: oneOf("disabled", "ready", "syncing", "error"),
	pending: int({ min: 0 }),
	filtered: int({ min: 0 }),
	lastSync: epoch,
	problem: str(),
	grants: arr(Grant),
	defaults: Defaults,
	progress: Progress,
	transport: opt(Transport),
	devices: opt(arr(DevicePresence)),
});
export type Grant = Static<typeof Grant>;
export type Overview = Static<typeof Overview>;
/** 永久收录等待天数的取值范围和默认值。 */
export const RETENTION_DAYS = { min: 1, max: 3650, default: 14 } as const;
const revision = str({ max: 200 });
/** 本机来源的会话连续多少天没有新消息后永久收录。`revision` 标识读取时的设置，写入时用于发现冲突。 */
export const RetentionSettings = obj({ days: int({ min: RETENTION_DAYS.min, max: RETENTION_DAYS.max }), revision });
export type RetentionSettings = Static<typeof RetentionSettings>;
const ArchiveV2 = chronicle.thing("archive", {
	version: 2,
	seed: { name: "Chronicle", input: {} },
	methods: {
		search: method(Query, Results),
		read: method(Around, Results),
		status: method(obj({}), Overview),
		grant: method(Grant, Overview),
		defaults: method(Defaults, Overview),
		inherit: method(obj({ session }), Overview),
		rescan: method(obj({}), Overview),
		forget: method(obj({ session }), Overview),
		sync: method(obj({}), Overview),
	},
	ticks: {
		query: { label: messages.message("search"), gives: ["search", "read"], atLeast: viewer },
		manage: {
			label: messages.message("manage"),
			for: "people",
			gives: ["status", "grant", "defaults", "inherit", "rescan", "forget", "sync"],
			atLeast: admin,
		},
	},
});

/** 仅核对 Pi 本机工作区，不查档案。无法核实时返回 unknown，不能据此判断会话已删除。 */
const SessionLocation = obj({ state: oneOf("active", "archived", "other", "missing", "unknown") });
export type SessionLocation = Static<typeof SessionLocation>;

/** 第 3 版在第 2 版上加入永久收录等待天数和本机会话核对。 */
const ArchiveV3 = ArchiveV2.evolve((e) =>
	e
		.addMethod("retention", obj({}), RetentionSettings)
		// `revision` 与当前设置不符时拒绝写入。
		.addMethod("setRetention", RetentionSettings, RetentionSettings)
		.addMethod("locate", obj({ session }), SessionLocation)
		.changeTick("manage", {
			gives: ["status", "grant", "defaults", "inherit", "rescan", "forget", "sync", "retention", "setRetention", "locate"],
		}),
);

/**
 * 第 4 版加入按分支路径读取原文，沿用检索授权。服务端注册时须写明 `accepts: { 2: {}, 3: {} }`，仍持有旧版的页面和会话才能继续使用。
 * 已发布的版本不能改写，增减方法须再演进一版。
 */
export const Archive = ArchiveV3.evolve((e) =>
	e.addMethod("path", Path, PathResults).changeTick("query", { gives: ["search", "read", "path"] }),
);
