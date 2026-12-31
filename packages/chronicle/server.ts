import {
	allow,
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
import { RolePersons, ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { directory, load } from "../core/config.ts";
import { gate } from "../core/policy.ts";
import { Archive, type Overview } from "./contract.ts";
import { Feed, Scan } from "./feed.ts";
import { Library } from "./library.ts";
import { chronicle } from "./plugin.ts";

export default defineFacet((host) => {
	const changing = new Set<string>();
	let library: Library | undefined;
	let state: Overview = { device: "", status: "disabled", grants: [], filtered: 0, lastSync: 0, pending: 0, problem: "" };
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
					return next;
				} catch {
					await next?.close();
					state = { ...state, status: "error", problem: "无法打开编年史，请检查设备配置、密钥和数据库。" };
				}
			},
			async (active) => {
				library = undefined;
				await active?.close();
			},
		);
	});
	host.serve(
		Feed,
		(_params, _principal, { session }, self) => {
			const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			return {
				cursor: async ({ conversation }, ctx) =>
					(await until(people, () => true, ctx)).length === 1 ? (library?.cursor(session, conversation) ?? null) : null,
				append: async (batch, ctx) =>
					(await until(people, () => true, ctx)).length === 1 ? (library?.append(session, batch) ?? null) : null,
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
					return current().search(args, agent);
				},
				read: async (args, ctx) => {
					await check(ctx, true);
					return current().read(args, agent);
				},
			};
		},
	});
});
