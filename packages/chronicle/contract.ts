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
export const Archive = chronicle.thing("archive", {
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
