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

export function mockHomesChronicleServer(traceFile) {
	const trace = JSON.stringify(traceFile);
	return `${TRACE_HELPER}import { defineFacet } from "@earendil-works/pi-roam/v1";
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
		implement: () => ({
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
	return `${TRACE_HELPER}import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Letter, type Overview } from "./contract.ts";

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
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => {
				record(trace, "status");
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
			route: async (args) => {
				record(trace, "route", args);
				state = { ...state, route: args };
				return structuredClone(state);
			},
			link: async ({ topic, session }) => {
				record(trace, "link", { topic, session });
				state = {
					...state,
					topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
				};
				return structuredClone(state);
			},
			list: async (args) => {
				record(trace, "list", args);
				return { letters: structuredClone(letters) };
			},
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
	});
});
`;
}

export function mockFreshChronicleServer(traceFile, overrideFile) {
	const trace = JSON.stringify(traceFile);
	const override = JSON.stringify(overrideFile);
	return `${TRACE_HELPER}import { existsSync, readFileSync } from "node:fs";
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
		implement: () => ({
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
	return `${TRACE_HELPER}import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Overview } from "./contract.ts";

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
	const syncOverride = () => {
		const raw = existsSync(overrideFile) ? readFileSync(overrideFile, "utf8").trim() : "";
		if (raw === lastMarker) return;
		lastMarker = raw;
		if (raw === "" || raw === "fresh") state = blank();
		else state = { ...blank(), ...JSON.parse(raw) };
	};
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => {
				syncOverride();
				record(trace, "status");
				return structuredClone(state);
			},
			sync: async () => {
				syncOverride();
				record(trace, "sync");
				return structuredClone(state);
			},
			route: async (args) => {
				syncOverride();
				record(trace, "route", args);
				state = { ...state, route: args };
				return structuredClone(state);
			},
			link: async ({ topic, session }) => {
				syncOverride();
				record(trace, "link", { topic, session });
				state = {
					...state,
					topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
				};
				return structuredClone(state);
			},
			list: async () => {
				record(trace, "list");
				return { letters: [] };
			},
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
	});
});
`;
}

export function mockEdgeChronicleServer(modeFile) {
	const mode = JSON.stringify(modeFile);
	return `import { existsSync, readFileSync } from "node:fs";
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
		implement: () => ({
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
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;
}

export function mockEdgeCourierServer(modeFile) {
	const mode = JSON.stringify(modeFile);
	return `import { existsSync, readFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Overview } from "./contract.ts";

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
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => {
				const current = readMode();
				if (current === "throw") throw new Error("模拟信箱状态读取失败");
				if (current === "attention") return attention();
				if (current === "fatal") return fatal();
				return structuredClone({ ...state, lastSync: Date.now() });
			},
			sync: async () => structuredClone(state),
			route: async (args) => {
				state = { ...state, route: args };
				return structuredClone(state);
			},
			link: async () => structuredClone(state),
			list: async () => ({ letters: [] }),
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
	});
});
`;
}

export function mockLiveChronicleServer(gateDir) {
	const dir = JSON.stringify(gateDir);
	return `import { existsSync, unlinkSync, writeFileSync } from "node:fs";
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
		implement: () => ({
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
			search: async () => ({ messages: [] }),
			read: async () => ({ messages: [] }),
		}),
	});
});
`;
}

export const MOCK_LIVE_COURIER_SERVER = `import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Inbox, type Letter, type Overview } from "./contract.ts";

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
	thingServer(host, Inbox, {
		implement: () => ({
			status: async () => {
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
			sync: async () => {
				throw new Error("定期刷新不应调用 sync()");
			},
			route: async (args) => {
				state = { ...state, route: args };
				return structuredClone(state);
			},
			link: async ({ topic, session }) => {
				state = {
					...state,
					topics: state.topics.map((item) => (item.id === topic ? { ...item, session } : item)),
				};
				return structuredClone(state);
			},
			list: async () => {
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
			send: async () => {
				throw new Error("not used");
			},
			respond: async () => {
				throw new Error("not used");
			},
		}),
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
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true')); })()`,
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
			`(() => { const input = document.querySelector(${at}); if (!input || input.value !== ${wanted}) return false; const text = input.labels?.[0]?.innerText ?? ""; return !text.includes("/w/…/UUID") && /在本机找不到此会话|was not found on this Pi|会话：|Session:|此链接指向工作区|points to a workspace|link is to a workspace|已绑定到主题|Already bound to topic/i.test(text); })()`,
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
