import {
	type Context,
	checkValue,
	contribute,
	defineFacet,
	forbidden,
	PI_WORKSPACE,
	SessionId,
	until,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, RolePersons, ServerRuntime, Things, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { directory, load } from "../core/config.ts";
import { openHub } from "../core/hub.ts";
import { personal } from "../core/personal.ts";
import { gate } from "../core/policy.ts";
import { Backoff } from "./backoff.ts";
import { deliver as place, serveCards } from "./card-access.ts";
import { serveCancelHandoff } from "./card-cancel.ts";
import { Inbox, type Overview, type Topic } from "./contract.ts";
import { HandoffPoint } from "./handoff-point.ts";
import { Mailbox } from "./mailbox.ts";
import { Reminders } from "./notice.ts";
import { courier } from "./plugin.ts";
import type { TaskBook } from "./task-book.ts";
import { serveReports, TaskDesk } from "./task-host-runtime.ts";
import { nativeSubagents } from "./work-switch.ts";

const UNOPENED = "无法为来信建立会话，请检查单人权限和默认会话设置。";
const UNDELIVERED = "提醒未送达，请检查授权会话是否可用、是否仅自己使用，以及实例是否只有一位成员。";

export default defineFacet((host) => {
	let box: Mailbox | undefined;
	let state: Overview = {
		device: "",
		status: "disabled",
		pending: 0,
		lastSync: 0,
		problem: "",
		route: { session: "", notify: false },
		peers: [],
		topics: [],
	};
	let warning = "";
	let revision = 0;
	let creating = "";
	let tasks: TaskDesk | undefined;
	serveReports(host, () => tasks?.host);
	serveCancelHandoff(host, (session) => (box && !tasks?.book?.isWorker(session) ? { box, revision } : undefined));
	serveCards(host, (session, ref) => {
		if (ref.kind === "task") {
			const task = tasks?.book?.card(session, ref.id);
			return task ? { kind: "task", task } : undefined;
		}
		const letter = box?.card(ref.id, session);
		return letter && { kind: "mail", letter };
	});
	contribute(host, courier.id("post"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
		const things = self.get(Things, {});
		self.open(
			async (ctx) => {
				const { home, dataDir } = runtime.value;
				let hub: ReturnType<typeof openHub<"courier">>;
				let next: Mailbox | undefined;
				// 有 homes.json 时只用 Homes。打不开时停用信箱，不改用旧模式。
				let homes = false;
				try {
					const dir = directory("courier", dataDir, home);
					homes = true;
					hub = openHub("courier", dir);
					homes = hub !== undefined;
					if (hub)
						next = new Mailbox(
							hub,
							[],
							() => people.value.length === 1,
							(session) => runtime.value.host.root((root) => personal(root, session as SessionId), ctx),
						);
					else {
						const setup = load("courier", dir);
						if (!setup) return;
						next = new Mailbox(setup, Object.keys(setup.config.trusted));
					}
					await next.journal.start(30000, ctx.abortSignal);
					next.baseline();
					box = next;
				} catch {
					await (next?.journal ?? hub)?.close();
					const transport = homes ? { transport: "homes" as const, devices: [] } : {};
					const problem = homes
						? "无法打开信箱，请检查 Homes 地址、设备令牌和数据库。"
						: "无法打开信箱，请检查设备配置、密钥和数据库。";
					state = { ...state, ...transport, status: "error", problem };
					return;
				}
				const active = next;
				if (hub) {
					const enabled = () => !!active.route.topics && active.route.notify;
					const dir = directory("courier", dataDir, home);
					tasks = new TaskDesk({ mail: hub, dir, host: runtime.value.host, enabled, native: nativeSubagents, ctx });
				}
				const openings = new Backoff();
				const reminders = new Reminders();
				const open = async (topic: Topic, generation: number) => {
					creating = topic.id;
					try {
						const workspace = await things.pi({}, ctx);
						const person = await things.owner({}, ctx);
						const members = await until(people, () => true, ctx);
						if (members.length !== 1 || members[0] !== person) throw new Error();
						if (revision !== generation || !active.route.topics) return;
						// 标题仅供人识别。不同任务可以同名，路由只认签名信件中的主题编号。
						const made = await makeWorkspace(
							things,
							SessionWorkspace,
							{
								workspace,
								name: `信使 · ${topic.title}`,
								input: { shared: false },
								by: { kind: "person", person },
							},
							ctx,
						);
						active.autoLink(topic.id, made.workspace);
					} finally {
						creating = "";
					}
				};
				// 先建空会话，再投递。关闭提醒时只显示卡片，不唤醒模型。一个已归档或暂时离线的会话不阻挡其余任务。
				const deliver = async (generation: number) => {
					let problem = "";
					if (active.route.topics) {
						const topics = active.autoTopics();
						const due = topics.filter(({ id }) => !openings.waiting(id, generation));
						if (due.length < topics.length) problem = UNOPENED;
						for (const topic of due.slice(0, 2)) {
							if (generation !== revision || ctx.abortSignal?.aborted) return;
							try {
								await open(topic, generation);
								openings.clear(topic.id);
							} catch {
								problem = UNOPENED;
								openings.failed(topic.id, generation);
							}
						}
					}
					const current = () => generation === revision && !ctx.abortSignal?.aborted;
					if (
						current() &&
						reminders.tick(active, generation, (card, valid) => place(runtime.value.host, card, valid, ctx), current)
					)
						problem = UNDELIVERED;
					if (generation === revision) warning = problem;
				};
				let running: Promise<void> | undefined;
				const timer = setInterval(() => {
					if (!running && !ctx.abortSignal?.aborted) {
						const generation = revision;
						running = deliver(generation)
							.catch(() => {
								if (generation === revision) warning = "无法投递信件，请检查会话和信箱配置。";
							})
							.finally(() => {
								running = undefined;
							});
					}
				}, 3000);
				return async () => {
					clearInterval(timer);
					await running;
					await reminders.close();
					await tasks?.close();
					tasks = undefined;
					await active.journal.close();
				};
			},
			async (stop) => {
				box = undefined;
				await stop?.();
			},
		);
	});
	thingServer(host, Inbox, {
		accepts: { 2: {}, 3: {} },
		implement: ({ self, caller }) => {
			const check = gate(caller, self);
			const runtime = self.registry(ServerRuntime);
			const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const agent = caller.kind === "agent" ? caller.session : undefined;
			const current = () => {
				if (!box) throw forbidden("信箱未就绪");
				return box;
			};
			const requirePersonal = async (session: SessionId, ctx: Context) => {
				if (
					!session ||
					checkValue(SessionId, session) ||
					!(await runtime.value.host.root((root) => personal(root, session), ctx))
				) {
					throw forbidden("请指定单人实例中仅自己使用的有效会话");
				}
			};
			const access = async <T>(ctx: Context, run: (active: Mailbox) => T) => {
				const generation = revision;
				await check(ctx, true);
				if (agent !== undefined) {
					if (tasks?.book?.isWorker(agent)) throw forbidden("任务会话不能收发信件");
					if (current().route.topics) await requirePersonal(agent, ctx);
					if (generation !== revision || people.value.length !== 1) throw forbidden("授权已变更，请重新检查会话权限");
					current().authorize(agent);
				}
				return run(current());
			};
			const point = async (ctx: Context, initiating: boolean) => {
				const session = agent;
				if (!session) throw forbidden("请在任务会话中交接");
				const generation = revision;
				const active = await access(ctx, (active) => active);
				// 推进已有交接时，断线由 Mailbox.respond 拒绝并登记。这里仍先核对身份和主对话。
				if (!active.route.topics || !active.route.notify || (initiating && !active.fresh()))
					throw forbidden("请开启按任务分信和新来信提醒，并连接支持自动交接的 Homes 服务");
				const location = await runtime.value.host.root(async (root) => {
					const worker = await root.get(HandoffPoint, { session }, { readyTimeout: 10000 });
					return worker.current({ initiating }, root);
				}, ctx);
				if (generation !== revision || active !== current()) throw forbidden("授权已变更，请重新核对交接");
				return { session, ...location };
			};
			const ready = () => {
				const book = tasks?.book;
				if (!tasks || !book) throw forbidden("跨设备任务不可用，请确认使用的 Homes 服务支持任务");
				return { desk: tasks, book };
			};
			/** 只有仅自己使用的会话可以派发和查看任务。starts 表示会让对方开始新的执行。 */
			const taskCall = async <T>(ctx: Context, starts: boolean, run: (book: TaskBook, session: string) => T) => {
				const generation = revision;
				await check(ctx, true);
				if (agent === undefined) throw forbidden("请在会话中让代理派发和查看任务");
				const { desk, book } = ready();
				if (book.isWorker(agent)) throw forbidden("任务会话不能派发或查看其他任务");
				await requirePersonal(agent, ctx);
				if (starts && !(await desk.native(agent, ctx))) throw forbidden("Pi Roam 的子代理已关闭，不能派发任务");
				if (generation !== revision || people.value.length !== 1 || ready().book !== book)
					throw forbidden("授权已变更，请重新检查会话权限");
				if (starts && !tasks?.enabled()) throw forbidden("请先由所有者开启按任务分信和新来信提醒");
				const result = run(book, agent);
				desk.host?.wake();
				return result;
			};
			/** 汇总信件、投递和任务的状态，供设置页显示。 */
			const overview = (): Overview => {
				const info = box?.status() ?? state;
				const problem = info.problem || warning || tasks?.problem || "";
				return { ...info, status: problem && info.status === "ready" ? "error" : info.status, problem };
			};
			const taskAccess = () => {
				const enabled = !!tasks?.enabled();
				return tasks?.book?.access(enabled, current().journal.peers) ?? { supported: false, enabled, peers: [] };
			};
			return {
				status: async (_, ctx) => {
					await check(ctx);
					return overview();
				},
				route: async (args, ctx) => {
					await check(ctx);
					const session = args.session as SessionId;
					if (args.topics && (session || (await until(people, () => true, ctx)).length !== 1)) {
						throw forbidden("按任务分信只适用于单人实例，请清空固定会话");
					}
					if (session && (args.notify || session !== current().route.session)) {
						const valid =
							!checkValue(SessionId, session) &&
							(await runtime.value.host.root(
								async (root) => (await root.get(WorkspaceKindOf, { workspace: session })).kind.value === SessionWorkspace.name,
								ctx,
							));
						if (!valid) throw forbidden("找不到目标会话，请检查会话链接或 UUID");
					}
					await check(ctx);
					if (session && tasks?.book?.isWorker(session)) throw forbidden("任务会话不能用作固定会话");
					// 停用前先撤销任务授权。重新开启后须由所有者再次授权，不会补跑旧任务。
					if (!args.topics || !args.notify) tasks?.book?.suspend();
					const result = current().configure(args);
					revision++;
					tasks?.host?.wake();
					warning = "";
					return result;
				},
				link: async (args, ctx) => {
					await check(ctx);
					await requirePersonal(args.session as SessionId, ctx);
					await check(ctx);
					if (tasks?.book?.isWorker(args.session)) throw forbidden("任务会话不能绑定信件主题");
					if (args.topic === creating) throw forbidden("正在为此主题建立会话，请稍后重试");
					const result = current().link(args);
					revision++;
					warning = "";
					return result;
				},
				sync: async (_, ctx) => {
					await check(ctx);
					// 失败原因由 status 报告。
					void current()
						.journal.sync()
						.catch(() => {});
					tasks?.sync();
					return overview();
				},
				list: (args, ctx) => access(ctx, (active) => active.list(args, agent)),
				send: (args, ctx) => access(ctx, (active) => active.send(args, agent)),
				handoffAccess: async (_, ctx) => {
					await check(ctx);
					return box?.handoffAccess() ?? { supported: false, enabled: false, peers: [] };
				},
				handoffPolicy: async (args, ctx) => {
					await check(ctx);
					const result = current().handoffPolicy(args);
					revision++;
					return result;
				},
				handoff: async (args, ctx) => {
					const source = await point(ctx, true);
					return access(ctx, (active) => active.handoff(args, source.session, source));
				},
				handoffStatus: (args, ctx) =>
					access(ctx, (active) => {
						if (!agent) throw forbidden("请在任务会话中核对交接");
						return active.handoffStatus(args.id, agent);
					}),
				respond: async (args, ctx) => {
					const { id, action } = args;
					if (!agent || !["ready", "release", "take"].includes(action)) return access(ctx, (active) => active.respond(args, agent));
					const offer = await access(ctx, (active) => !!active.card(id, agent) && active.offered(id));
					const location = offer ? await point(ctx, false) : undefined;
					return access(ctx, (active) => {
						const letter = active.respond(args, agent, location);
						if (!offer || action !== "take") return letter;
						return active.waitForTake(
							id,
							() =>
								access(ctx, (box) => {
									if (active !== box) throw forbidden("信箱已变更，请重新核对交接");
									return box.finishTake(id, agent);
								}),
							ctx.abortSignal,
						);
					});
				},
				spawn: (args, ctx) => taskCall(ctx, true, (book, session) => book.spawn(session, args)),
				followup: (args, ctx) => taskCall(ctx, true, (book, session) => book.followup(session, args)),
				stop: (args, ctx) => taskCall(ctx, false, (book, session) => book.stop(session, args)),
				tasks: (args, ctx) => taskCall(ctx, false, (book, session) => book.list(session, args)),
				taskAccess: async (_, ctx) => {
					await check(ctx);
					return taskAccess();
				},
				taskPolicy: async (args, ctx) => {
					await check(ctx);
					const { desk, book } = ready();
					if ((args.send || args.receive) && !tasks?.enabled()) throw forbidden("请先开启按任务分信和新来信提醒");
					book.policy(args);
					desk.host?.wake();
					return taskAccess();
				},
			};
		},
	});
});
