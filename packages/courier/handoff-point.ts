import { bool, method, obj, Session, SessionId } from "@earendil-works/pi-roam/v1";
import { boundary } from "./contract.ts";
import { courier } from "./plugin.ts";

/** 会话进程只给本机服务端返回当前主对话编号和截止位置，不能指定或读取其他对话。 */
export const HandoffPoint = courier.remote("handoff-point", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { current: method(obj({ initiating: bool() }), obj(boundary)) },
});
