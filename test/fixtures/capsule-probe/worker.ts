import { allow, constant, defineFacet, deny, obj, until, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ROOT_MAIN } from "@earendil-works/pi-roam/v1/sessions";
import { defineExtension, defineTask } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Probe, probe } from "./contract.ts";

const Anchor = defineTask<null, { phase: "done" }, null>({
	name: probe.id("anchor"),
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

export default defineFacet((host, self) => {
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: probe.id("extension"),
			tasks: [Anchor],
			tools: [
				defineTool({
					name: "probe_direct",
					direct: true,
					description: "第三方直接工具",
					parameters: obj({}),
					execute: async () => ({ output: [{ type: "text", text: "PROBE-RAN" }] }),
				}),
			],
		}),
	]);
	host.serve(
		Probe,
		(_params, _principal, _admitted, object) => {
			const harness = object.registry(SessionHarness);
			const agentOf = async (ctx: Parameters<typeof until>[2]) => {
				const open = await until(harness, (value) => value !== undefined, ctx);
				await open?.ready(ctx);
				const agent = withTicks(open?.objects?.agent, "spawn");
				if (!open || !agent) throw new Error("会话代理不能登记执行单元");
				return { open, agent };
			};
			return {
				addAgent: async ({ name, tools }, ctx) => {
					const { open, agent } = await agentOf(ctx);
					const child = await open.durable.commit(async (tx) => {
						const taskId = await tx.createTask(Anchor, null, {
							ownership: { kind: "conversation" },
							conversationId: conversationId(ROOT_MAIN),
							background: true,
						});
						return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
					}, ctx);
					const conversation = conversationKey(child);
					await agent.addAgent({ conversation, name, tools }, ctx);
					return conversation;
				},
				setTools: async (args, ctx) => {
					const { agent } = await agentOf(ctx);
					await agent.setTools(args, ctx);
					return null;
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("仅限服务端")) },
	);
});
