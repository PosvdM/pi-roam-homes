import { arr, int, method, nul, obj, oneOf, Server, Session, SessionId, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { chronicle } from "./plugin.ts";

const counter = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const conversation = str({ min: 1, max: 100 });
export const Message = obj({ entry: counter, role: oneOf("user", "assistant"), at: counter, text: str({ min: 1, max: 131072 }) });
export const Batch = obj({ conversation, after: counter, through: counter, messages: arr(Message, { max: 64 }) });
export type Batch = Static<typeof Batch>;
const cursor = union([counter, nul()]);
// 会话 ID 取自服务端校验的工作进程身份，不能由上报方指定。
export const Feed = chronicle.remote("feed", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: { cursor: method(obj({ conversation }), cursor), append: method(Batch, cursor) },
});

// 所有者授权时由服务端联系对应工作进程，仅读取编号，不向对话发送提示。
export const Scan = chronicle.remote("scan", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { boundary: method(obj({}), counter), refresh: method(obj({})) },
});
