import {
	type Context,
	PI_WORKSPACE,
	reportError,
	SelectionList,
	type SessionId,
	sessionOf,
	sleep,
	type WorkspaceId,
	withAbortSignal,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { personal } from "../core/personal.ts";
import { Scan } from "./feed.ts";
import type { Library } from "./library.ts";
import { chronicle } from "./plugin.ts";

/** 所有工作区中未归档的会话，按 ID 排序。 */
export const LiveSessions = chronicle.selection("live-sessions", { kinds: [SessionWorkspace], depth: "everything", sort: [] });

const AT_ONCE = 2;
// 由补录启动、尚未退出的工作进程上限。
const MAX_WORKERS = 4;
const SESSION_MS = 120_000;
// 采集端最多用约 30 秒确认空闲并退出。超过此时间仍未退出的进程通常正由用户使用。
const SLOT_MS = 60_000;

/** 补录所需的 Roam 操作，测试时可替换。 */
export type Sessions = {
	list(context: Context): Promise<string[]>;
	personal(session: string, context: Context): Promise<boolean>;
	/** 当前有工作进程的会话。 */
	running(context: Context): Promise<ReadonlySet<string>>;
	/** 等待会话采集完毕，返回是否已开启采集。 */
	collect(session: string, release: boolean, context: Context): Promise<boolean>;
};

export function roamSessions(runtime: () => ServerRuntime): Sessions {
	return {
		list: (context) =>
			runtime().host.root(async (root) => {
				const held = await root.get(SelectionList, {
					screen: chronicle.id("sweep"),
					selection: LiveSessions.name,
					workspace: PI_WORKSPACE,
				});
				// 列表只在有人关注时才有窗口，每次多取一页。
				const followed = await held.list.watch(root);
				followed.start(async () => {});
				try {
					while (held.list.value.moreAfter) await held.more(root);
					return held.list.value.rows.map(({ row }) => sessionOf(row as WorkspaceId));
				} finally {
					await followed.stop();
				}
			}, context),
		personal: (session, context) => runtime().host.root((root) => personal(root, session as SessionId), context),
		running: async (context) => {
			const state = (await runtime().runner(context))?.state() ?? {};
			return new Set(Object.keys(state).filter((session) => state[session as SessionId].status !== "failed"));
		},
		collect: (session, release, context) =>
			runtime().host.root(
				async (root) =>
					(await root.get(Scan, { session: session as SessionId }, { readyTimeout: 60_000 })).collect({ release }, root),
				withAbortSignal(AbortSignal.timeout(SESSION_MS), context),
			),
	};
}

/** 按全局授权补录存量会话。完成情况保存在本地库中，中断、重启或重试后只处理剩下的会话。 */
export class Sweep {
	readonly #library: Library;
	readonly #sessions: Sessions;
	readonly #context: Context;
	readonly #woken = new Set<string>();
	readonly #collecting = new Set<string>();
	readonly #slotMs: number;
	/** 开始采集，或最近一次占用名额的采集结束的时间。等待名额的时限由此算起。 */
	#moved = 0;
	#cancel = () => {};
	#task: Promise<void> = Promise.resolve();
	constructor(library: Library, sessions: Sessions, context: Context, slotMs = SLOT_MS) {
		this.#library = library;
		this.#sessions = sessions;
		this.#context = context;
		this.#slotMs = slotMs;
	}
	/** 中止当前的补录。全局归档开启，或有被拒内容等待重新提交时重新开始。 */
	restart() {
		this.#cancel();
		const { context, cancel } = withCancel(this.#context);
		this.#cancel = cancel;
		const on = this.#library.defaults.archive || this.#library.retrying().size > 0;
		this.#library.progress = { total: 0, done: 0, failed: 0, running: on };
		const progress = this.#library.progress;
		const previous = this.#task;
		this.#task = (async () => {
			await previous;
			try {
				if (on) await this.#run(progress, context);
			} catch (error) {
				if (!stopped(context)) {
					progress.failed++;
					reportError("chronicle: sweep failed", new Error(error instanceof Error ? error.name : "error"), context);
				}
			} finally {
				progress.running = false;
				cancel();
			}
		})();
	}
	/** 等待当前的补录结束。 */
	settled() {
		return this.#task;
	}
	async stop() {
		this.#cancel();
		await this.#task;
	}
	async #run(progress: Library["progress"], context: Context) {
		const library = this.#library;
		const queue: string[] = [];
		const retrying = library.retrying();
		// 排队期间授权或共享状态可能已变，采集前会再次检查。手动授权的会话由所有者决定，不要求未共享。
		const eligible = async (session: string) =>
			retrying.has(session)
				? library.retrying().has(session)
				: library.covers(session, "archive") && (await this.#sessions.personal(session, context));
		for (const session of await this.#sessions.list(context)) {
			if (stopped(context)) return;
			try {
				if (!(await eligible(session))) continue;
				if (!retrying.has(session) && library.scanned(session)) progress.done++;
				else queue.push(session);
			} catch {
				if (stopped(context)) return;
				progress.failed++;
			}
			progress.total++;
		}
		this.#moved = performance.now();
		const lane = async () => {
			for (let session = queue.shift(); session !== undefined && !stopped(context); session = queue.shift()) {
				try {
					if ((await eligible(session)) && (await this.#collect(session, context))) {
						if (stopped(context)) return;
						library.markScanned(session);
						progress.done++;
					} else progress.total--;
				} catch {
					if (stopped(context)) return;
					progress.failed++;
				}
			}
		};
		await Promise.all(Array.from({ length: AT_ONCE }, lane));
	}
	async #collect(session: string, context: Context) {
		for (;;) {
			const running = await this.#sessions.running(context);
			// 刚启动的工作进程可能还没有出现在 Roam 的状态中，采集结束后才能据此判断它已退出。
			for (const id of this.#woken) if (!running.has(id) && !this.#collecting.has(id)) this.#woken.delete(id);
			// 用户正在使用的会话已有工作进程，不受上限约束，也不提前退出。
			if (running.has(session)) return this.#sessions.collect(session, this.#woken.has(session), context);
			if (this.#woken.size < MAX_WORKERS) break;
			// 不结束用户正在使用的进程，也不超出上限启动新进程。其余会话计为失败，留待重试。
			if (this.#collecting.size === 0 && performance.now() - this.#moved > this.#slotMs) throw new Error("没有空闲的进程名额");
			await sleep(500, context);
		}
		this.#woken.add(session);
		this.#collecting.add(session);
		try {
			return await this.#sessions.collect(session, true, context);
		} finally {
			this.#collecting.delete(session);
			this.#moved = performance.now();
		}
	}
}

function stopped(context: Context) {
	return context.abortSignal?.aborted === true;
}
