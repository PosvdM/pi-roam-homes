import { admin, arr, bool, int, method, obj, oneOf, opt, type Static, str, viewer } from "@earendil-works/pi-roam/v1";
import { courier } from "./plugin.ts";
import { Followup, PeerPolicy, Spawn, StopTask, TaskAccess, TaskList, TaskView, TaskViews } from "./task-schema.ts";

export const messages = courier.messages({
	en: { title: "Courier", use: "Read and send mail", manage: "Manage the mailbox" },
	"zh-Hans": { title: "信使", use: "收发信件", manage: "管理信箱" },
});
const device = str({ min: 1, max: 40 });
const at = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const id = str({ min: 1, max: 110 });
const note = str({ min: 1, max: 6000 });
const kind = oneOf("message", "help", "handoff");
const check = str({ min: 1, max: 512 });
export const Checklist = obj({ authorization: check, progress: check, revision: check, changes: check, files: check });
const title = str({ min: 1, max: 80 });
export const Send = obj({
	title: opt(title),
	key: str({ min: 1, max: 64 }),
	to: device,
	kind,
	text: note,
	checklist: opt(Checklist),
});
export const Decision = obj({
	id,
	action: oneOf("reply", "decline", "ready", "release", "take", "return", "cancel"),
	text: note,
	checklist: opt(Checklist),
});
export const List = obj({ id: opt(id), limit: opt(int({ min: 1, max: 40 })), before: opt(at) });
export const Step = obj({
	from: device,
	at,
	action: oneOf("received", "reply", "decline", "ready", "release", "take", "return", "cancel"),
	text: str({ max: 6000 }),
	checklist: opt(Checklist),
});
export const Letter = obj({
	topic: opt(id),
	title: opt(title),
	id,
	from: device,
	to: device,
	at,
	kind,
	text: note,
	checklist: opt(Checklist),
	steps: arr(Step),
	state: oneOf("sent", "received", "replied", "declined", "ready", "released", "taken", "returned", "cancelled"),
});
export const Mail = obj({ letters: arr(Letter) });
const session = str({ max: 36 });
export const Link = obj({ topic: id, session });
export type Link = Static<typeof Link>;
export const Topic = obj({ id, title, session });
export type Topic = Static<typeof Topic>;
export const Route = obj({ topics: opt(bool()), session: str({ max: 36 }), notify: bool() });
export const Transport = oneOf("homes", "github", "folder");
export type Transport = Static<typeof Transport>;
export const DevicePresence = obj({ device, online: bool(), lastSeen: at });
export type DevicePresence = Static<typeof DevicePresence>;
export const Overview = obj({
	device: str(),
	peers: arr(device),
	topics: arr(Topic),
	status: oneOf("disabled", "ready", "syncing", "error"),
	pending: int({ min: 0 }),
	lastSync: at,
	problem: str(),
	route: Route,
	transport: opt(Transport),
	devices: opt(arr(DevicePresence)),
});
export type Letter = Static<typeof Letter>;
export type Route = Static<typeof Route>;
export type Overview = Static<typeof Overview>;
export type Decision = Static<typeof Decision>;
export type Send = Static<typeof Send>;
export type Step = Static<typeof Step>;
const InboxV2 = courier.thing("inbox", {
	version: 2,
	seed: { name: "Courier", input: {} },
	methods: {
		list: method(List, Mail),
		send: method(Send, Letter),
		respond: method(Decision, Letter),
		status: method(obj({}), Overview),
		sync: method(obj({}), Overview),
		route: method(Route, Overview),
		link: method(Link, Overview),
	},
	ticks: {
		use: { label: messages.message("use"), atLeast: viewer, gives: ["list", "send", "respond"] },
		manage: { label: messages.message("manage"), for: "people", atLeast: admin, gives: ["status", "sync", "route", "link"] },
	},
});

/**
 * 第 3 版在第 2 版上加入跨设备任务。
 * 已发布的版本不能改写，增减方法须再演进一版。
 */
const InboxV3 = InboxV2.evolve((e) =>
	e
		.addMethod("spawn", Spawn, TaskView)
		.addMethod("followup", Followup, TaskView)
		.addMethod("stop", StopTask, TaskView)
		.addMethod("tasks", TaskList, TaskViews)
		.addMethod("taskAccess", obj({}), TaskAccess)
		.addMethod("taskPolicy", PeerPolicy, TaskAccess)
		.changeTick("use", { gives: ["list", "send", "respond", "spawn", "followup", "stop", "tasks"] })
		.changeTick("manage", { gives: ["status", "sync", "route", "link", "taskAccess", "taskPolicy"] }),
);

export const Handoff = obj({
	key: str({ min: 1, max: 64 }),
	to: device,
	title: opt(title),
	text: note,
	checklist: Checklist,
});
export type Handoff = Static<typeof Handoff>;
export const HandoffQuery = obj({ id });
export const boundary = {
	conversation: str({ pattern: "^[1-9][0-9]*$", max: 20 }),
	entry: int({ min: 1, max: Number.MAX_SAFE_INTEGER }),
};
export const HandoffStatus = obj({
	letter: Letter,
	automatic: bool(),
	next: oneOf("ready", "release", "take", "continue", "wait", "manual", "closed"),
	source: opt(obj({ device, session, ...boundary })),
});
export type HandoffStatus = Static<typeof HandoffStatus>;

export const Inbox = InboxV3.evolve((e) =>
	e
		.addMethod("handoff", Handoff, Letter)
		.addMethod("handoffStatus", HandoffQuery, HandoffStatus)
		.addMethod("handoffAccess", obj({}), TaskAccess)
		.addMethod("handoffPolicy", PeerPolicy, TaskAccess)
		.changeTick("use", { gives: ["list", "send", "respond", "spawn", "followup", "stop", "tasks", "handoff", "handoffStatus"] })
		.changeTick("manage", {
			gives: ["status", "sync", "route", "link", "taskAccess", "taskPolicy", "handoffAccess", "handoffPolicy"],
		}),
);
