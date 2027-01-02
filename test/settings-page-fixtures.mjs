// 整页设置测试共用的模拟插件服务端与页面操作辅助函数。
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, LocaleChoice, until } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { targetPath, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { Archive } from "../packages/chronicle/contract.ts";
import { Inbox } from "../packages/courier/contract.ts";

export const services = [
	{ name: "chronicle", kind: Archive, folds: ["search", "sessions", "sync", "advanced"] },
	{ name: "courier", kind: Inbox, folds: ["letters", "topics", "sync", "advanced"] },
];

export const PRIVATE_CHRONICLE_HIT = "PRIVATE-CHRONICLE-HIT-991-very-long-unbroken-token-0123456789abcdef0123456789abcdef";
export const PRIVATE_CHRONICLE_AROUND = "PRIVATE-CHRONICLE-AROUND-992";
export const PRIVATE_COURIER_TITLE = "保密发布检查-881-very-long-topic-title-0123456789abcdef0123456789";
export const PRIVATE_COURIER_BODY = "PRIVATE-COURIER-BODY-882-very-long-unbroken-segment-0123456789abcdef0123456789";

const TRACE_HELPER = `import { appendFileSync } from "node:fs";
function record(file: string, method: string, args?: unknown) {
	appendFileSync(file, JSON.stringify({ method, args }) + "\\n");
}
`;

// 编年史模拟服务端共用的等待天数桩：修订不符时拒绝写入。
const RETENTION_STUB_HELPER = `import { invalid } from "@earendil-works/pi-roam/v1";
import type { RetentionSettings } from "./contract.ts";

let retentionSeq = 1;
let retentionSettings: RetentionSettings = { days: 14, revision: "days-1" };
const retentionStub = {
	locate: async (): Promise<{ state: "missing" }> => ({ state: "missing" }),
	retention: async () => structuredClone(retentionSettings),
	setRetention: async ({ days, revision }: RetentionSettings) => {
		if (revision !== retentionSettings.revision) throw invalid("args", "等待天数已在别处更改");
		retentionSettings = { days, revision: \`days-\${++retentionSeq}\` };
		return structuredClone(retentionSettings);
	},
};
`;

// 编年史模拟服务端的会话核实桩。状态文件按会话 ID 列出结果，未列出时为 missing。
// `throw` 表示拒绝调用，`hold` 表示等到文件中改为其他结果后再返回。
const locateStub = (traceFile, stateFile) => `import { existsSync as hasPlaces, readFileSync as readPlaces } from "node:fs";
import { setTimeout as placeDelay } from "node:timers/promises";
import type { SessionLocation } from "./contract.ts";

const placeOf = (session: string): string => {
	const file = ${JSON.stringify(stateFile)};
	return (hasPlaces(file) ? JSON.parse(readPlaces(file, "utf8"))[session] : undefined) ?? "missing";
};
const locateStub = {
	locate: async ({ session }: { session: string }): Promise<SessionLocation> => {
		record(${JSON.stringify(traceFile)}, "locate", { session });
		const deadline = Date.now() + 30_000;
		while (placeOf(session) === "hold" && Date.now() < deadline) await placeDelay(20);
		const state = placeOf(session);
		record(${JSON.stringify(traceFile)}, "located", { session, state });
		if (state === "throw") throw new Error("模拟核实失败");
		return { state: state as SessionLocation["state"] };
	},
};
`;

// 信使设置页模拟服务端为任务和自动交接分别创建权限桩：只提供页面所需的权限校验、假响应、快照/失败注入与开关撤销。
const TASK_STUB_HELPER = `import { type Context, forbidden } from "@earendil-works/pi-roam/v1";
import { gate } from "./core/policy.ts";
import type { Overview } from "./contract.ts";
import type { PeerPolicy, TaskAccess, TaskPeer } from "./task-schema.ts";

type LocalPolicy = { send: boolean; receive: boolean; revision: string };
type RemotePolicy = { send: boolean; receive: boolean };
type TaskPatch = {
	reset?: boolean;
	supported?: boolean;
	remote?: Record<string, Partial<RemotePolicy>>;
	policies?: Record<string, { send: boolean; receive: boolean; revision?: string }>;
	taskAccessError?: string | null;
	taskPolicyError?: string | null;
};

function unusedMethods(check: (ctx: Context, allowAgent?: boolean) => Promise<void>) {
	const unused = async (_: unknown, ctx: Context): Promise<never> => {
		await check(ctx, true);
		throw new Error("not used");
	};
	return {
		send: unused,
		handoff: unused,
		handoffStatus: unused,
		respond: unused,
		spawn: unused,
		followup: unused,
		stop: unused,
		tasks: async (_: unknown, ctx: Context) => {
			await check(ctx, true);
			return { tasks: [] };
		},
	};
}

function createPolicyStub() {
	let supported = true;
	let seq = 0;
	let accessError = "";
	let policyError = "";
	const policies = new Map<string, LocalPolicy>();
	const remote = new Map<string, RemotePolicy>();
	const nextRev = () => \`rev-\${++seq}\`;
	const enabledOf = (overview: Overview) =>
		overview.device !== "" &&
		overview.transport === "homes" &&
		supported &&
		overview.route.topics === true &&
		overview.route.notify === true;

	const reset = () => {
		supported = true;
		seq = 0;
		accessError = "";
		policyError = "";
		policies.clear();
		remote.clear();
	};

	const revokeIfDisabled = (overview: Overview) => {
		if (enabledOf(overview)) return;
		for (const [peer, cur] of policies) {
			if (cur.send || cur.receive) policies.set(peer, { send: false, receive: false, revision: nextRev() });
		}
	};

	const applyPatch = (patch: TaskPatch) => {
		if (patch.reset) reset();
		if (patch.supported !== undefined) supported = patch.supported;
		if (patch.remote !== undefined) {
			for (const [peer, value] of Object.entries(patch.remote)) {
				const prev = remote.get(peer) ?? { send: false, receive: false };
				remote.set(peer, { send: value.send ?? prev.send, receive: value.receive ?? prev.receive });
			}
		}
		if (patch.policies !== undefined) {
			for (const [peer, value] of Object.entries(patch.policies)) {
				policies.set(peer, { send: value.send, receive: value.receive, revision: value.revision ?? nextRev() });
			}
		}
		if (patch.taskAccessError !== undefined) accessError = patch.taskAccessError ?? "";
		if (patch.taskPolicyError !== undefined) policyError = patch.taskPolicyError ?? "";
	};

	const access = (overview: Overview): TaskAccess => {
		if (accessError !== "") throw new Error(accessError);
		if (overview.device === "") throw forbidden("信箱未就绪");
		const sup = overview.transport === "homes" && supported;
		const enabled = enabledOf(overview);
		const peers: TaskPeer[] = overview.peers.map((peer) => {
			const local = policies.get(peer) ?? { send: false, receive: false, revision: "" };
			const rem = remote.get(peer) ?? { send: false, receive: false };
			return {
				peer,
				send: local.send,
				receive: local.receive,
				revision: local.revision,
				canSend: enabled && local.send && rem.receive,
				canReceive: enabled && local.receive && rem.send,
			};
		});
		return { supported: sup, enabled, peers };
	};

	const setPolicy = (overview: Overview, args: PeerPolicy): TaskAccess => {
		if (policyError !== "") throw new Error(policyError);
		if (overview.device === "") throw forbidden("信箱未就绪");
		const current = policies.get(args.peer) ?? { send: false, receive: false, revision: "" };
		const enabling = (args.send && !current.send) || (args.receive && !current.receive);
		if (enabling && !enabledOf(overview)) throw forbidden("当前不可开启任务授权");
		if (args.revision !== current.revision) throw forbidden("任务权限设置已变化");
		policies.set(args.peer, { send: args.send, receive: args.receive, revision: nextRev() });
		return access(overview);
	};

	return { reset, applyPatch, revokeIfDisabled, access, setPolicy };
}
`;

export async function readTrace(file) {
	try {
		const raw = await readFile(file, "utf8");
		return raw
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

export async function clearTrace(file) {
	await writeFile(file, "");
}

export async function waitUntil(check, label, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await sleep(20);
	}
	throw new Error(`等待超时：${label}`);
}

export function mockHomesChronicleServer(traceFile, placeFile) {
	const trace = JSON.stringify(traceFile);
	return `${TRACE_HELPER}${RETENTION_STUB_HELPER}${locateStub(traceFile, placeFile)}import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const trace = ${trace};
	const message = (entry: number, text: string) => ({
		device: "laptop-work-long-device-name-01",
		session: "33333333-3333-4333-8333-333333333333",
		conversation: "conv-1",
		entry,
		at: started - 120_000,
		role: "user" as const,
		text,
	});
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		status: "ready",
		pending: 3,
		filtered: 1,
		lastSync: started - 5 * 60_000,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
		],
		grants: [{ session: "22222222-2222-4222-8222-222222222222", archive: "new", read: false }],
		defaults: { archive: false, read: false },
		progress: { total: 1, done: 0, failed: 1, running: false },
	};
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: () => ({
			...retentionStub,
			...locateStub,
			status: async () => {
				record(trace, "status");
				return structuredClone(state);
			},
			grant: async (args) => {
				record(trace, "grant", args);
				state = { ...state, grants: [...state.grants.filter((g) => g.session !== args.session), args] };
				return structuredClone(state);
			},
			defaults: async (args) => {
				record(trace, "defaults", args);
				state = { ...state, defaults: args };
				return structuredClone(state);
			},
			inherit: async ({ session }) => {
				record(trace, "inherit", { session });
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			rescan: async () => {
				record(trace, "rescan");
				state = { ...state, progress: { total: 1, done: 1, failed: 0, running: false } };
				return structuredClone(state);
			},
			forget: async ({ session }) => {
				record(trace, "forget", { session });
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			sync: async () => {
				record(trace, "sync");
				const now = Date.now();
				state = {
					...state,
					status: "ready",
					pending: 0,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
					],
				};
				return structuredClone(state);
			},
			path: async () => ({ messages: [], complete: false }),
			search: async (args) => {
				record(trace, "search", args);
				return { messages: [message(5, ${JSON.stringify(PRIVATE_CHRONICLE_HIT)})] };
			},
			read: async (args) => {
				record(trace, "read", args);
				return {
					messages: [
						message(4, ${JSON.stringify(PRIVATE_CHRONICLE_AROUND)}),
						message(5, ${JSON.stringify(PRIVATE_CHRONICLE_HIT)}),
					],
				};
			},
		}),
	});
});
`;
}

export function mockHomesCourierServer(traceFile) {
	const trace = JSON.stringify(traceFile);
	return `${TRACE_HELPER}${TASK_STUB_HELPER}import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Letter } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const trace = ${trace};
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		peers: ["laptop-work-long-device-name-01"],
		status: "ready",
		pending: 2,
		lastSync: started - 5 * 60_000,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
		],
		route: { topics: true, session: "", notify: false },
		topics: [
			{
				id: "desk-main/11111111-1111-4111-8111-111111111111",
				title: ${JSON.stringify(PRIVATE_COURIER_TITLE)},
				session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
		],
	};
	const letters: Letter[] = [
		{
			id: "laptop-work-long-device-name-01/letter-1",
			topic: "desk-main/11111111-1111-4111-8111-111111111111",
			title: ${JSON.stringify(PRIVATE_COURIER_TITLE)},
			from: "laptop-work-long-device-name-01",
			to: "desk-main",
			at: started - 60_000,
			kind: "message",
			text: ${JSON.stringify(PRIVATE_COURIER_BODY)},
			steps: [],
			state: "received",
		},
	];
	const tasks = createPolicyStub();
	const handoffs = createPolicyStub();
	thingServer(host, Inbox, {
		accepts: { 2: {}, 3: {} },
		implement: ({ self, caller }) => {
			const check = gate(caller, self);
			return {
				...unusedMethods(check),
				status: async (_, ctx) => {
					await check(ctx);
					record(trace, "status");
					return structuredClone(state);
				},
				sync: async (_, ctx) => {
					await check(ctx);
					record(trace, "sync");
					const now = Date.now();
					state = {
						...state,
						status: "ready",
						pending: 0,
						lastSync: now,
						devices: [
							{ device: "desk-main", online: true, lastSeen: now },
							{ device: "laptop-work-long-device-name-01", online: false, lastSeen: started - 3_600_000 },
						],
					};
					return structuredClone(state);
				},
				route: async (args, ctx) => {
					await check(ctx);
					record(trace, "route", args);
					state = { ...state, route: args };
					tasks.revokeIfDisabled(state);
					handoffs.revokeIfDisabled(state);
					return structuredClone(state);
				},
				link: async ({ topic, session }, ctx) => {
					await check(ctx);
					record(trace, "link", { topic, session });
					state = {
						...state,
						topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
					};
					return structuredClone(state);
				},
				list: async (args, ctx) => {
					await check(ctx, true);
					record(trace, "list", args);
					return { letters: structuredClone(letters) };
				},
				taskAccess: async (_, ctx) => {
					await check(ctx);
					record(trace, "taskAccess");
					return tasks.access(state);
				},
				taskPolicy: async (args, ctx) => {
					await check(ctx);
					record(trace, "taskPolicy", args);
					return tasks.setPolicy(state, args);
				},
				handoffAccess: async (_, ctx) => {
					await check(ctx);
					record(trace, "handoffAccess");
					return handoffs.access(state);
				},
				handoffPolicy: async (args, ctx) => {
					await check(ctx);
					record(trace, "handoffPolicy", args);
					return handoffs.setPolicy(state, args);
				},
			};
		},
	});
});
`;
}

export function mockFreshChronicleServer(traceFile, overrideFile) {
	const trace = JSON.stringify(traceFile);
	const override = JSON.stringify(overrideFile);
	return `${TRACE_HELPER}${RETENTION_STUB_HELPER}import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const trace = ${trace};
	const overrideFile = ${override};
	let lastMarker = "";
	const blank = (): Overview => ({
		device: "fresh-main",
		transport: "homes",
		status: "ready",
		pending: 0,
		filtered: 0,
		lastSync: Date.now(),
		problem: "",
		devices: [{ device: "fresh-main", online: true, lastSeen: started }],
		grants: [],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	});
	let state: Overview = blank();
	const syncOverride = () => {
		const raw = existsSync(overrideFile) ? readFileSync(overrideFile, "utf8").trim() : "";
		if (raw === lastMarker) return;
		lastMarker = raw;
		if (raw === "" || raw === "fresh") state = blank();
		else state = { ...blank(), ...JSON.parse(raw) };
	};
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: () => ({
			...retentionStub,
			status: async () => {
				syncOverride();
				record(trace, "status");
				return structuredClone(state);
			},
			grant: async (args) => {
				syncOverride();
				record(trace, "grant", args);
				state = { ...state, grants: [...state.grants.filter((g) => g.session !== args.session), args] };
				return structuredClone(state);
			},
			defaults: async (args) => {
				syncOverride();
				record(trace, "defaults", args);
				state = { ...state, defaults: args };
				return structuredClone(state);
			},
			inherit: async ({ session }) => {
				syncOverride();
				record(trace, "inherit", { session });
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			rescan: async () => {
				syncOverride();
				record(trace, "rescan");
				return structuredClone(state);
			},
			forget: async ({ session }) => {
				syncOverride();
				record(trace, "forget", { session });
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			sync: async () => {
				syncOverride();
				record(trace, "sync");
				return structuredClone(state);
			},
			path: async () => ({ messages: [], complete: false }),
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;
}

export function mockFreshCourierServer(traceFile, overrideFile) {
	const trace = JSON.stringify(traceFile);
	const override = JSON.stringify(overrideFile);
	return `${TRACE_HELPER}${TASK_STUB_HELPER}import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const trace = ${trace};
	const overrideFile = ${override};
	let lastMarker = "";
	const blank = (): Overview => ({
		device: "fresh-main",
		transport: "homes",
		peers: ["laptop-peer"],
		status: "ready",
		pending: 0,
		lastSync: Date.now(),
		problem: "",
		devices: [
			{ device: "fresh-main", online: true, lastSeen: started },
			{ device: "laptop-peer", online: true, lastSeen: started },
		],
		route: { topics: false, session: "", notify: false },
		topics: [],
	});
	let state: Overview = blank();
	const tasks = createPolicyStub();
	const handoffs = createPolicyStub();
	const syncOverride = () => {
		const raw = existsSync(overrideFile) ? readFileSync(overrideFile, "utf8").trim() : "";
		if (raw === lastMarker) return;
		lastMarker = raw;
		if (raw === "" || raw === "fresh") {
			state = blank();
			tasks.reset();
			handoffs.reset();
			return;
		}
		const { _task, _handoff, ...overviewPatch } = JSON.parse(raw) as Partial<Overview> & { _task?: TaskPatch; _handoff?: TaskPatch };
		if (Object.keys(overviewPatch).length > 0) {
			state = { ...blank(), ...overviewPatch };
			tasks.revokeIfDisabled(state);
			handoffs.revokeIfDisabled(state);
		}
		if (_task !== undefined) tasks.applyPatch(_task);
		if (_handoff !== undefined) handoffs.applyPatch(_handoff);
	};
	thingServer(host, Inbox, {
		accepts: { 2: {}, 3: {} },
		implement: ({ self, caller }) => {
			const check = gate(caller, self);
			return {
				...unusedMethods(check),
				status: async (_, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "status");
					return structuredClone(state);
				},
				sync: async (_, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "sync");
					return structuredClone(state);
				},
				route: async (args, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "route", args);
					state = { ...state, route: args };
					tasks.revokeIfDisabled(state);
					handoffs.revokeIfDisabled(state);
					return structuredClone(state);
				},
				link: async ({ topic, session }, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "link", { topic, session });
					state = {
						...state,
						topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
					};
					return structuredClone(state);
				},
				list: async (_, ctx) => {
					await check(ctx, true);
					record(trace, "list");
					return { letters: [] };
				},
				taskAccess: async (_, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "taskAccess");
					return tasks.access(state);
				},
				taskPolicy: async (args, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "taskPolicy", args);
					return tasks.setPolicy(state, args);
				},
				handoffAccess: async (_, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "handoffAccess");
					return handoffs.access(state);
				},
				handoffPolicy: async (args, ctx) => {
					await check(ctx);
					syncOverride();
					record(trace, "handoffPolicy", args);
					return handoffs.setPolicy(state, args);
				},
			};
		},
	});
});
`;
}

export function mockEdgeChronicleServer(modeFile) {
	const mode = JSON.stringify(modeFile);
	return `${RETENTION_STUB_HELPER}import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const modeFile = ${mode};
	const readMode = () => (existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "fatal");
	const ready = (): Overview => ({
		device: "edge-main",
		transport: "homes",
		status: "ready",
		pending: 0,
		filtered: 0,
		lastSync: Date.now(),
		problem: "",
		devices: [
			{ device: "edge-main", online: false, lastSeen: started - 60_000 },
			{ device: "peer-remote", online: false, lastSeen: started - 120_000 },
		],
		grants: [{ session: "22222222-2222-4222-8222-222222222222", archive: "new", read: false }],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	});
	const attention = (): Overview => ({
		...ready(),
		status: "error",
		pending: 1,
		problem: "有 1 项内容被 Homes 服务拒绝，未送达。",
		devices: [
			{ device: "edge-main", online: true, lastSeen: Date.now() },
			{ device: "peer-remote", online: true, lastSeen: Date.now() },
		],
	});
	const fatal = (): Overview => ({
		device: "",
		transport: "homes",
		status: "error",
		pending: 0,
		filtered: 0,
		lastSync: 0,
		problem: "无法打开档案库，请检查 Homes 地址、设备令牌和数据库。",
		devices: [],
		grants: [],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	});
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: () => ({
			...retentionStub,
			status: async () => {
				const current = readMode();
				if (current === "throw") throw new Error("模拟状态读取失败");
				if (current === "attention") return attention();
				return current === "fatal" ? fatal() : ready();
			},
			grant: async () => ready(),
			defaults: async () => ready(),
			inherit: async () => ready(),
			rescan: async () => ready(),
			forget: async () => ready(),
			sync: async () => ready(),
			path: async () => ({ messages: [], complete: false }),
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;
}

export function mockEdgeCourierServer(modeFile) {
	const mode = JSON.stringify(modeFile);
	return `${TASK_STUB_HELPER}import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const modeFile = ${mode};
	const readMode = () => (existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "fixed");
	let state: Overview = {
		device: "edge-main",
		transport: "homes",
		peers: ["peer-remote"],
		status: "ready",
		pending: 0,
		lastSync: started,
		problem: "",
		devices: [
			{ device: "edge-main", online: true, lastSeen: started },
			{ device: "peer-remote", online: false, lastSeen: started - 120_000 },
		],
		route: { topics: false, session: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", notify: false },
		topics: [],
	};
	const tasks = createPolicyStub();
	const handoffs = createPolicyStub();
	const attention = (): Overview => ({
		...state,
		status: "error",
		pending: 1,
		lastSync: Date.now(),
		problem: "有 1 项内容被 Homes 服务拒绝，未送达。",
		devices: [
			{ device: "edge-main", online: true, lastSeen: Date.now() },
			{ device: "peer-remote", online: true, lastSeen: Date.now() },
		],
	});
	const fatal = (): Overview => ({
		device: "",
		transport: "homes",
		peers: [],
		status: "error",
		pending: 0,
		lastSync: 0,
		problem: "无法打开信箱，请检查 Homes 地址、设备令牌和数据库。",
		devices: [],
		route: { topics: false, session: "", notify: false },
		topics: [],
	});
	const currentState = (current: string) =>
		current === "attention" ? attention() : current === "fatal" ? fatal() : { ...state, lastSync: Date.now() };
	thingServer(host, Inbox, {
		accepts: { 2: {}, 3: {} },
		implement: ({ self, caller }) => {
			const check = gate(caller, self);
			return {
				...unusedMethods(check),
				status: async (_, ctx) => {
					await check(ctx);
					const current = readMode();
					if (current === "throw") throw new Error("模拟信箱状态读取失败");
					return structuredClone(currentState(current));
				},
				sync: async (_, ctx) => {
					await check(ctx);
					return structuredClone(state);
				},
				route: async (args, ctx) => {
					await check(ctx);
					state = { ...state, route: args };
					tasks.revokeIfDisabled(state);
					handoffs.revokeIfDisabled(state);
					return structuredClone(state);
				},
				link: async (_, ctx) => {
					await check(ctx);
					return structuredClone(state);
				},
				list: async (_, ctx) => {
					await check(ctx, true);
					return { letters: [] };
				},
				taskAccess: async (_, ctx) => {
					await check(ctx);
					const current = readMode();
					if (current === "throw") throw new Error("模拟信箱状态读取失败");
					return tasks.access(currentState(current));
				},
				taskPolicy: async (args, ctx) => {
					await check(ctx);
					const current = readMode();
					if (current === "throw") throw new Error("模拟信箱状态读取失败");
					return tasks.setPolicy(currentState(current), args);
				},
				handoffAccess: async (_, ctx) => {
					await check(ctx);
					const current = readMode();
					if (current === "throw") throw new Error("模拟信箱状态读取失败");
					return handoffs.access(currentState(current));
				},
				handoffPolicy: async (args, ctx) => {
					await check(ctx);
					const current = readMode();
					if (current === "throw") throw new Error("模拟信箱状态读取失败");
					return handoffs.setPolicy(currentState(current), args);
				},
			};
		},
	});
});
`;
}

export function mockLiveChronicleServer(gateDir) {
	const dir = JSON.stringify(gateDir);
	return `${RETENTION_STUB_HELPER}import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Archive, type Overview } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	const gateDir = ${dir};
	const holdFile = join(gateDir, "hold");
	const heldFile = join(gateDir, "held");
	const releaseFile = join(gateDir, "release");
	const releasedFile = join(gateDir, "released");
	let statusCalls = 0;
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		status: "ready",
		pending: 2,
		filtered: 0,
		lastSync: started,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-live", online: false, lastSeen: started - 60_000 },
		],
		grants: [],
		defaults: { archive: false, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	};
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: () => ({
			...retentionStub,
			status: async () => {
				statusCalls += 1;
				const now = Date.now();
				const synced = statusCalls >= 2;
				state = {
					...state,
					filtered: statusCalls,
					pending: synced ? 0 : state.pending,
					lastSync: now,
					devices: [
						{ device: "desk-main", online: true, lastSeen: now },
						{ device: "laptop-live", online: synced, lastSeen: synced ? now : started - 60_000 },
					],
				};
				const snapshot = structuredClone(state);
				if (existsSync(holdFile)) {
					unlinkSync(holdFile);
					writeFileSync(heldFile, "held");
					const deadline = Date.now() + 10_000;
					while (!existsSync(releaseFile)) {
						if (Date.now() >= deadline) throw new Error("挂起的旧 status 等待释放超时");
						await sleep(15);
					}
					writeFileSync(releasedFile, "released");
					return snapshot;
				}
				return snapshot;
			},
			grant: async (args) => {
				state = { ...state, grants: [...state.grants.filter((g) => g.session !== args.session), args] };
				return structuredClone(state);
			},
			defaults: async (args) => {
				state = { ...state, defaults: args };
				return structuredClone(state);
			},
			inherit: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			rescan: async () => structuredClone(state),
			forget: async ({ session }) => {
				state = { ...state, grants: state.grants.filter((g) => g.session !== session) };
				return structuredClone(state);
			},
			sync: async () => {
				throw new Error("定期刷新不应调用 sync()");
			},
			path: async () => ({ messages: [], complete: false }),
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;
}

export const MOCK_LIVE_COURIER_SERVER = `${TASK_STUB_HELPER}import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Letter } from "./contract.ts";

export default defineFacet((host) => {
	const started = Date.now();
	let statusCalls = 0;
	let state: Overview = {
		device: "desk-main",
		transport: "homes",
		peers: ["laptop-live"],
		status: "ready",
		pending: 2,
		lastSync: started,
		problem: "",
		devices: [
			{ device: "desk-main", online: true, lastSeen: started },
			{ device: "laptop-live", online: false, lastSeen: started - 60_000 },
		],
		route: { topics: true, session: "", notify: false },
		topics: [
			{
				id: "desk-main/11111111-1111-4111-8111-111111111111",
				title: "发布检查",
				session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			},
		],
	};
	const tasks = createPolicyStub();
	const handoffs = createPolicyStub();
	thingServer(host, Inbox, {
		accepts: { 2: {}, 3: {} },
		implement: ({ self, caller }) => {
			const check = gate(caller, self);
			return {
				...unusedMethods(check),
				status: async (_, ctx) => {
					await check(ctx);
					statusCalls += 1;
					const now = Date.now();
					const synced = statusCalls >= 2;
					state = {
						...state,
						pending: synced ? 0 : state.pending,
						lastSync: now,
						devices: [
							{ device: "desk-main", online: true, lastSeen: now },
							{ device: "laptop-live", online: synced, lastSeen: synced ? now : started - 60_000 },
						],
					};
					const snapshot = structuredClone(state);
					await sleep(40);
					return snapshot;
				},
				sync: async (_, ctx) => {
					await check(ctx);
					throw new Error("定期刷新不应调用 sync()");
				},
				route: async (args, ctx) => {
					await check(ctx);
					state = { ...state, route: args };
					tasks.revokeIfDisabled(state);
					handoffs.revokeIfDisabled(state);
					return structuredClone(state);
				},
				link: async ({ topic, session }, ctx) => {
					await check(ctx);
					state = {
						...state,
						topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
					};
					return structuredClone(state);
				},
				list: async (_, ctx) => {
					await check(ctx, true);
					const letters: Letter[] =
						statusCalls >= 2
							? [
									{
										id: "laptop-live/live-1",
										topic: "desk-main/11111111-1111-4111-8111-111111111111",
										title: "发布检查",
										from: "laptop-live",
										to: "desk-main",
										at: Date.now(),
										kind: "message",
										text: "新到达的测试信件",
										steps: [],
										state: "received",
									},
								]
							: [];
					return { letters };
				},
				taskAccess: async (_, ctx) => {
					await check(ctx);
					return tasks.access(state);
				},
				taskPolicy: async (args, ctx) => {
					await check(ctx);
					return tasks.setPolicy(state, args);
				},
				handoffAccess: async (_, ctx) => {
					await check(ctx);
					return handoffs.access(state);
				},
				handoffPolicy: async (args, ctx) => {
					await check(ctx);
					return handoffs.setPolicy(state, args);
				},
			};
		},
	});
});
`;

export async function shortenPoll(file) {
	const before = await readFile(file, "utf8");
	const after = before
		.replace("const HOMES_POLL_MS = 30_000;", "const HOMES_POLL_MS = 200;")
		.replace("const MINUTE_MS = 60_000;", "const MINUTE_MS = 350;");
	assert.notEqual(after, before, `未能缩短轮询间隔: ${file}`);
	assert.match(after, /const HOMES_POLL_MS = 200;/);
	assert.match(after, /const MINUTE_MS = 350;/);
	await writeFile(file, after);
}

const MODAL_SELECTOR = [
	"[data-sheet-frame]",
	"[data-things-confirm]",
	"[data-things-confirm-popover]",
	'[role="dialog"]',
	'[role="alertdialog"]',
	'[aria-modal="true"]',
].join(", ");

export async function settingsHelper(page) {
	const { browser: b, server } = page;
	const { pi } = await thingsStore(server.host, ctx);
	const entries = [];
	for (const service of services) {
		const thing = await server.host.root(
			async (host) => until((await host.get(OneThing, { kind: service.kind.name })).thing, (id) => id !== "", host),
			ctx,
		);
		entries.push({ ...service, thing, row: `[data-things-row="${thing}"]` });
	}
	const list = async (workspace = pi) => {
		await page.open(`/w/${workspace}/settings`);
		for (const { row } of entries) await b.wait(`document.querySelector('${row}')?.checkVisibility()`);
	};
	const openThing = async (entry, workspace = pi) => {
		const path = workspace === pi ? [pi] : [pi, workspace];
		await page.open(targetPath(path, { kind: "thing", workspace, thing: entry.thing }, { kind: "settings" }));
	};
	const waitStatus = async (name, status) => {
		const container = JSON.stringify(`[data-${name}-status="${status}"]`);
		await b.wait(
			`document.querySelector(${container}) !== null && document.querySelector('[data-homes-status]')?.checkVisibility()`,
		);
	};
	const waitRefreshIdle = async () =>
		b.wait(
			"(() => { const el = document.querySelector('[data-homes-refresh]'); return Boolean(el && !el.disabled && el.getAttribute('aria-disabled') !== 'true'); })()",
		);
	const clickRefresh = async (traceFile) => {
		const before = traceFile === undefined ? undefined : (await readTrace(traceFile)).filter((e) => e.method === "status").length;
		await b.click("[data-homes-refresh]");
		if (traceFile !== undefined) {
			await waitUntil(
				async () => (await readTrace(traceFile)).filter((e) => e.method === "status").length > before,
				"等待手动刷新触发 status",
			);
		}
		await waitRefreshIdle();
	};
	const fits = async () => assert.ok(await b.evaluate("document.documentElement.scrollWidth <= innerWidth"), "页面不应横向溢出");
	const noModal = async () => {
		const count = await b.evaluate(
			`Array.from(document.querySelectorAll(${JSON.stringify(MODAL_SELECTOR)})).filter((el) => el.checkVisibility()).length`,
		);
		assert.equal(count, 0, "设置页不应弹出弹窗、抽屉或确认弹层");
	};
	const unchecked = async (selector) =>
		assert.equal(
			await b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-checked')`),
			"false",
			selector,
		);
	const checked = async (selector) =>
		assert.equal(
			await b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-checked')`),
			"true",
			selector,
		);
	const isDisabled = async (selector) =>
		b.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && (el.hasAttribute('disabled') || el.hasAttribute('data-disabled') || el.getAttribute('aria-disabled') === 'true')); })()`,
		);
	const rowValue = async (selector) =>
		b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.lastElementChild?.innerText?.trim() ?? ''`);
	const waitRowValue = async (selector, pattern) =>
		b.wait(
			`new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}).test(document.querySelector(${JSON.stringify(selector)})?.lastElementChild?.innerText?.trim() ?? '')`,
		);
	const foldExpanded = async (id) =>
		b.evaluate(`document.querySelector(${JSON.stringify(`[data-homes-fold="${id}"]`)})?.getAttribute('aria-expanded')`);
	const setFold = async (id, open) => {
		const selector = `[data-homes-fold="${id}"]`;
		await b.wait(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
		const current = await foldExpanded(id);
		if (current !== String(open)) {
			await b.click(selector);
			await b.wait(
				`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-expanded') === ${JSON.stringify(String(open))}`,
			);
		}
		await noModal();
		await fits();
	};
	const openFold = (id) => setFold(id, true);
	const closeFold = (id) => setFold(id, false);
	const confirmSelector = (container) => (container ? `${container} [data-homes-confirm]` : "[data-homes-confirm]");
	const waitConfirm = async (container = "") => {
		const sel = confirmSelector(container);
		const at = JSON.stringify(sel);
		const accept = JSON.stringify(`${sel} [data-homes-accept]`);
		const cancel = JSON.stringify(`${sel} [data-homes-cancel]`);
		await b.wait(
			`Boolean(document.querySelector(${at})?.checkVisibility() && document.querySelector(${accept})?.checkVisibility() && document.querySelector(${cancel})?.checkVisibility())`,
		);
		await noModal();
		await fits();
		return sel;
	};
	const cancelConfirm = async (container = "") => {
		const sel = confirmSelector(container);
		await b.click(`${sel} [data-homes-cancel]`);
		await b.wait(`!document.querySelector(${JSON.stringify(sel)})?.checkVisibility()`);
		await noModal();
	};
	const acceptConfirm = async (container = "") => {
		const sel = confirmSelector(container);
		await b.click(`${sel} [data-homes-accept]`);
		await b.wait(`!document.querySelector(${JSON.stringify(sel)})?.checkVisibility()`);
		await noModal();
		await fits();
	};
	const shoot = async (name) => {
		if (process.env.SETTINGS_SHOTS) await b.screenshot(join(process.env.SETTINGS_SHOTS, `${name}.png`));
	};
	const replaceInput = async (selector, value) => {
		await b.click(selector);
		await b.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && 'select' in el) el.select(); })()`,
		);
		await b.call("Input.insertText", { text: value });
	};
	const typeSession = async (selector, value) => {
		await replaceInput(selector, value);
		// 输入会话后异步查询目标名称，中英文校验结果可能折行并推移下方按钮，等该输入行更新完说明再继续操作。
		const at = JSON.stringify(selector);
		const wanted = JSON.stringify(value);
		await b.wait(
			`(() => { const input = document.querySelector(${at}); if (!input || input.value !== ${wanted}) return false; const text = input.labels?.[0]?.innerText ?? ""; return !text.includes("/w/…/UUID") && /在本机找不到此会话|was not found on this Pi|会话：|Session:|此链接指向工作区|points to a workspace|link is to a workspace|此会话在本机|is on this Pi and archived|暂时无法核实|Can't verify|已绑定到主题|Already bound to topic/i.test(text); })()`,
		);
	};
	let initialLocale;
	const setLocale = async (pick) => {
		const client = await server.client(page.as, ctx);
		let target = pick;
		let wantedLang = pick;
		try {
			await client.root(async (host) => {
				const choice = await host.get(LocaleChoice, {});
				if (initialLocale === undefined) {
					initialLocale = {
						pick: await until(choice.pick, () => true, host),
						lang: await b.evaluate("document.documentElement.lang"),
					};
				}
				if (pick === null) {
					target = initialLocale.pick;
					wantedLang = initialLocale.lang;
				}
				await choice.choose(target, host);
			}, ctx);
		} finally {
			await client.close(ctx);
		}
		if (wantedLang) {
			await b.wait(`document.documentElement.lang === ${JSON.stringify(wantedLang)}`);
			// 等关键状态行译文重绘完成，避免 documentElement.lang 已切换但 React 尚未更新文案。
			const translated = wantedLang.startsWith("zh")
				? "/在线|延迟|需要处理|状态未知|就绪|未初始化|正在同步|刚刚|分钟前|小时前|天前|从未同步/.test(text)"
				: "/online|delayed|attention|unknown|Ready|Not set up|Syncing|Synced|Never/i.test(text) && !/[\\u4e00-\\u9fff]/.test(text)";
			await b.wait(
				`(() => { const el = document.querySelector('[data-homes-status]'); if (!el) return true; const text = el.innerText; return ${translated}; })()`,
			);
		}
	};
	return {
		pi,
		entries,
		list,
		openThing,
		waitStatus,
		waitRefreshIdle,
		clickRefresh,
		fits,
		noModal,
		unchecked,
		checked,
		isDisabled,
		rowValue,
		waitRowValue,
		foldExpanded,
		openFold,
		closeFold,
		waitConfirm,
		cancelConfirm,
		acceptConfirm,
		shoot,
		replaceInput,
		typeSession,
		setLocale,
	};
}
