import type { Context } from "@earendil-works/pi-roam/v1";
import type { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import type { Hub } from "../core/homes.ts";
import type { Overview, Transport } from "./contract.ts";
import type { Library } from "./library.ts";
import { RetentionLink } from "./retention-link.ts";
import { RetentionOwner } from "./retention-owner.ts";
import { RetentionRunner } from "./retention-runner.ts";
import { roamSessions, Sweep } from "./sweep.ts";

type Options = {
	library: Library;
	archive?: Hub<"chronicle">;
	dir: string;
	transport: Transport;
	runtime: () => ServerRuntime;
	ctx: Context;
};

/** 随服务端实例打开和关闭。档案通道持有本机库，须在补录、调度和永久标记同步都停止后再关闭。 */
export class RetentionRuntime {
	readonly owner: RetentionOwner;
	readonly sweep: Sweep;
	readonly #options: Options;
	readonly #link?: RetentionLink;
	#runner?: RetentionRunner;
	#missed = false;

	constructor(options: Options) {
		this.#options = options;
		const { dir, archive, library, transport, runtime, ctx } = options;
		if (archive) {
			this.#link = new RetentionLink({
				dir,
				archive,
				allowed: (session) => library.retention?.canPublish(session) === true,
				changed: () => this.#runner?.wake(),
			});
		}
		this.owner = new RetentionOwner(library, transport, {
			state: (device, session) => {
				// 待发标记来自本机队列。服务端能力未确认时，不能把以前缓存的确认当作当前服务已收到。
				const state = this.#link?.state(device, session) ?? "unknown";
				return state === "confirmed" && !archive?.supportsRetention?.() ? "unknown" : state;
			},
		});
		this.sweep = new Sweep(library, roamSessions(runtime), ctx);
	}

	async start() {
		const { library, runtime, ctx } = this.#options;
		const link = this.#link;
		await link?.start(ctx.abortSignal);
		ctx.abortSignal?.throwIfAborted();
		this.sweep.restart();
		this.#runner = new RetentionRunner({ library, link, runtime, ctx });
	}

	/** Pi 会重试失败的清理步骤。本机记不下通知时保留档案，不影响原会话的删除。 */
	receive(session: string) {
		try {
			this.#options.library.retention?.receive(session);
			this.#runner?.wake();
		} catch {
			this.#missed = true;
		}
	}

	wake() {
		this.#runner?.wake();
	}

	sync() {
		void this.#options.library.sync();
		this.#link?.sync();
		this.wake();
	}

	status(overview: Overview): Overview {
		const link = this.#link?.status();
		const runner = this.#runner;
		const pending = overview.pending + (link?.pending ?? 0);
		const issue = runner?.problem;
		const archive = this.#options.archive;
		const unsupported = archive?.live?.() && !archive.supportsRetention?.();
		const problem = [
			overview.problem,
			link?.problem,
			issue,
			runner?.pending ? `有 ${runner.pending} 个会话的档案等待核实，暂时保留。` : "",
			this.#missed ? "未能记录原会话的删除通知，档案已保留，请在来源设备上核对。" : "",
		]
			.filter(Boolean)
			.join(" ");
		// 旧服务不提供永久标记。等待核实原会话删除时仍提示保留原因，不把它计作发送失败。
		const failed = this.#missed || link?.problem || (issue && !(unsupported && runner?.pending));
		const status = overview.status === "ready" && failed ? "error" : overview.status;
		return { ...overview, pending, problem, status };
	}

	async close() {
		const { library } = this.#options;
		let failed = false;
		for (const stop of [() => this.#runner?.stop(), () => this.#link?.close(), () => this.sweep.stop(), () => library.close()]) {
			try {
				await stop();
			} catch {
				failed = true;
			}
		}
		if (failed) throw new Error("编年史未能正常关闭，请检查本机缓存。");
	}
}
