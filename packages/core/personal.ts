import {
	type Context,
	type Ctx,
	callerKeyOf,
	InviteLinks,
	isChordError,
	NO_THING,
	type PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type SessionId,
	ShareList,
	type ThingId,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { RolePersons, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

/** 实例唯一的成员。有其他成员时返回 undefined。 */
export async function soleMember(root: Ctx<PiRoamPrincipal>): Promise<PersonId | undefined> {
	const { persons } = await root.get(RolePersons, { workspace: PI_WORKSPACE });
	const people = await until(persons, () => true, root);
	return people.length === 1 ? people[0] : undefined;
}

/** 工作区的上级、是否 Private，以及仍可兑换的邀请链接。已用完或过期的链接可能仍在 Roam 的列表中。 */
async function level(root: Ctx<PiRoamPrincipal>, workspace: WorkspaceId, context: Context) {
	const place = await root.get(Workspace, { workspace });
	const info = await until(place.info, () => true, context);
	// 正在移除或归档，无法确认权限。
	if (!info.present) return undefined;
	const { list } = await root.get(InviteLinks, { workspace });
	const { rows } = await until(list, () => true, context);
	const links = rows.filter(({ expiresAt, uses, used }) => expiresAt > Date.now() && (uses === "unlimited" || used < uses));
	return { parent: info.parent, private: info.private, links };
}

/**
 * 从会话向上到根工作区，是否有邀请链接能让兑换者进入会话。规则与 Roam 的角色继承一致：
 * 上级的角色向下继承，遇到 Private 的工作区时停止，只有 Admin 能通过。指向某个对象的上级链接只给出该对象的权限，不能进入会话。
 */
async function invited(root: Ctx<PiRoamPrincipal>, session: SessionId, context: Context): Promise<boolean> {
	let place = await level(root, session, context);
	if (!place || place.links.length > 0) return true;
	let sealed = place.private;
	while (place.parent !== null) {
		place = await level(root, place.parent, context);
		if (!place || place.links.some(({ target, role }) => target === null && (!sealed || role === "admin"))) return true;
		sealed ||= place.private;
	}
	return false;
}

/**
 * 会话是否存活且只属于实例的唯一成员。须在服务端的 root 中调用。
 * 不要求会话是 Private：Roam 默认不设为 Private，但没有其他成员和有效邀请时并无人能看到会话。同一成员的其他会话代理不算共享。
 * 已归档或删除的会话返回 false；无法读取时抛出错误，由调用方稍后重试。
 */
export async function personal(root: Ctx<PiRoamPrincipal>, session: SessionId): Promise<boolean> {
	// 读取期间会话被归档时，引用不再给出值，因此限制等待时间。
	const context = withAbortSignal(AbortSignal.timeout(10_000), root);
	try {
		const place = await root.get(Workspace, { workspace: session });
		const info = await until(place.info, () => true, context);
		if (!info.present || info.kind !== SessionWorkspace.name) return false;
		const { answer } = await root.get(SessionAccess, { session, callerKey: callerKeyOf({ kind: "server" }) });
		const access = await until(answer, () => true, context);
		if (!access) return false;
		// 群组可以只对会话代理有权限，也可以暂时没有成员。邀请链接能让人加入群组，因此有权限的群组都算共享。
		const parties = async (thing: ThingId | typeof NO_THING) =>
			(await until((await root.get(ShareList, { workspace: session, thing })).list, () => true, context)).rows;
		const shared = [...(await parties(NO_THING)), ...(await parties(access.agentThing))];
		if (await invited(root, session, context)) return false;
		// 最后读取成员，避免等待其他数据时有人加入。
		const owner = await soleMember(root);
		return (
			owner !== undefined &&
			shared.every(({ party }) => party.kind === "agent" || (party.kind === "person" && party.person === owner))
		);
	} catch (error) {
		if (isChordError(error, "forbidden")) return false;
		throw error;
	}
}
