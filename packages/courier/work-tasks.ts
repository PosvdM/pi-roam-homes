import {
	type Context,
	type Ctx,
	isChordError,
	obj,
	type PiRoamPrincipal,
	type Reference,
	type RegistryValue,
	sessionOf,
	sleep,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import {
	AssistantEntry,
	type ConversationId,
	chord,
	defineDoc,
	defineSignal,
	defineTask,
	LiveDoc,
	type SettledSubmissionRecord,
	SubmissionSettled,
	type TaskId,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import type { Holding, KnownSettings, OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { stopConversation } from "@earendil-works/pi-roam/v1/worker/sessions";
import { courier } from "./plugin.ts";
import { Reports, WORK_NOTICES, WORK_TEXT_MAX, WorkEntry, type WorkReport } from "./work-contract.ts";
import { clean, idle, isolated } from "./work-guard.ts";

/** limit 是每轮运行时限，poll 是运行期间复查授权和隔离的间隔，单位均为毫秒。 */
export type WorkTimes = { readonly limit: number; readonly poll: number };
export const WORK_TIMES: WorkTimes = { limit: 10 * 60_000, poll: 5000 };

type Unit = {
	task: string;
	conversation: ConversationId;
	cancelled: boolean;
	/** 首次投递时的模型设置。 */
	model?: string;
	rounds: { [round: string]: { digest: string; carrier: TaskId } };
};
/** 每个容器只有一个任务。登记、轮次、执行对话和投递任务在同一次提交中写入。 */
export const UnitDoc = defineDoc<{ unit: Unit | null }>({
	kind: courier.id("work-unit"),
	version: 1,
	scope: "session",
	initial: () => ({ unit: null }),
	checkpointWhen: () => true,
});

export type Sources = {
	readonly settings: RegistryValue<SessionSettings | undefined | null>;
	readonly harness: RegistryValue<OpenHarness | undefined>;
	readonly held: RegistryValue<Holding | undefined | null>;
	readonly times: WorkTimes;
};

/** 执行对话的锚任务。对话由任务拥有，才能登记为子代理；主对话的停止不会波及它。 */
export const Anchor = defineTask<null, { phase: "done" }, null>({
	name: courier.id("work-anchor"),
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type Input = { task: string; round: string; to: ConversationId; name: string; text: string; queued: boolean };
type Outcome = Pick<WorkReport, "kind" | "text">;
type State =
	| { phase: "queue" }
	| { phase: "turn" }
	| { phase: "register"; tries: number }
	| { phase: "deliver"; tries: number }
	| { phase: "run"; deadline: number }
	| { phase: "halt"; outcome: Outcome; tries: number }
	| { phase: "report"; outcome: Outcome; tries: number };
type Runtime = TaskRuntime<Input, State, null, object>;

const SETTLED = "settled";
/** 运行期间查看结算的间隔。 */
const STEP = 250;
/** 上一轮已结束。宿主会把同时排队的输入合并成一次运行，因此逐轮投递，使每轮各有一个回答。 */
const Turn = defineSignal({ name: courier.id("work-turn"), version: 1, schema: obj({}) });
const TURN = "turn";

const NOTICE: { readonly [K in keyof typeof WORK_NOTICES]: Outcome } = WORK_NOTICES;
// 只给模型看。界面显示条目中的原文。
const PREFACE =
	"这是另一台设备经信使派来的任务，接收设备已授权执行。你没有任何工具，只能直接写出回答，回答会自动送回对方。不要描述本机环境。资料不足时，写明还需要什么。\n\n任务：\n";

/** 固定请求 ID。进程重启后再次投递，只会收到一次。 */
const requestOf = (carrier: TaskId) => `${courier.id("work")}:${carrier}`;
const refused = (error: unknown) => isChordError(error, "forbidden") || isChordError(error, "invalid");

/** 取得会话的运行环境，等它可以开始工作。 */
export async function opened(harness: Sources["harness"], context: Context) {
	const open = await until(harness, (value) => value !== undefined, context);
	if (!open) throw new Error("信使：会话尚未就绪");
	await open.ready(context);
	return open;
}

/** 中断对话中排队和运行的输入。 */
export async function halt(open: OpenHarness, conversation: ConversationId, context: Context) {
	const queued = await open.durable.commit(async (tx) => {
		const { unit } = await tx.doc(UnitDoc);
		const ids = [];
		for (const { carrier } of Object.values(unit?.rounds ?? {})) {
			const input = await tx.submissionByRequest(conversation, requestOf(carrier));
			if (input?.status === "queued") ids.push(input.id);
		}
		return ids;
	}, context);
	for (const id of queued) await open.durable.abortSubmission(id, context, conversation);
	if ((await open.durable.snapshot(LiveDoc, conversation, context))?.run !== undefined)
		await stopConversation(open, conversationKey(conversation), context);
}

/** 一轮任务的投递任务：登记子代理、投递正文、等待结算、回传。各阶段均持久化，进程重启后从当前阶段继续。 */
export function carrier({ settings, harness, held, times }: Sources) {
	const own = async (to: ConversationId, context: Context) => {
		const known = (await until(settings, (value) => value?.known === true, context)) as KnownSettings;
		return known.conversations.get(conversationKey(to));
	};
	const reports = <T>(run: (ref: Reference<typeof Reports>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context) =>
		chord(async (ctx) => {
			const here = harness.value?.objects?.here;
			if (!here) throw new Error("信使：会话尚未就绪");
			return run(await ctx.get(Reports, { session: sessionOf(here.info.value.workspace) }), ctx);
		}, context);
	/** 依次核对隔离、子代理设置、对话历史和授权，返回不能继续的原因。暂时无法判断时抛错，由调用方重试。 */
	const blocked = async ({ task, round, to }: Input, runtime: Runtime, context: Context) => {
		await opened(harness, context);
		const alone = isolated(held.value);
		if (alone === undefined) throw new Error("信使：暂时无法确认任务容器的状态");
		const agent = await own(to, context);
		// 工具名单须为空，且没有归档、工作目录、压缩设置和模型改动。
		const plain = agent?.tools?.length === 0 && !agent.archived && !agent.location && !agent.compaction && !agent.reply;
		let intact = alone && (agent?.name === undefined || plain);
		await runtime.commit(async (tx) => {
			const { unit } = await tx.doc(UnitDoc);
			if (unit?.model !== undefined && unit.model !== JSON.stringify(agent?.model ?? null)) intact = false;
			intact &&= await clean(tx, to);
			return undefined;
		}, context);
		if (!intact) return NOTICE.changed;
		try {
			return (await reports((ref, ctx) => ref.lease({ task, round }, ctx), context)) ? undefined : NOTICE.unauthorized;
		} catch (error) {
			if (refused(error)) return NOTICE.unauthorized;
			throw error;
		}
	};
	/** 转入回传。会话被改动后，任务不再接受新轮次。 */
	const reporting = async (tx: Tx, outcome: Outcome) => {
		// 中断后转来的原因从存储中读出，只能按内容比较。
		if (outcome.text === NOTICE.changed.text) await cancel(tx);
		return { status: "running", checkpoint: { phase: "report", outcome, tries: 0 } } as const;
	};
	/** 执行 run。出错时退避重试；会话关闭引起的中断留给下次启动。 */
	const attempt = async (
		runtime: Runtime,
		state: Extract<State, { tries: number }>,
		context: Context,
		run: () => Promise<void>,
	) => {
		try {
			await run();
		} catch (error) {
			if (runtime.signal.aborted) throw error;
			runtime.report(error);
			const wait = Math.min(60_000, 250 * 2 ** state.tries);
			await runtime.sleepUntil(runtime.now() + wait, { ...state, tries: state.tries + 1 }, context);
		}
	};
	/** 唤醒排在本轮之后的一轮。编号递增，按编号排序即按提交顺序。 */
	const release = async (tx: Tx, id: TaskId) => {
		const { unit } = await tx.doc(UnitDoc);
		const later = Object.values(unit?.rounds ?? {}).flatMap(({ carrier }) => (carrier > id ? [carrier] : []));
		if (later.length > 0)
			await tx.signal(
				later.reduce((a, b) => (a < b ? a : b)),
				Turn,
				TURN,
				{},
			);
	};
	const finish = (runtime: Runtime, context: Context) =>
		runtime.commit(async (tx) => {
			await release(tx, runtime.taskId);
			return { status: "terminal", outcome: { status: "completed", result: null } };
		}, context);
	return defineTask<Input, State, null>({
		name: courier.id("work-carrier"),
		version: 1,
		initial: ({ queued }) => (queued ? { phase: "queue" } : { phase: "register", tries: 0 }),
		phases: {
			queue: (_task, runtime, context) =>
				runtime.commit(() => ({ status: "sleeping", signals: [Turn.key(TURN)], checkpoint: { phase: "turn" } }), context),
			turn: (_task, runtime, context) =>
				runtime.commit(() => ({ status: "running", checkpoint: { phase: "register", tries: 0 } }), context),
			register: async (task, runtime, context) =>
				attempt(runtime, task.state.checkpoint, context, async () => {
					const problem = await blocked(task.input, runtime, context);
					if (problem) return runtime.commit((tx) => reporting(tx, problem), context);
					const { to, name } = task.input;
					if ((await own(to, context))?.name === undefined) {
						const agent = withTicks(harness.value?.objects?.agent, "spawn");
						if (!agent) return runtime.commit((tx) => reporting(tx, NOTICE.unauthorized), context);
						// 空名单：不给任何工具，也没有代码模式和子代理消息工具。
						await chord((ctx) => agent.addAgent({ conversation: conversationKey(to), name, tools: [] }, ctx), context);
					}
					await until(
						settings,
						(now) => now?.known === true && Array.isArray(now.conversations.get(conversationKey(to))?.tools),
						context,
					);
					await runtime.commit(() => ({ status: "running", checkpoint: { phase: "deliver", tries: 0 } }), context);
				}),
			deliver: async (task, runtime, context) =>
				attempt(runtime, task.state.checkpoint, context, async () => {
					const problem = await blocked(task.input, runtime, context);
					if (problem) return runtime.commit((tx) => reporting(tx, problem), context);
					const { to, text, round, task: id } = task.input;
					const agent = await own(to, context);
					const model = agent?.model ?? null;
					if (!model || runtime.models.getModel(model.provider, model.model) === undefined)
						return runtime.commit((tx) => reporting(tx, NOTICE.noModel), context);
					const target = await runtime.conversation(to, context);
					if (!target) return runtime.commit((tx) => reporting(tx, NOTICE.interrupted), context);
					await runtime.commit(async (tx) => {
						const { unit } = await tx.doc(UnitDoc);
						if (!unit || unit.cancelled) return reporting(tx, NOTICE.stopped);
						if (agent?.name === undefined || !(await idle(tx, to)) || !(await clean(tx, to))) return reporting(tx, NOTICE.changed);
						unit.model ??= JSON.stringify(model);
						const draft = inputDraft({ kind: "plugin", plugin: courier.name, name: "信使" }, PREFACE + text, [], {
							kind: WorkEntry.kind,
							data: { task: id, round },
						});
						await target.admit(tx, {
							...draft,
							whenBusy: "followUp",
							requestId: requestOf(runtime.taskId),
							notify: { taskId: runtime.taskId, key: SETTLED },
						});
						return { status: "running", checkpoint: { phase: "run", deadline: runtime.now() + times.limit } };
					}, context);
				}),
			// 在本阶段内等待，不用带期限的持久休眠：期限先到时，宿主会作废所等的结算信号。进程重启后重新进入本阶段。
			run: async (task, runtime, context) => {
				const { deadline } = task.state.checkpoint;
				for (let next = 0; ; await sleep(STEP, context)) {
					const signal = await runtime.readSignal(SubmissionSettled, SETTLED, context);
					if (signal?.kind === "value")
						return runtime.commit(async (tx) => {
							if (!(await clean(tx, task.input.to))) return reporting(tx, NOTICE.changed);
							const outcome = await outcomeOf(tx, signal.value);
							// 有人在接收设备上停止时，整个任务随之停止。
							if (outcome === NOTICE.stopped) await cancel(tx);
							return reporting(tx, outcome);
						}, context);
					let problem = runtime.now() >= deadline ? NOTICE.timeout : undefined;
					if (!problem && runtime.now() >= next) {
						next = runtime.now() + times.poll;
						try {
							problem = await blocked(task.input, runtime, context);
						} catch (error) {
							if (runtime.signal.aborted) throw error;
							runtime.report(error);
						}
					}
					if (!problem) continue;
					return runtime.commit(() => ({ status: "running", checkpoint: { phase: "halt", outcome: problem, tries: 0 } }), context);
				}
			},
			halt: async (task, runtime, context) =>
				attempt(runtime, task.state.checkpoint, context, async () => {
					await halt(await opened(harness, context), task.input.to, context);
					await runtime.commit((tx) => reporting(tx, task.state.checkpoint.outcome), context);
				}),
			report: async (task, runtime, context) =>
				attempt(runtime, task.state.checkpoint, context, async () => {
					const { task: id, round } = task.input;
					const { outcome } = task.state.checkpoint;
					// 回答可能在重试中等待很久，每次送出前都重新核对。
					const problem = outcome.kind === "result" ? await blocked(task.input, runtime, context) : undefined;
					if (problem) return runtime.commit((tx) => reporting(tx, problem), context);
					try {
						await reports((ref, ctx) => ref.report({ task: id, round, ...outcome }, ctx), context);
					} catch (error) {
						if (!refused(error)) throw error;
					}
					await finish(runtime, context);
				}),
		},
		abort: (_task, runtime, context) =>
			runtime.commit(async (tx) => {
				await release(tx, runtime.taskId);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context),
	});
}

async function cancel(tx: Tx) {
	const { unit } = await tx.doc(UnitDoc);
	if (unit) unit.cancelled = true;
}

/** 按结算记录取本轮的准确回答，不取对话中的最新回答。 */
async function outcomeOf(tx: Tx, settled: SettledSubmissionRecord): Promise<Outcome> {
	if (settled.type !== "input") return NOTICE.interrupted;
	if (settled.status === "done") {
		const message = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
		const parts = message?.role === "assistant" ? message.content : [];
		const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		if (!text.trim()) return NOTICE.empty;
		return text.length > WORK_TEXT_MAX ? NOTICE.tooLong : { kind: "result", text };
	}
	if (settled.reason === "aborted") return NOTICE.stopped;
	if (settled.reason === "no_model") return NOTICE.noModel;
	return settled.reason === "model_error" ? NOTICE.modelError : NOTICE.interrupted;
}
