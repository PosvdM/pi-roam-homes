import { allow, constant, contribute, type defineFacet, deny, until } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { defineExtension, type TaskId, type Tx } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { digest } from "../core/device.ts";
import { courier } from "./plugin.ts";
import { Work } from "./work-contract.ts";
import { isolated } from "./work-guard.ts";
import { Anchor, carrier, halt, opened, UnitDoc, WORK_TIMES } from "./work-tasks.ts";

type Setup = Parameters<Parameters<typeof defineFacet>[0]>;

/** 投递任务尚未结束，即该轮还没有回传。 */
const active = async (tx: Tx, id: TaskId) => {
	const status = (await tx.task(id))?.state.status;
	return status !== undefined && status !== "terminal";
};

/** 在会话进程中提供 Work。每个会话都会注册，只有隔离的任务容器接受任务。 */
export function registerWork(host: Setup[0], _self: Setup[1], times = WORK_TIMES) {
	contribute(host, courier.id("work-tasks"), (self) => {
		const Carrier = carrier({
			settings: self.registry(SessionSettings),
			harness: self.registry(SessionHarness),
			held: self.registry(HeldThings),
			times,
		});
		self.contribute(HarnessPlugins, [defineExtension({ name: courier.id("work"), tasks: [Anchor, Carrier] })]);
	});
	host.serve(
		Work,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			const held = self.registry(HeldThings);
			const Carrier = carrier({ settings, harness, held, times });
			return {
				submit: async ({ task, round, title, text }, ctx) => {
					const { durable } = await opened(harness, ctx);
					const known = await until(settings, (value) => value?.known === true, ctx);
					const alone = isolated(held.value);
					if (alone === undefined) throw new Error("信使：暂时无法确认任务容器的状态");
					if (!alone || known?.known !== true || known.ended) return { state: "rejected" };
					const main = conversationId(known.main);
					const state = await durable.commit(async (tx) => {
						const doc = await tx.doc(UnitDoc);
						const { unit } = doc;
						const hash = digest(text);
						if (unit && unit.task !== task) return "rejected";
						const previous = unit && Object.hasOwn(unit.rounds, round) ? unit.rounds[round] : undefined;
						if (previous) return previous.digest === hash ? "known" : "rejected";
						if (unit?.cancelled) return "rejected";
						let queued = false;
						for (const { carrier } of Object.values(unit?.rounds ?? {})) queued ||= await active(tx, carrier);
						const background = { ownership: { kind: "conversation" }, conversationId: main, background: true } as const;
						const to =
							unit?.conversation ??
							(await tx.createConversation({ ownership: { kind: "task", taskId: await tx.createTask(Anchor, null, background) } }))
								.id;
						const id = await tx.createTask(Carrier, { task, round, to, name: title, text, queued }, background);
						if (unit) unit.rounds[round] = { digest: hash, carrier: id };
						else doc.unit = { task, conversation: to, cancelled: false, rounds: { [round]: { digest: hash, carrier: id } } };
						return "accepted";
					}, ctx);
					return { state };
				},
				stop: async ({ task }, ctx) => {
					const open = await opened(harness, ctx);
					// 先写停止标记，尚未投递的轮次据此放弃，再中断已投递的轮次。
					const conversation = await open.durable.commit(async (tx) => {
						const { unit } = await tx.doc(UnitDoc);
						if (unit?.task !== task) return undefined;
						unit.cancelled = true;
						return unit.conversation;
					}, ctx);
					if (conversation !== undefined) await halt(open, conversation, ctx);
					return null;
				},
				inspect: async ({ task }, ctx) => {
					const { durable } = await opened(harness, ctx);
					const state = await durable.commit(async (tx) => {
						const { unit } = await tx.doc(UnitDoc);
						if (unit?.task !== task) return "unknown";
						for (const { carrier } of Object.values(unit.rounds)) if (await active(tx, carrier)) return "active";
						return unit.cancelled ? "stopped" : "done";
					}, ctx);
					return { state };
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("仅限服务端")) },
	);
}
