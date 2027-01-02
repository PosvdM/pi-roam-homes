import { int, method, obj, plugin, Session, SessionId } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";

/** 只接受服务端调用。获取对象会启动会话进程。 */
export const Branches = plugin("acme.branch-probe").remote("branches", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { fork: method(obj({ conversation: ConversationKey, entry: int({ min: 1 }) }), ConversationKey) },
});
