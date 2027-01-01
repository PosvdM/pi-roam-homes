import { type Ctx, idOf, type PiRoamPrincipal, ThingsList, until, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";

/**
 * place 处的原生子代理是否启用，以服务端身份读取。
 *
 * 任务容器隐藏上级内容，容器内看不到这项设置，因此 place 须传容器的上级工作区，不能传容器本身。
 * 没有生效的设置（包括子代理插件停用）时返回 false。
 */
export async function nativeSubagents(root: Ctx<PiRoamPrincipal>, place: WorkspaceId): Promise<boolean> {
	const listed = await (await root.get(ThingsList, { workspace: place, kind: SubagentToolsKind.name, from: "" })).list.watch(root);
	// 由远到近排列。最近一个未隐藏的设置生效。
	const nearest = listed.value.rows.findLast((row) => !row.hidden);
	await listed.stop();
	const thing = nearest && idOf(SubagentToolsKind, nearest);
	if (!nearest || !thing) return false;
	const held = await root.get(SubagentToolsKind.contract, { workspace: nearest.from ?? place, thing });
	const tools = withTicks(held, "read");
	return tools !== undefined && (await until(tools.enabled, () => true, root));
}
