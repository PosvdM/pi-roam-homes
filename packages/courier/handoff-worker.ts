import {
	type Admission,
	allow,
	CompactionEntry,
	constant,
	deny,
	type FacetHost,
	forbidden,
	type PiRoamPrincipal,
	ResetEntry,
	until,
} from "@earendil-works/pi-roam/v1";
import { conversationId, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { HandoffPoint } from "./handoff-point.ts";

const server: Admission<Record<string, never>> = allow({});
const others: Admission<never> = deny("只允许本机服务端核对交接位置");

export function servePoint(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		HandoffPoint,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			return {
				current: async ({ initiating }, ctx) => {
					const open = await until(harness, (v) => v !== undefined, ctx);
					const known = await until(settings, (v) => v !== undefined, ctx);
					if (!open || !known?.known || known.ended) throw forbidden("会话已结束");
					await open.ready(ctx);
					const id = conversationId(known.main);
					const entry = await open.durable.commit(async (tx) => {
						const record = await tx.conversation(id);
						if (!record || record.owner !== undefined) return;
						return tx.latestEntryId(id);
					}, ctx);
					if (!entry) throw forbidden("找不到主对话的交接位置");
					if (initiating) {
						// 插件提醒、代理来信和子代理汇报都不能用来发起交接。只核对输入作者，不提取或传送正文。
						const conversation = await open.durable.conversation(id, ctx);
						const page = await conversation?.entries({ maxEntryId: entry, order: "descending" }, 128, undefined, ctx);
						// 压缩摘要也用 user 角色，但不改变最近输入的作者。即使重置没有正文，也不能越过它查找旧输入。
						const input = page?.items.find(
							(record) =>
								ResetEntry.is(record) ||
								inputAuthor(record) !== undefined ||
								(!CompactionEntry.is(record) && record.model?.[0]?.role === "user"),
						);
						if (!input || inputAuthor(input)?.kind !== "person") throw forbidden("请由用户在原对话中明确要求交接");
					}
					const current = settings.value;
					if (open.closing || !current?.known || current.ended || current.main !== known.main)
						throw forbidden("当前主对话已变更，请重新核对");
					return { conversation: known.main, entry };
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? server : others) },
	);
}
