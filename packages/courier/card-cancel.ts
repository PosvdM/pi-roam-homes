import { type Context, type FacetHost, forbidden, PI_WORKSPACE, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitOwner, RolePersons, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { digest } from "../core/device.ts";
import { personal } from "../core/personal.ts";
import { CancelHandoff } from "./cards-contract.ts";
import type { Mailbox } from "./mailbox.ts";
import { permits } from "./post.ts";

type Current = (session: string) => { box: Mailbox; revision: number } | undefined;

/** 仅所有者可以提交固定的取消事件。卡片和会话中的文字都不能指定动作、理由或代理身份。 */
export function serveCancelHandoff(host: FacetHost<PiRoamPrincipal>, current: Current) {
	host.serve(
		CancelHandoff,
		({ session }, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const inspect = (id: string, state: string) => {
				const active = current(session);
				if (!active || principal.kind !== "person" || people.value.length !== 1 || people.value[0] !== principal.person)
					return null;
				const { box, revision } = active;
				const letter = box.card(id, session);
				const item = box.journal.get(id);
				if (
					!letter ||
					!item?.offer ||
					letter.state !== state ||
					!permits(letter, "cancel", letter.from === box.journal.device) ||
					item.offer.point.session !== session
				)
					return null;
				// 已入队的放行尚未出现在 letter 中，不能在等待确认期间提交相反的操作。
				if (item.latest.state === "cancelled") return "pending";
				if (item.latest.state !== state || !box.fresh() || !box.automatic(id, session)) return null;
				return { revision: digest(JSON.stringify([revision, session, item.offer, letter])) };
			};
			const check = async (ctx: Context) => {
				if (!(await runtime.value.host.root((root) => personal(root, session), ctx))) return false;
				ctx.abortSignal?.throwIfAborted();
				return true;
			};
			return {
				check: async ({ id, state }, ctx) => ((await check(ctx)) ? inspect(id, state) : null),
				cancel: async ({ id, state, revision }, ctx) => {
					// 最后一次异步权限检查之后同步复核绑定和步骤，直到提交不再让出执行权。
					const latest = (await check(ctx)) ? inspect(id, state) : null;
					const active = current(session);
					if (!active || !latest || latest === "pending" || latest.revision !== revision)
						throw forbidden("交接状态或权限已变更，请重新核对");
					active.box.respond({ id, action: "cancel", text: "发起设备的所有者申请取消交接。" }, session);
					return null;
				},
			};
		},
		{ admit: admitOwner },
	);
}
