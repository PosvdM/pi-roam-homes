import {
	allow,
	type Context,
	checkValue,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	invalid,
	PI_WORKSPACE,
	SessionId,
	until,
} from "@earendil-works/pi-roam/v1";
import { RolePersons, ServerRuntime, serveSelections, thingServer } from "@earendil-works/pi-roam/v1/server";
import { directory, load } from "../core/config.ts";
import { personal, soleMember } from "../core/personal.ts";
import { gate } from "../core/policy.ts";
import { Archive, type Overview } from "./contract.ts";
import { Feed, Scan } from "./feed.ts";
import { Library } from "./library.ts";
import { chronicle } from "./plugin.ts";
import { LiveSessions, roamSessions, Sweep } from "./sweep.ts";

export default defineFacet((host) => {
	const changing = new Set<string>();
	let library: Library | undefined;
	let sweep: Sweep | undefined;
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
		self.open(
			async (ctx) => {
				const { home, dataDir } = runtime.value;
				let next: Library | undefined;
				try {
					const setup = load("chronicle", directory("chronicle", dataDir, home));
					if (!setup) return;
					next = new Library(setup);
					await next.journal.start(180000, ctx.abortSignal);
					library = next;
					const backfill = new Sweep(
						next,
						roamSessions(() => runtime.value),
						ctx,
					);
					sweep = backfill;
					// 继续上次未完成的补录。全局归档关闭时不扫描。
					backfill.restart();
					return { library: next, sweep: backfill };
				} catch {
					await next?.close();
					state = { ...state, status: "error", problem: "无法打开编年史，请检查设备配置、密钥和数据库。" };
				}
			},
			async (active) => {
				library = undefined;
				sweep = undefined;
				await active?.sweep.stop();
				await active?.library.close();
			},
		);
	});
	host.serve(
		Feed,
		(_params, _principal, { session }, self) => {
			const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const runtime = self.registry(ServerRuntime);
			// 每次读写都重新检查，成员或共享状态改变后立即停止采集。手动授权的会话只要求单人实例。
			const access = async (ctx: Context) => {
				const own = library?.covers(session, "archive") && (await runtime.value.host.root((root) => personal(root, session), ctx));
				const members = await until(people, () => true, ctx);
				return members.length === 1 ? { owner: own ? members[0] : undefined } : undefined;
			};
			return {
				cursor: async ({ conversation }, ctx) => {
					const allowed = await access(ctx);
					return (allowed && library?.cursor(session, conversation, allowed.owner !== undefined)) ?? null;
				},
				append: async (batch, ctx) => {
					const allowed = await access(ctx);
					return (allowed && library?.append(session, batch, allowed.owner)) ?? null;
				},
			};
		},
		{
			admit: (_, principal) =>
				constant(principal.kind === "worker" ? allow({ session: principal.session }) : deny("只接受本会话工作进程的消息")),
		},
	);
	thingServer(host, Archive, {
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			const runtime = self.registry(ServerRuntime);
			const persons = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const current = () => {
				if (!library) throw forbidden("编年史未就绪");
				return library;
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
					return library?.status() ?? state;
				},
				grant: async (args, ctx) => {
					await check(ctx);
					const session = args.session as SessionId;
					if (checkValue(SessionId, session) || changing.has(session)) throw invalid("args", "请检查会话 ID 或等上次变更完成");
					changing.add(session);
					try {
						if (args.archive === "off" || !current().changesMode(args)) return current().grant(args);
						if ((await until(persons, () => true, ctx)).length !== 1) throw forbidden("只可在单人实例开启归档");
						return await runtime.value.host.root(async (root) => {
							const scanner = await root.get(Scan, { session }, { readyTimeout: 10000 });
							const boundary = args.archive === "new" ? await scanner.boundary({}, root) : undefined;
							await check(root);
							const status = current().grant(args, boundary);
							// 授权已持久化。进程若在此时退出，下次启动会从服务端游标继续。
							await scanner.refresh({}, root).catch(() => {});
							return status;
						}, ctx);
					} finally {
						changing.delete(session);
					}
				},
				defaults: async (args, ctx) => {
					await check(ctx);
					const before = current().defaults;
					if ((args.archive && !before.archive) || (args.read && !before.read)) {
						if ((await runtime.value.host.root(soleMember, ctx)) === undefined) throw forbidden("只可在单人实例开启全局授权");
					}
					const changed = args.archive !== current().defaults.archive;
					current().setDefaults(args);
					if (changed) sweep?.restart();
					return current().status();
				},
				inherit: async ({ session }, ctx) => {
					await check(ctx);
					if (changing.has(session)) throw invalid("args", "请等上次变更完成");
					current().inherit(session);
					if (current().defaults.archive) sweep?.restart();
					return current().status();
				},
				rescan: async (_, ctx) => {
					await check(ctx);
					current();
					sweep?.restart();
					return current().status();
				},
				forget: async ({ session }, ctx) => {
					await check(ctx);
					return current().forget(session);
				},
				sync: async (_, ctx) => {
					await check(ctx);
					void current().journal.sync();
					return current().status();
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
			};
		},
	});
});
