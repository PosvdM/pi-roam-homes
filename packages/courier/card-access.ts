import {
	type Context,
	type Ctx,
	checkValue,
	type FacetHost,
	type Host,
	type PiRoamPrincipal,
	SessionId,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { personal, soleMember } from "../core/personal.ts";
import { CardWriter, IdleWriter } from "./card-access-contract.ts";
import { type CardRef, Cards, type CardView, Delivery } from "./cards-contract.ts";
import { courier } from "./plugin.ts";

/** read 按会话当前的绑定取内容，无权查看时返回 undefined。 */
export function serveCards(host: FacetHost<PiRoamPrincipal>, read: (session: string, ref: CardRef) => CardView | undefined) {
	host.serve(
		Cards,
		({ session }, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				get: async (ref, ctx) => {
					if (checkValue(SessionId, session) || !read(session, ref)) return null;
					if (!(await runtime.value.host.root((root) => personal(root, session as string as SessionId), ctx))) return null;
					// 核对会话期间绑定可能改变，因此重新读取。
					return read(session, ref) ?? null;
				},
			};
		},
		{ admit: admitOwner },
	);
}

export type Card = {
	session: string;
	ref: CardRef;
	/** 重试沿用同一个 ID，不会重复显示或重复提醒。 */
	requestId: string;
	/** 提示模型的固定文字。不填时只显示卡片，不运行模型。 */
	text?: string;
	/** 固定信箱的会话可以不是私人会话。这种会话不能查看卡片，只发送文字提醒。 */
	mailbox?: boolean;
	/** 交接进展引用原信，不再显示完整卡片。 */
	update?: boolean;
};

/** 会话当前的状态。实例正在还原备份时，找不到会话不代表已删除，返回 unknown。 */
export async function standing(
	root: Ctx<PiRoamPrincipal>,
	session: SessionId,
): Promise<"live" | "archived" | "deleted" | "unknown"> {
	const things = await root.get(Things, {});
	const find = async () => {
		const [status] = await things.archivedOf({ workspaces: [session] }, root);
		return status && (status.archived ? "archived" : "live");
	};
	const found = await find();
	if (found) return found;
	if (await until(things.restoring, () => true, root)) return "unknown";
	// 还原可能在两次读取之间完成。
	return (await find()) ?? "deleted";
}

/** 投递一张卡片。current 返回 false 时放弃投递并返回 false，会话不可用时抛错。 */
export async function deliver(host: Host<PiRoamPrincipal>, card: Card, current: () => boolean, ctx: Context): Promise<boolean> {
	const session = card.session as SessionId;
	if (checkValue(SessionId, session)) throw new Error("会话 ID 无效");
	// 会话无响应时放弃本次投递，不让其他会话一直等待。
	const limited = withAbortSignal(AbortSignal.timeout(30_000), ctx);
	return host.root(async (root) => {
		if ((await standing(root, session)) !== "live") throw new Error("会话已归档或删除");
		if ((await root.get(WorkspaceKindOf, { workspace: session })).kind.value !== SessionWorkspace.name)
			throw new Error("目标不是会话");
		const permitted = async () => {
			const own = await personal(root, session);
			if (!own && !(card.mailbox && (await soleMember(root)))) throw new Error("会话不是仅自己使用的私人会话");
			return own;
		};
		// 获取会话进程提供的对象会启动该进程，因此先查权限。启动期间权限可能改变，写入前再查一次。
		if (!(await permitted()) && !card.text) return true;
		if (!current()) return false;
		if (!card.text) {
			const writer = await root.get(CardWriter, { session }, { readyTimeout: 10_000 });
			if (!(await permitted())) return true;
			if (!current()) return false;
			await writer.show({ ref: card.ref, requestId: card.requestId }, root);
			return true;
		}
		if (card.ref.kind === "mail") {
			const writer = await root.get(IdleWriter, { session }, { readyTimeout: 10_000 });
			const stamp = await writer.probe({}, root);
			if (!stamp || !current()) return false;
			if ((await standing(root, session)) !== "live") throw new Error("会话已归档或删除");
			const own = await permitted();
			if (!current()) return false;
			return writer.remind(
				{ stamp, requestId: card.requestId, text: card.text, ...(own && card.update ? { update: card.ref.id } : {}) },
				root,
			);
		}
		const control = await root.get(SessionControl, { session }, { readyTimeout: 10_000 });
		const own = await permitted();
		if (!current()) return false;
		await control.send(
			{
				text: card.text,
				author: { kind: "plugin", plugin: courier.name, name: "信使" },
				...(own ? { entry: { kind: Delivery.kind, data: card.ref } } : {}),
				whenBusy: "followUp",
				requestId: card.requestId,
			},
			root,
		);
		return true;
	}, limited);
}
