import {
	allow,
	type Context,
	type Ctx,
	checkValue,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	invalid,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Self,
	SessionId,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	RolePersons,
	ServerRuntime,
	serveSelections,
	Things,
	thingServer,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { directory, load } from "../core/config.ts";
import { openHub } from "../core/hub.ts";
import { personal, soleMember } from "../core/personal.ts";
import { gate } from "../core/policy.ts";
import { Archive, type Overview, type SessionLocation } from "./contract.ts";
import { ActivityFeed, Feed, Scan } from "./feed.ts";
import { Library } from "./library.ts";
import { Browse, type CurateTarget } from "./page-kind.ts";
import { chronicle } from "./plugin.ts";
import { RetentionRuntime } from "./retention-runtime.ts";
import { isSession } from "./store.ts";
import { LiveSessions } from "./sweep.ts";

/** 归档后不能读取 Workspace.info。类型由本机工作区记录证明，存在性还要核对上级未被移除。 */
async function localSession(root: Ctx<PiRoamPrincipal>, workspace: SessionId): Promise<SessionLocation["state"]> {
	const things = await root.get(Things, {});
	const restoring = () => until(things.restoring, () => true, root);
	if (await restoring()) return "unknown";
	const { kind } = await root.get(WorkspaceKindOf, { workspace });
	const name = await until(kind, () => true, root);
	const [found] = await things.archivedOf({ workspaces: [workspace] }, root);
	if (await restoring()) return "unknown";
	if (!found) return "missing";
	if (found.workspace !== workspace || name === null) return "unknown";
	if (name !== SessionWorkspace.name) return "other";
	return found.archived ? "archived" : "active";
}

export default defineFacet((host) => {
	const changing = new Set<string>();
	let library: Library | undefined;
	let retention: RetentionRuntime | undefined;
	const active = () => {
		if (!library || !retention) throw forbidden("编年史未就绪");
		return retention;
	};
	let state: Overview = {
		device: "",
		status: "disabled",
		grants: [],
		filtered: 0,
		lastSync: 0,
		pending: 0,
		problem: "",
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	};
	serveSelections(host, [LiveSessions]);
	contribute(host, chronicle.id("library"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(SessionRemoved, async (session) => retention?.receive(session));
		self.open(
			async (ctx) => {
				const { home, dataDir } = runtime.value;
				const dir = directory("chronicle", dataDir, home);
				let next: Library | undefined;
				let hub: ReturnType<typeof openHub<"chronicle">>;
				// 有 homes.json 时只用 Homes。打不开时停用归档，不改用 GitHub 配置。
				let homes = true;
				try {
					hub = openHub("chronicle", dir);
					homes = hub !== undefined;
					const source = hub ?? load("chronicle", dir);
					if (!source) return;
					next = new Library(source, { now: Date.now });
					await next.start(ctx.abortSignal);
					const transport = "config" in source ? ("repo" in source.config.target ? "github" : "folder") : "homes";
					const service = new RetentionRuntime({ library: next, archive: hub, dir, transport, runtime: () => runtime.value, ctx });
					retention = service;
					await service.start();
					library = next;
					return service;
				} catch {
					const service = retention;
					retention = undefined;
					if (service) await service.close();
					else await (next ?? hub)?.close();
					const transport = homes ? { transport: "homes" as const, devices: [] } : {};
					const problem = homes
						? "无法打开编年史，请检查 Homes 地址、设备令牌和数据库。"
						: "无法打开编年史，请检查设备配置、密钥和数据库。";
					state = { ...state, ...transport, status: "error", problem };
				}
			},
			async (service) => {
				retention = undefined;
				library = undefined;
				await service?.close();
			},
		);
	});
	// 每次读写都重新检查，成员或共享状态改变后立即停止采集。手动授权的会话只要求单人实例。
	const accessOf = (self: Pick<Self, "get" | "registry">, session: SessionId) => {
		const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
		const runtime = self.registry(ServerRuntime);
		return async (ctx: Context) => {
			const own = library?.covers(session, "archive") && (await runtime.value.host.root((root) => personal(root, session), ctx));
			const members = await until(people, () => true, ctx);
			return members.length === 1 ? { owner: own ? members[0] : undefined } : undefined;
		};
	};
	host.serve(
		Feed,
		(_params, _principal, { session }, self) => {
			const runtime = self.registry(ServerRuntime);
			const access = accessOf(self, session);
			// 名称读取失败时不提交标题，不影响归档。
			const nameOf = (ctx: Context) =>
				runtime.value.host
					.root(async (root) => {
						const { info } = await root.get(Workspace, { workspace: session });
						const { present, name } = await until(info, () => true, withAbortSignal(AbortSignal.timeout(3000), root));
						return present ? name : undefined;
					}, ctx)
					.catch(() => undefined);
			return {
				cursor: async ({ conversation }, ctx) => {
					const allowed = await access(ctx);
					return (allowed && library?.cursor(session, conversation, allowed.owner !== undefined)) ?? null;
				},
				append: async (batch, ctx) => {
					// 读取名称后再检查权限，避免等待期间授权或共享状态改变。
					const name = library?.homes && batch.messages.length > 0 ? await nameOf(ctx) : undefined;
					const allowed = await access(ctx);
					return (allowed && library?.append(session, batch, allowed.owner, name)) ?? null;
				},
			};
		},
		{
			accepts: { 2: { methods: { append: { args: (batch) => batch } } } },
			admit: (_, principal) =>
				constant(principal.kind === "worker" ? allow({ session: principal.session }) : deny("只接受本会话工作进程的消息")),
		},
	);
	// 未启用永久收录时，`from` 始终返回 null，工作进程不读取活动时间。
	host.serve(
		ActivityFeed,
		(_params, _principal, { session }, self) => {
			const access = accessOf(self, session);
			return {
				from: async (_, ctx) => {
					if (!library?.retention) return null;
					const allowed = await access(ctx);
					return (allowed && library?.surveyFrom(session, allowed.owner !== undefined)) ?? null;
				},
				report: async (survey, ctx) => {
					const allowed = await access(ctx);
					return (allowed && library?.surveyed(session, survey, allowed.owner !== undefined)) ?? false;
				},
			};
		},
		{
			admit: (_, principal) =>
				constant(principal.kind === "worker" ? allow({ session: principal.session }) : deny("只接受本会话工作进程的消息")),
		},
	);
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			const runtime = self.registry(ServerRuntime);
			const persons = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const current = () => {
				if (!library) throw forbidden("编年史未就绪");
				return library;
			};
			const locate = async (session: string, ctx: Context): Promise<SessionLocation["state"]> => {
				if (!isSession(session)) throw invalid("args", "会话 ID 无效");
				const signal = AbortSignal.timeout(3000);
				try {
					const state = await runtime.value.host.root(
						(root) => localSession(root, session as SessionId),
						withAbortSignal(signal, ctx),
					);
					return signal.aborted ? "unknown" : state;
				} catch {
					return "unknown";
				}
			};
			const agent = caller.kind === "agent" ? caller.session : undefined;
			/** 会话按全局授权检索时，确认它未共享。 */
			const reader = async (ctx: Context) =>
				agent !== undefined &&
				current().covers(agent, "read") &&
				(await runtime.value.host.root((root) => personal(root, agent), ctx));
			return {
				status: async (_, ctx) => {
					await check(ctx);
					return library ? active().status(library.status()) : state;
				},
				retention: async (_, ctx) => {
					await check(ctx);
					return active().owner.settings();
				},
				setRetention: async (args, ctx) => {
					await check(ctx);
					return active().owner.setSettings(args);
				},
				grant: async (args, ctx) => {
					await check(ctx);
					const session = args.session as SessionId;
					if (checkValue(SessionId, session) || changing.has(session)) throw invalid("args", "请检查会话 ID 或等上次变更完成");
					changing.add(session);
					try {
						const local = current();
						if (args.archive === "off" || !local.changesMode(args)) return active().status(local.grant(args));
						if ((await until(persons, () => true, ctx)).length !== 1) throw forbidden("只可在单人实例开启归档");
						return await runtime.value.host.root(async (root) => {
							const scanner = await root.get(Scan, { session }, { readyTimeout: 10000 });
							const boundary = args.archive === "new" ? await scanner.boundary({}, root) : undefined;
							if ((await until(persons, () => true, root)).length !== 1) throw forbidden("只可在单人实例开启归档");
							await check(root);
							if (current() !== local) throw invalid("args", "编年史已重新打开，请刷新后再授权");
							local.grant(args, boundary);
							// 授权已持久化。进程若在此时退出，下次启动会从服务端游标继续。
							await scanner.refresh({}, root).catch(() => {});
							await check(root);
							return active().status(current().status());
						}, ctx);
					} finally {
						changing.delete(session);
					}
				},
				defaults: async (args, ctx) => {
					await check(ctx);
					const local = current();
					const before = local.defaults;
					if ((args.archive && !before.archive) || (args.read && !before.read)) {
						if ((await runtime.value.host.root(soleMember, ctx)) === undefined) throw forbidden("只可在单人实例开启全局授权");
						await check(ctx);
						if (current() !== local) throw invalid("args", "编年史已重新打开，请刷新后再授权");
					}
					const changed = args.archive !== current().defaults.archive;
					current().setDefaults(args);
					if (changed) active().sweep.restart();
					return active().status(current().status());
				},
				inherit: async ({ session }, ctx) => {
					await check(ctx);
					if (changing.has(session)) throw invalid("args", "请等上次变更完成");
					current().inherit(session);
					if (current().defaults.archive) active().sweep.restart();
					return active().status(current().status());
				},
				rescan: async (_, ctx) => {
					await check(ctx);
					current().rescan();
					active().sweep.restart();
					return active().status(current().status());
				},
				locate: async ({ session }, ctx) => {
					await check(ctx);
					const state = await locate(session, ctx);
					await check(ctx);
					return { state };
				},
				forget: async ({ session }, ctx) => {
					await check(ctx);
					const local = current();
					if (changing.has(session)) throw invalid("args", "请等上次变更完成");
					changing.add(session);
					try {
						// 第 2 版允许首次收录前禁录本机会话。已有本机档案不要求 Pi 原会话仍存在。
						if (!local.recorded(session)) {
							const state = await locate(session, ctx);
							await check(ctx);
							if ((state !== "active" && state !== "archived") || local !== current())
								throw forbidden("未找到本机会话或本机来源的档案");
						}
						const status = local.forget(session);
						active().wake();
						return active().status(status);
					} finally {
						changing.delete(session);
					}
				},
				sync: async (_, ctx) => {
					await check(ctx);
					active().sync();
					return active().status(current().status());
				},
				search: async (args, ctx) => {
					await check(ctx, true);
					const allowed = await reader(ctx);
					return current().search(args, agent, allowed);
				},
				read: async (args, ctx) => {
					await check(ctx, true);
					const allowed = await reader(ctx);
					return current().read(args, agent, allowed);
				},
				path: async (args, ctx) => {
					await check(ctx, true);
					const allowed = await reader(ctx);
					return current().path(args, agent, allowed);
				},
			};
		},
	});
	// 浏览与收录管理各有独立权限，仅允许实例所有者访问，与代理检索权限无关。
	thingServer(host, Browse, {
		accepts: { 1: {} },
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			const persons = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const access = async (ctx: Context) => {
				if (caller.kind !== "person") throw forbidden("仅限实例所有者操作");
				const members = await until(persons, () => true, ctx);
				await check(ctx);
				return { owner: caller.person, members };
			};
			const curate = async (method: "keep" | "remove", args: CurateTarget, ctx: Context) => {
				const by = await access(ctx);
				if (changing.has(args.session) && args.device === library?.device) return { status: "stale" as const };
				const result = active().owner.curate(method, args, by);
				if (result.status === "removed") active().wake();
				return result;
			};
			return {
				keep: (args, ctx) => curate("keep", args, ctx),
				remove: (args, ctx) => curate("remove", args, ctx),
				sessions: async (args, ctx) => {
					await check(ctx);
					if (!library) return { ready: false, devices: [], sessions: [], more: false };
					return active().owner.sessions(args);
				},
				messages: async (args, ctx) => {
					const by = await access(ctx);
					if (args.direction === "around" && args.cursor === undefined) throw invalid("args", "定位消息时必须提供游标");
					if (!library) return { ready: false, messages: [], hasBefore: false, hasAfter: false };
					return active().owner.messages(args, by);
				},
				branch: async (args, ctx) => {
					const by = await access(ctx);
					if (args.direction === "around" && args.cursor === undefined) throw invalid("args", "定位消息时必须提供游标");
					if (!library) return { ready: false, messages: [], hasBefore: false, hasAfter: false, path: [], complete: false };
					return active().owner.branch(args, by);
				},
				connections: async (args, ctx) => {
					await access(ctx);
					return library ? active().owner.connections(args) : { links: [] };
				},
			};
		},
	});
});
