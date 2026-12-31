import {
	type Ctx,
	InviteLinks,
	isChordError,
	NO_THING,
	type PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type SessionId,
	ShareList,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { RolePersons } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

/** 实例唯一的成员。有其他成员时返回 undefined。 */
export async function soleMember(root: Ctx<PiRoamPrincipal>): Promise<PersonId | undefined> {
	const { persons } = await root.get(RolePersons, { workspace: PI_WORKSPACE });
	const people = await until(persons, () => true, root);
	return people.length === 1 ? people[0] : undefined;
}

/**
 * 会话是否存活且只属于实例的唯一成员。须在服务端的 root 中调用。
 * 不看会话的 Private 开关：Roam 默认关闭它，但没有其他成员时并无人能看到会话。同一成员的其他会话代理不算共享。
 * 已归档或删除的会话返回 false；无法读取时抛出错误，由调用方稍后重试。
 */
export async function personal(root: Ctx<PiRoamPrincipal>, session: SessionId): Promise<boolean> {
	// 读取期间会话被归档时，引用不再给出值，因此限制等待时间。
	const context = withAbortSignal(AbortSignal.timeout(10_000), root);
	try {
		const place = await root.get(Workspace, { workspace: session });
		const info = await until(place.info, () => true, context);
		if (!info.present || info.kind !== SessionWorkspace.name) return false;
		const share = await root.get(ShareList, { workspace: session, thing: NO_THING });
		const invites = await root.get(InviteLinks, { workspace: session });
		const parties = (await until(share.list, () => true, context)).rows;
		const links = (await until(invites.list, () => true, context)).rows;
		// 最后读取成员，避免等待其他数据时有人加入。
		const owner = await soleMember(root);
		return (
			owner !== undefined &&
			links.length === 0 &&
			parties.every(({ party }) => party.kind === "agent" || (party.kind === "person" && party.person === owner))
		);
	} catch (error) {
		if (isChordError(error, "forbidden")) return false;
		throw error;
	}
}
