import { arr, bool, int, method, obj, oneOf, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { courier } from "./plugin.ts";
import { WorkReport, WorkRound } from "./work-contract.ts";

const Fault = oneOf("none", "down", "lost-ack", "hold-lease", "hold-report", "hold-ack");
/** 代替服务端的任务记录，可模拟拒绝、不可用、确认丢失和长时间无响应。 */
export const Sink = courier.local("work-sink", {
	version: 1,
	params: {},
	members: {
		bind: method(obj({ task: str(), session: WorkspaceId, allowed: bool() })),
		lease: method(obj({ session: WorkspaceId, ...WorkRound.properties }), bool()),
		report: method(obj({ session: WorkspaceId, report: WorkReport })),
		results: method(obj({ task: str() }), arr(WorkReport)),
		/** skip 次调用之后，连续 times 次按 kind 处理。 */
		fault: method(obj({ kind: Fault, times: int(), skip: int() })),
		counts: method(obj({}), obj({ leases: int(), reports: int(), held: int() })),
	},
});
