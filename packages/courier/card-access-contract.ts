import { method, obj, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { CardRef } from "./cards-contract.ts";
import { courier } from "./plugin.ts";

/** 把卡片直接写入会话，不作为输入提交，因此不会运行模型。由会话的工作进程提供，只接受本机服务端调用。 */
export const CardWriter = courier.remote("card-writer", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { show: method(obj({ ref: CardRef, requestId: str({ min: 1, max: 200 }) })) },
});
