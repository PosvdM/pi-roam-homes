import { bool, method, obj, opt, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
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

/** 仅供本机服务端投递提醒。空串表示会话正忙；stamp 只在主对话仍停在同一处时有效。 */
export const IdleWriter = courier.remote("idle-writer", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		probe: method(obj({}), str()),
		remind: method(
			obj({
				stamp: str({ min: 1, max: 100 }),
				requestId: str({ min: 1, max: 200 }),
				text: str({ min: 1, max: 2000 }),
				update: opt(str({ min: 1, max: 110 })),
			}),
			bool(),
		),
	},
});
