import { bool, checkValue, int, obj, oneOf, str } from "@earendil-works/pi-roam/v1";
import type { StoredUpdate, TaskUpdate } from "../core/homes.ts";
import { ensure } from "./post.ts";

export const taskLimits = {
	/** 首次派发计为第一轮。 */
	rounds: 4,
	title: 80,
	text: 24_000,
	lifetime: 24 * 60 * 60 * 1000,
	/** 本机派出且未结束的任务数。 */
	outgoing: 20,
	/** 每次最多交给执行端的未启动请求数。 */
	waiting: 20,
	/** 失败和收尾说明的字数。 */
	reason: 200,
	listBytes: 256 * 1024,
	/** 对方时钟允许超前的时间。 */
	skew: 10 * 60 * 1000,
} as const;

type Kind = TaskUpdate["kind"];
type Data<K extends Kind> = Extract<TaskUpdate, { kind: K }>;
export type OutcomeKind = "result" | "question" | "failed" | "stopped" | "refused";
/** order 是到达本机的顺序，只用来排列尚未确认的事件。 */
export type Entry<D extends TaskUpdate = TaskUpdate> = { id: string; device: string; seq: number; order: number; data: D };
export type Request = Entry<Data<"dispatch"> | Data<"followup">>;
export type Outcome = Entry<Extract<TaskUpdate, { request: string }> & { kind: OutcomeKind }>;
export type Round = { request: Request; running?: Entry; outcome?: Outcome };
export type Task = {
	id: string;
	from: string;
	to: string;
	dispatch: Data<"dispatch">;
	round: Round;
	rounds: number;
	stop?: Entry;
	/** 按服务端顺序排列的有效事件，尚未确认的排在最后。 */
	events: Entry[];
};

const id = str({ min: 1, max: 110 });
const at = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const common = { to: str({ min: 1, max: 40 }), at };
const text = str({ min: 1, max: taskLimits.text });
const title = str({ min: 1, max: taskLimits.title });
const schemas = {
	policy: obj({ ...common, kind: oneOf("policy"), send: bool(), receive: bool() }),
	dispatch: obj({ ...common, kind: oneOf("dispatch"), grant: id, consent: id, title, text, expires: at }),
	followup: obj({ ...common, kind: oneOf("followup"), task: id, after: id, text, expires: at }),
	stop: obj({ ...common, kind: oneOf("stop"), task: id }),
	running: obj({ ...common, kind: oneOf("running"), task: id, request: id, text: str({ max: 0 }) }),
};
const Report = obj({
	...common,
	kind: oneOf("result", "question", "failed", "stopped", "refused"),
	task: id,
	request: id,
	text,
});

const position = ({ seq }: Entry) => seq || Number.MAX_SAFE_INTEGER;
const compare = (a: Entry, b: Entry) => position(a) - position(b) || a.order - b.order;
const pair = (from: string, to: string) => `${from}/${to}`;

export function isRequest(entry: Entry): entry is Request {
	return entry.data.kind === "dispatch" || entry.data.kind === "followup";
}
function isOutcome(entry: Entry): entry is Outcome {
	return ["result", "question", "failed", "stopped", "refused"].includes(entry.data.kind);
}
export const continues = (outcome: Outcome | undefined) => outcome?.data.kind === "result" || outcome?.data.kind === "question";

/** 按服务端顺序还原任务。只整理事件，不判断本机当前是否允许执行。 */
export class TaskLog {
	readonly #device: string;
	readonly #tasks = new Map<string, Map<string, Entry>>();
	readonly #policies = new Map<string, Entry<Data<"policy">>[]>();
	readonly #folded = new Map<string, Task | undefined>();
	#order = 0;
	constructor(device: string) {
		this.#device = device;
	}

