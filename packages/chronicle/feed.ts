import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	PersonId,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { chronicle } from "./plugin.ts";

const counter = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const conversation = str({ min: 1, max: 100 });
// `author` 只用于核对消息是否由实例的唯一成员发出，不写入档案。
export const Message = obj({
	entry: counter,
	role: oneOf("user", "assistant"),
	at: counter,
	text: str({ min: 1, max: 131072 }),
	author: opt(PersonId),
});
export const Batch = obj({ conversation, after: counter, through: counter, messages: arr(Message, { max: 64 }) });
export type Batch = Static<typeof Batch>;
const cursor = union([counter, nul()]);
// 会话 ID 取自服务端校验的工作进程身份，不能由上报方指定。
export const Feed = chronicle.remote("feed", {
	version: 2,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: { cursor: method(obj({ conversation }), cursor), append: method(Batch, cursor) },
});

// 所有者授权时由服务端联系对应工作进程，仅读取编号，不向对话发送提示。
export const Scan = chronicle.remote("scan", {
	version: 2,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		boundary: method(obj({}), counter),
		// 只安排扫描，不等待采集。
		refresh: method(obj({})),
		// 等到一次完整扫描结束。服务端未开启采集时返回 false。`release` 表示工作进程只为补录启动，空闲后可提前退出。
		collect: method(obj({ release: bool() }), bool()),
	},
});
