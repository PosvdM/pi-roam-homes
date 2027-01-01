import {
	type Admission,
	type Admit,
	allow,
	constant,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { CardWriter } from "./card-access-contract.ts";
import { Delivery } from "./cards-contract.ts";

const server: Admission<Record<string, never>> = allow({});
const others: Admission<never> = deny("只允许本机服务端写入卡片");
const serverOnly: Admit<typeof CardWriter, PiRoamPrincipal> = (_params, principal) =>
	constant(principal.kind === "server" ? server : others);

/** 在工作进程的 facet 中注册。卡片写入主对话，条目不含模型消息，代理运行时也会立即显示。 */
export function serveCardWriter(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		CardWriter,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			return {
				show: async ({ ref, requestId }, ctx) => {
					const open = await until(harness, (value) => value !== undefined, ctx);
					const known = await until(settings, (value) => value !== undefined, ctx);
					if (!open || !known?.known || known.ended) throw forbidden("会话已结束");
					await open.ready(ctx);
					if (open.closing) throw forbidden("会话已结束");
					const conversation = await open.durable.conversation(conversationId(known.main), ctx);
					if (!conversation) throw forbidden("找不到会话的主对话");
					await conversation.commit(async (tx) => {
						if (await tx.submissionByRequest(conversation.id, requestId)) return;
						await conversation.admit(tx, { type: "write", requestId, entry: { kind: Delivery.kind, data: ref } });
					}, ctx);
					return null;
				},
			};
		},
		{ admit: serverOnly },
	);
}