	/** 格式或方向不符时抛错，由 Hub 跳过这一条。 */
	add({ id, device, seq, data }: StoredUpdate<"tasks">) {
		const schema = (Object.hasOwn(schemas, data.kind) && schemas[data.kind as keyof typeof schemas]) || Report;
		ensure(checkValue(schema, data) === undefined, "任务事件格式错误");
		ensure(data.to !== device && (device === this.#device || data.to === this.#device), "任务地址错误");
		const entry = { id, device, seq, order: this.#order++, data };
		if (data.kind === "policy") {
			const key = pair(device, data.to);
			const list = this.#policies.get(key) ?? [];
			const known = list.find((item) => item.id === id);
			if (known) known.seq = Math.max(known.seq, seq);
			else list.push(entry as Entry<Data<"policy">>);
			this.#policies.set(key, list.sort(compare));
			this.#folded.clear();
			return;
		}
		const task = data.kind === "dispatch" ? id : data.task;
		// 任务编号以发起设备开头。追问和停止只能来自发起设备，报告只能来自执行设备。
		const origin = isRequest(entry) || data.kind === "stop" ? device : data.to;
		ensure(task.startsWith(`${origin}/`), "任务角色错误");
		const events = this.#tasks.get(task) ?? new Map<string, Entry>();
		const known = events.get(id);
		// 本机先以 seq 0 入队，服务端确认后再次收到同一事件。服务端保存的内容优先。
		if (!known || (known.seq === 0 && seq > 0)) events.set(id, known ? { ...entry, order: known.order } : entry);
		this.#tasks.set(task, events);
		this.#folded.delete(task);
	}
	/** 撤回未被接受的临时事件，不影响已确认的事件。 */
	withdraw({ id, device, data }: StoredUpdate<"tasks">) {
		if (data.kind === "policy") {
			const key = pair(device, data.to);
			const list = this.#policies.get(key) ?? [];
			this.#policies.set(
				key,
				list.filter((item) => item.id !== id || item.seq > 0),
			);
			this.#folded.clear();
			return;
		}
		const task = data.kind === "dispatch" ? id : data.task;
		const events = this.#tasks.get(task);
		if (events?.get(id)?.seq === 0) events.delete(id);
		this.#folded.delete(task);
	}

	/** before 之前最新的策略。省略时包含本机尚未确认的策略。 */
	policy(from: string, to: string, before = Number.POSITIVE_INFINITY) {
		return this.#policies.get(pair(from, to))?.findLast((item) => position(item) < before);
	}
	/** 服务端记录中仍对其开放授权的设备。 */
	granted(): string[] {
		return [...this.#policies.values()]
			.map((list) => list.at(-1))
			.filter((last) => last?.device === this.#device && (last.data.send || last.data.receive))
			.map((last) => String(last?.data.to));
	}
	/** 派发时引用的双方策略在 before 之前仍是最新的，且允许派发。 */
	paired({ from, to, dispatch }: Pick<Task, "from" | "to" | "dispatch">, before?: number) {
		const consent = this.policy(from, to, before);
		const grant = this.policy(to, from, before);
		return (
			consent?.id === dispatch.consent && consent.data.send && grant?.id === dispatch.grant && grant.data.receive && consent.seq > 0
		);
	}

	has(task: string, event: string) {
		return !!this.#tasks.get(task)?.has(event);
	}
	event(task: string, event: string) {
		return this.#tasks.get(task)?.get(event);
	}
	all(): Task[] {
		return [...this.#tasks.keys()].map((id) => this.get(id)).filter((task) => task !== undefined);
	}
	get(id: string): Task | undefined {
		if (!this.#folded.has(id)) this.#folded.set(id, this.#fold(id));
		return this.#folded.get(id);
	}
	#fold(id: string): Task | undefined {
		const events = this.#tasks.get(id);
		const first = events?.get(id);
		if (!events || first?.data.kind !== "dispatch") return;
		const request = first as Request & Entry<Data<"dispatch">>;
		const task: Task = {
			id,
			from: first.device,
			to: first.data.to,
			dispatch: request.data,
			round: { request },
			rounds: 1,
			events: [first],
		};
		// 本机待发的事件在入队时已检查授权，由服务端最终决定是否接受。
		const allowed = ({ seq }: Entry) => seq === 0 || this.paired(task, seq);
		const timely = ({ data }: Request) => data.expires > data.at && data.expires <= data.at + taskLimits.lifetime;
		if (!timely(request) || !allowed(request)) return;
		for (const entry of [...events.values()].sort(compare)) {
			const { round, stop } = task;
			const { data } = entry;
			const sending = data.kind === "followup" || data.kind === "stop";
			const [sender, recipient] = sending ? [task.from, task.to] : [task.to, task.from];
			if (entry === first || entry.device !== sender || data.to !== recipient) continue;
			if (data.kind === "stop") {
				if (stop) continue;
				task.stop = entry;
			} else if (data.kind === "followup") {
				if (stop || !continues(round.outcome) || data.after !== round.outcome?.id || task.rounds >= taskLimits.rounds) continue;
				if (!timely(entry as Request) || !allowed(entry)) continue;
				task.round = { request: entry as Request };
				task.rounds++;
			} else if (data.kind === "running" || isOutcome(entry)) {
				if (!("request" in data) || data.request !== round.request.id || round.outcome) continue;
				// 停止或授权变更之后，只接受不含执行内容的收尾。
				const closing = data.kind === "stopped" || data.kind === "refused";
				if (!closing && (stop || !allowed(entry))) continue;
				if (isOutcome(entry)) round.outcome = entry;
				else if (round.running) continue;
				else round.running = entry;
			} else continue;
			task.events.push(entry);
		}
		return task;
	}
}
