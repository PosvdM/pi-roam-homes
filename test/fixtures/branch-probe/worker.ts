import { allow, constant, defineFacet, deny, until } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { EntryId } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Branches } from "./contract.ts";

export default defineFacet((host) => {
	host.serve(
		Branches,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			return {
				fork: async ({ conversation, entry }, ctx) => {
					const open = await until(harness, (value) => value !== undefined, ctx);
					if (!open) throw new Error("会话已结束");
					await open.ready(ctx);
					const made = await open.durable.commit(
						(tx) => tx.forkConversation(conversationId(conversation), entry as EntryId, { ownership: { kind: "ownerless" } }),
						ctx,
					);
					return conversationKey(made.id);
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("仅限服务端")) },
	);
});
