import {
	awaitWithContext,
	type Context,
	type Ctx,
	callerKeyOf,
	checkValue,
	forbidden,
	isChordError,
	NO_KIND,
	NO_THING,
	type PiRoamPrincipal,
	SessionId,
	ShareList,
	sleep,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { CodemodeKind, type ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
	Gives,
	makeThing,
	makeWorkspace,
	SessionAccess,
	Things,
	thingIdFor,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { listOffers } from "@earendil-works/pi-roam/v1/server/providers";
import {
	AgentKind,
	type AgentThingId,
	ROOT_MAIN,
	type SessionDefaultsId,
	SessionDefaultsKind,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { personal, soleMember } from "../core/personal.ts";
import { sensitive } from "../core/policy.ts";
import { courier } from "./plugin.ts";

type Root = Ctx<PiRoamPrincipal>;
type Model = ModelChoice | null | undefined;

const TIMEOUT = 15_000;
const UNTITLED = "远程任务";

/** 会话名只供人识别，不能用来判断会话是否为任务容器。 */
function nameOf(title: string) {
	const line = title
		.replace(/[\p{C}\p{Z}\s]+/gu, " ")
		.trim()
		.slice(0, 60)
		.toWellFormed();
	return `信使任务 · ${!line || sensitive(title) || sensitive(line) ? UNTITLED : line}`;
}

/**
 * 任务容器的标识：会话自己的代码模式开关，固定为关闭。ID 由会话 ID 推出，只有服务端代码能按 key 建立，
 * 用户在其他会话中关闭代码模式不会得到相同的 ID。
 */
const markerKey = (session: WorkspaceId) => `${courier.name}.capsule:${session}`;

const sameModel = (a: Model, b: Model) =>
	!!a && !!b && a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;

/** 容器所在的工作区，即根工作区。容器中看不到上级的设置，原生子代理是否开启等须在这里判断。 */
export async function capsulePlace(root: Root): Promise<WorkspaceId> {
	return (await root.get(Things, {})).pi({}, root);
}

/** 新会话的默认模型。未设置或当前不可用时返回 undefined。 */
async function defaultModel(root: Root, workspace: WorkspaceId, context: Context): Promise<ModelChoice | undefined> {
	const { list } = await root.get(ThingsList, { workspace, kind: SessionDefaultsKind.name, from: "" });
	const thing = (await until(list, () => true, context)).rows.findLast((row) => !row.hidden)?.thing;
	if (!thing) return undefined;
	const held = withTicks(await root.get(SessionDefaultsKind.contract, { workspace, thing: thing as SessionDefaultsId }), "read");
	const model = held && (await until(held.defaults, () => true, context)).model;
	return model && (await offered(root, workspace, "new", model, context)) ? model : undefined;
}

async function offered(root: Root, workspace: WorkspaceId, agents: "own" | "new", model: ModelChoice, context: Context) {
	return awaitWithContext(listOffers(await root.get(SessionModels, { workspace, agents }), model, root), context);
}

/**
 * 在根工作区下建立一个任务容器，每次调用都新建。条件不满足时抛出 forbidden，不改用普通会话。
 * 先隔离，再写入标识，因此中途失败的会话通不过 `checkCapsule`，并会被归档。
 * 须在服务端的 root 中调用。原生子代理开关由调用方先在 `capsulePlace` 处检查。
 */
export async function createCapsule(root: Root, title: string): Promise<WorkspaceId> {
	const context = withAbortSignal(AbortSignal.timeout(2 * TIMEOUT), root);
	const things = await root.get(Things, {});
	const pi = await things.pi({}, context);
	const person = await things.owner({}, context);
	if ((await soleMember(root)) !== person) throw forbidden("只有单人实例可以执行远程任务");
	const model = await defaultModel(root, pi, context);
	if (!model) throw forbidden("没有可用的默认模型，不能执行远程任务");
	const { workspace } = await makeWorkspace(
		things,
		SessionWorkspace,
		{
			workspace: pi,
			name: nameOf(title),
			// 不沿用默认的共享状态、工作目录和打开方式。
			input: { shared: false, model, location: null, opensWith: null },
			by: { kind: "person", person },
		},
		context,
	);
	try {
		const place = withTicks(await root.get(Workspace, { workspace }), "hide");
		if (!place) throw forbidden("无法隔离任务容器");
		await place.setShowsThings({ shown: false }, context);
		await place.hideThing({ thing: model.provider, shown: true }, context);
		// 代理互发等类型不受上面的开关影响，只能逐个隐藏。策略锁定的对象无法隐藏，随后的检查会拒绝。
		const { list } = await root.get(ThingsList, { workspace, kind: NO_KIND, from: "above" });
		for (const { thing, hidden } of (await until(list, () => true, context)).rows)
			if (!hidden && thing !== model.provider) await place.hideThing({ thing, shown: false }, context);
		await makeThing(
			things,
			CodemodeKind,
			{
				workspace,
				name: "信使任务容器",
				input: { enabled: false },
				by: { kind: "plugin", plugin: courier.name },
				key: markerKey(workspace),
			},
			context,
		);
		if (!(await checkCapsule(root, workspace))) throw forbidden("任务容器未达到隔离要求");
		return workspace;
	} catch (error) {
		await discard(root, pi, workspace).catch(() => undefined);
		throw error;
	}
}

/** 归档本次新建的会话。归档不成时留下的会话没有通过检查，也不会用于执行。 */
async function discard(root: Root, pi: WorkspaceId, workspace: WorkspaceId) {
	for (let tries = 0; tries < 10; tries++) {
		try {
			await withTicks(await root.get(Workspace, { workspace: pi }), "move")?.archiveWorkspace({ workspace, archived: true }, root);
			return;
		} catch {
			// 刚建立的会话在收尾完成前不能归档。
			await sleep(200, root);
		}
	}
}

/**
 * 会话是否为完好的任务容器。提交任务前和回传结果前都要检查，返回 false 时不得继续。
 *
 * 要求会话带有容器标识、未归档、位于根工作区下、Private、只属于唯一成员、没有有效邀请，没有单独共享给其他会话的代理，并且不显示上级内容。
 * 会话代理只能得到自己的 Agent 对象、容器标识和一个模型来源。执行单元最多一个，工具名单必须为空，模型须与会话一致。
 * 多出或缺少任何一项都返回 false。不检查原生子代理开关，也不检查对话中是否有人插话。
 *
 * 须在服务端的 root 中调用，不会启动会话进程。无法读取时抛出错误，调用方应稍后重试，不能当作通过。
 */
export async function checkCapsule(root: Root, session: WorkspaceId): Promise<boolean> {
	if (checkValue(SessionId, session)) return false;
	const context = withAbortSignal(AbortSignal.timeout(TIMEOUT), root);
	const things = await root.get(Things, {});
	const live = async () => (await things.archivedOf({ workspaces: [session] }, context))[0]?.archived === false;
	try {
		if (!(await live())) return false;
		if ((await root.get(WorkspaceKindOf, { workspace: session })).kind.value !== SessionWorkspace.name) return false;
		const pi = await things.pi({}, context);
		const marker = thingIdFor(pi, CodemodeKind, markerKey(session));
		const own = callerKeyOf({ kind: "agent", session: session as SessionId });
		const { answers } = await root.get(Gives, { workspace: session, callerKey: own });
		if ((await until(answers, () => true, context))[marker]?.kind !== CodemodeKind.name) return false;
		const { answer } = await root.get(SessionAccess, { session: session as SessionId, callerKey: callerKeyOf({ kind: "server" }) });
		const agentThing = (await until(answer, () => true, context))?.agentThing as AgentThingId | undefined;
		if (!agentThing) return false;

		const { info } = await root.get(Workspace, { workspace: session });
		const codemode = withTicks(await root.get(CodemodeKind.contract, { workspace: session, thing: marker }), "read");
		if (!codemode) return false;
		const agent = await root.get(AgentKind.contract, { workspace: session, thing: agentThing });
		const place = await root.get(ShareList, { workspace: session, thing: NO_THING });
		const inner = await root.get(ShareList, { workspace: session, thing: agentThing });
		await Promise.all([
			until(info, () => true, context),
			until(codemode.enabled, () => true, context),
			until(agent.model, () => true, context),
		]);
		const followed = await Promise.all([
			agent.settings.watch(context),
			agent.archivedSubagents.watch(context),
			place.list.watch(context),
			inner.list.watch(context),
		]);
		try {
			const model = agent.model.value;
			if (!model || !(await offered(root, session, "own", model, context))) return false;
			if (!(await personal(root, session as SessionId)) || !(await live())) return false;

			// 以上读取都已完成。以下用同一时刻的值判断，中间不再等待。
			const at = info.value;
			if (!at.present || at.parent !== pi || !at.private || at.showsThings || codemode.enabled.value) return false;
			const allowed = new Set<string>([session, agentThing, marker, model.provider]);
			const given = Object.keys(answers.value);
			if (given.length !== allowed.size || !given.every((id) => allowed.has(id))) return false;
			const settings = followed[0].value.rows;
			const shared = [...followed[2].value.rows, ...followed[3].value.rows];
			// 所有者给其他会话代理的根工作区 Admin 权限来自上级，不算对容器的单独共享。
			if (shared.some(({ party, from }) => party.kind === "agent" && party.session !== session && from === null)) return false;
			if (followed[1].value.rows.length > 0 || agent.main.value !== ROOT_MAIN || !sameModel(agent.model.value, model)) return false;
			if (settings.some((row) => row.model && !sameModel(row.model, model))) return false;
			const units = settings.filter((row) => row.conversation !== ROOT_MAIN);
			return (
				units.length <= 1 &&
				units.every((row) => !!row.name && row.tools?.length === 0 && !row.location && !row.reply && row.forkedAt === undefined)
			);
		} finally {
			await Promise.all(followed.map((each) => each.stop()));
		}
	} catch (error) {
		if (isChordError(error, "forbidden")) return false;
		throw error;
	}
}
