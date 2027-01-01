import { arr, method, nul, obj, plugin, Session, SessionId, str, union } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";

export const probe = plugin("acme.capsule-probe");
const tools = union([arr(str()), nul()]);
/** 只接受服务端调用。获取对象会启动会话进程。 */
export const Probe = probe.remote("probe", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		/** 按原生子代理的方式建立对话并登记。 */
		addAgent: method(obj({ name: str(), tools }), ConversationKey),
		setTools: method(obj({ conversation: ConversationKey, tools })),
	},
});
