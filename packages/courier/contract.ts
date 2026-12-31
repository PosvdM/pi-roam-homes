import { admin, arr, bool, int, method, obj, oneOf, opt, type Static, str, viewer } from "@earendil-works/pi-roam/v1";
import { courier } from "./plugin.ts";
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
export const Send = obj({ key: str({ min: 1, max: 64 }), to: device, kind, text: note, checklist: opt(Checklist) });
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
export const Route = obj({ session: str({ max: 36 }), notify: bool() });
export const Overview = obj({
	device: str(),
	peers: arr(device),
	status: oneOf("disabled", "ready", "syncing", "error"),
	pending: int({ min: 0 }),
	lastSync: at,
	problem: str(),
	route: Route,
});
export type Letter = Static<typeof Letter>;
export type Route = Static<typeof Route>;
export type Overview = Static<typeof Overview>;
export type Decision = Static<typeof Decision>;
export type Send = Static<typeof Send>;
export type Step = Static<typeof Step>;
export const Inbox = courier.thing("inbox", {
	version: 1,
	seed: { name: "Courier", input: {} },
	methods: {
		list: method(List, Mail),
		send: method(Send, Letter),
		respond: method(Decision, Letter),
		status: method(obj({}), Overview),
		sync: method(obj({}), Overview),
		route: method(Route, Overview),
	},
	ticks: {
		use: { label: messages.message("use"), atLeast: viewer, gives: ["list", "send", "respond"] },
		manage: { label: messages.message("manage"), for: "people", atLeast: admin, gives: ["status", "sync", "route"] },
	},
});
