import {
	type Admission,
	allow,
	type Context,
	constant,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	type Self,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import type { ConversationId, Tx } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { CardWriter, IdleWriter } from "./card-access-contract.ts";
import { Delivery } from "./cards-contract.ts";
import { courier } from "./plugin.ts";
import { idle } from "./work-guard.ts";

const server: Admission<Record<string, never>> = allow({});
const others: Admission<never> = deny("只允许本机服务端写入卡片和提醒");
const serverOnly = (_params: unknown, principal: PiRoamPrincipal) => constant(principal.kind === "server" ? server : others);

function mainOf(self: Self<PiRoamPrincipal>) {
	const harness = self.registry(SessionHarness);
	const settings = self.registry(SessionSettings);
	return async (ctx: Context) => {
		const open = await until(harness, (value) => value !== undefined, ctx);
		if (!open) throw forbidden("会话已结束");
		await open.ready(ctx);
		const known = await until(settings, (value) => value !== undefined, ctx);
		if (!known?.known || known.ended || open.closing) throw forbidden("会话已结束");
		const conversation = await open.durable.conversation(conversationId(known.main), ctx);
		if (!conversation) throw forbidden("找不到会话的主对话");
		return conversation;
	};
}

async function stampOf(tx: Tx, id: ConversationId) {
	if (!(await idle(tx, id))) return "";
	const last = await tx.scanEntries({ conversationId: id, order: "descending" }, 1);
	return [id, last.items[0]?.id ?? 0].join(":");
}

export function serveCardWriter(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		CardWriter,
		(_params, _principal, _admitted, self) => {
			const main = mainOf(self);
			return {
				show: async ({ ref, requestId }, ctx) => {
					const conversation = await main(ctx);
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
	host.serve(
		IdleWriter,
		(_params, _principal, _admitted, self) => {
			const main = mainOf(self);
			return {
				probe: async (_, ctx) => {
					const conversation = await main(ctx);
					return conversation.commit((tx) => stampOf(tx, conversation.id), ctx);
				},
				remind: async ({ stamp, requestId, text, update }, ctx) => {
					const conversation = await main(ctx);
					return conversation.commit(async (tx) => {
						if (await tx.submissionByRequest(conversation.id, requestId)) return true;
						// 探测后若用户又发过消息，即使模型已经答完，也要回到服务端复核信件。
						if (stamp !== (await stampOf(tx, conversation.id))) return false;
						const entry = update ? { kind: Delivery.kind, data: { kind: "mail", id: update, update: true } } : undefined;
						const draft = inputDraft({ kind: "plugin", plugin: courier.name, name: "信使" }, text, [], entry);
						await conversation.admit(tx, { ...draft, whenBusy: "reject", requestId });
						return true;
					}, ctx);
				},
			};
		},
		{ admit: serverOnly },
	);
}
