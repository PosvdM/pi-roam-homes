// 收录状态页面测试共用的页面操作和模拟编年史服务端。
// 模拟服务端的权限仍由正式的 gate 校验，档案和设置保存在状态文件中，测试可直接改写以模拟后台变化。
import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Archive, Browse, targetPath } from "./browse-page-harness.mjs";

/** 阅读页上的收录和删除操作。 */
export const OPS = "[data-chronicle-keep], [data-chronicle-delete]";

export const OWN_DEVICE = "desk-main";
export const PEER_DEVICE = "laptop-peer";
/** 两台设备各有一个相同 ID 的会话，用于检查操作不会作用到另一台设备。 */
export const SHARED_ID = "11111111-1111-4111-8111-111111111111";
export const LEGACY_ID = "22222222-2222-4222-8222-222222222222";
export const UNRESOLVED_ID = "33333333-3333-4333-8333-333333333333";
export const UNKNOWN_ID = "44444444-4444-4444-8444-444444444444";
export const REMOVING_ID = "55555555-5555-4555-8555-555555555555";
export const OWN_TEXT = "OWN-ARCHIVE-BODY-501";
export const PEER_TEXT = "PEER-ARCHIVE-BODY-502";
export const DUE = Date.UTC(2031, 2, 4, 12);

const AT = 1_790_000_000_000;
const row = (device, session, title, text, order, retention) => ({
	device,
	session,
	title,
	rev: 1,
	retention,
	messages: [
		{ conversation: "conv-1", entry: 1, at: AT + order * 1000, role: "user", text },
		{ conversation: "conv-1", entry: 2, at: AT + order * 1000 + 1, role: "assistant", text: `${title}的回复` },
	],
});

export const initialState = () => ({
	days: 14,
	daysRev: 1,
	rows: [
		row(OWN_DEVICE, SHARED_ID, "本机待收录会话", OWN_TEXT, 9, { phase: "active", due: DUE, sync: "local", transport: "homes" }),
		row(PEER_DEVICE, SHARED_ID, "另一设备的永久会话", PEER_TEXT, 8, {
			phase: "permanent",
			sync: "confirmed",
			transport: "homes",
		}),
		// 旧传输不会确认永久状态，即使上报为已确认也不能显示为已同步。
		row(OWN_DEVICE, LEGACY_ID, "旧传输永久会话", "旧传输正文", 7, {
			phase: "permanent",
			sync: "confirmed",
			transport: "folder",
		}),
		row(PEER_DEVICE, LEGACY_ID, "另一设备的旧传输会话", "另一设备旧传输正文", 6, {
			phase: "permanent",
			sync: "confirmed",
			transport: "folder",
		}),
		row(OWN_DEVICE, UNRESOLVED_ID, "本机未核实会话", "未核实正文", 5, { phase: "unresolved", sync: "local", transport: "homes" }),
		row(OWN_DEVICE, REMOVING_ID, "等待移除的会话", "等待移除正文", 3, { phase: "removing", sync: "unknown", transport: "homes" }),
		// 服务端没有提供收录状态。
		row(OWN_DEVICE, UNKNOWN_ID, "缺少状态的会话", "缺少状态正文", 4, null),
	],
});

/** 建立状态目录，并返回读写状态、暂停读取和查看调用记录的方法。 */
export async function createRetentionStore(dir) {
	const file = join(dir, "state.json");
	const trace = join(dir, "trace.jsonl");
	const save = async (state) => {
		await writeFile(`${file}.test`, JSON.stringify(state));
		await rename(`${file}.test`, file);
	};
	const load = async () => JSON.parse(await readFile(file, "utf8"));
	await save(initialState());
	await writeFile(trace, "");
	return {
		load,
		reset: async () => {
			await save(initialState());
			await writeFile(trace, "");
		},
		change: async (edit) => {
			const state = await load();
			edit(state);
			await save(state);
		},
		calls: async () =>
			(await readFile(trace, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		/** 下一次读取消息时取得快照后等待放行，用于模拟迟到的结果。 */
		hold: () => writeFile(join(dir, "hold"), ""),
		held: join(dir, "held"),
		release: () => writeFile(join(dir, "release"), ""),
		returned: join(dir, "returned"),
		server: retentionServer(dir),
	};
}

function retentionServer(dir) {
	return `import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { defineFacet, forbidden, invalid } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { gate } from "./core/policy.ts";
import { Archive, type Overview } from "./contract.ts";
import { Browse, type PageMessage, type RetentionInfo } from "./page-kind.ts";

type Row = {
	device: string;
	session: string;
	title: string;
	rev: number;
	retention: Omit<RetentionInfo, "local" | "revision"> | null;
	messages: PageMessage[];
};
type State = { days: number; daysRev: number; rows: Row[]; failure?: string };
const dir = ${JSON.stringify(dir)};
const own = ${JSON.stringify(OWN_DEVICE)};
const at = (name: string) => join(dir, name);
const load = (): State => JSON.parse(readFileSync(at("state.json"), "utf8"));
const save = (state: State) => writeFileSync(at("state.json"), JSON.stringify(state));
const record = (method: string, args: unknown) => appendFileSync(at("trace.jsonl"), JSON.stringify({ method, args }) + "\\n");
const infoOf = (row: Row) =>
	row.retention === null ? {} : { retention: { ...row.retention, local: row.device === own, revision: "rev-" + row.rev } };
const find = (state: State, { device, session }: { device: string; session: string }) =>
	state.rows.find((row) => row.device === device && row.session === session);

export default defineFacet((host) => {
	thingServer(host, Browse, {
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			/** 同步读取、比对和写入，与正式实现的同一事务等价。 */
			const target = (args: { device: string; session: string; revision: string }) => {
				if (args.device !== own) throw forbidden("只能在来源设备上操作");
				const state = load();
				if (state.failure !== undefined) throw invalid("args", state.failure);
				const row = find(state, args);
				return { state, row, stale: row !== undefined && args.revision !== "rev-" + row.rev };
			};
			return {
				sessions: async ({ device }, ctx) => {
					await check(ctx);
					const rows = load().rows;
					return {
						ready: true,
						devices: [...new Set(rows.map((row) => row.device))],
						sessions: rows
							.filter((row) => device === undefined || row.device === device)
							.map((row) => ({
								device: row.device,
								session: row.session,
								title: row.title,
								preview: row.messages[0]!.text,
								at: row.messages.at(-1)!.at,
								count: row.messages.length,
								...infoOf(row),
							})),
						more: false,
					};
				},
				messages: async (args, ctx) => {
					await check(ctx);
					const row = find(load(), args);
					const page = {
						ready: true,
						messages: row?.messages ?? [],
						hasBefore: false,
						hasAfter: false,
						...(row === undefined ? {} : { title: row.title, ...infoOf(row) }),
					};
					if (!existsSync(at("hold"))) return page;
					unlinkSync(at("hold"));
					writeFileSync(at("held"), "");
					const deadline = Date.now() + 15_000;
					while (!existsSync(at("release"))) {
						if (Date.now() >= deadline) throw new Error("等待放行超时");
						await sleep(20);
					}
					writeFileSync(at("returned"), "");
					return page;
				},
				branch: async (_, ctx) => {
					await check(ctx);
					return { ready: true, messages: [], hasBefore: false, hasAfter: false, path: [], complete: false };
				},
				connections: async (_, ctx) => {
					await check(ctx);
					return { links: [] };
				},
				keep: async (args, ctx) => {
					await check(ctx);
					record("keep", args);
					const { state, row, stale } = target(args);
					if (row === undefined) return { status: "missing" };
					// 与正式服务端一致：已决定移除的档案不能再永久收录。
					if (stale || row.retention?.phase === "removing") return { status: "stale" };
					row.rev += 1;
					row.retention = { phase: "permanent", sync: "pending", transport: "homes" };
					save(state);
					return { status: "kept" };
				},
				remove: async (args, ctx) => {
					await check(ctx);
					record("remove", args);
					const { state, row, stale } = target(args);
					if (row === undefined) return { status: "missing" };
					if (stale) return { status: "stale" };
					state.rows = state.rows.filter((each) => each !== row);
					save(state);
					return { status: "removed" };
				},
			};
		},
	});
	const overview = (): Overview => ({
		device: own,
		transport: "homes",
		status: "ready",
		pending: 0,
		filtered: 0,
		lastSync: Date.now(),
		problem: "",
		devices: [{ device: own, online: true, lastSeen: Date.now() }],
		grants: [],
		defaults: { archive: true, read: false },
		progress: { total: 0, done: 0, failed: 0, running: false },
	});
	const daysOf = ({ days, daysRev }: State) => ({ days, revision: "days-" + daysRev });
	thingServer(host, Archive, {
		accepts: { 2: {}, 3: {} },
		implement: ({ caller, self }) => {
			const check = gate(caller, self);
			const status = async (_: unknown, ctx: Parameters<typeof check>[0]) => {
				await check(ctx);
				return overview();
			};
			return {
				status,
				grant: status,
				defaults: status,
				inherit: status,
				rescan: status,
				forget: status,
				sync: status,
				locate: async (_, ctx) => {
					await check(ctx);
					return { state: "missing" };
				},
				search: async () => ({ messages: [] }),
				read: async () => ({ messages: [] }),
				path: async () => ({ messages: [], complete: false }),
				retention: async (_, ctx) => {
					await check(ctx);
					return daysOf(load());
				},
				setRetention: async (args, ctx) => {
					await check(ctx);
					record("setRetention", args);
					const state = load();
					if (args.revision !== daysOf(state).revision) throw invalid("args", "等待天数已在别处更改");
					state.days = args.days;
					state.daysRev += 1;
					save(state);
					return daysOf(state);
				},
			};
		},
	});
});
`;
}

/** 为已打开的编年史页面附加列表、阅读和页内确认操作。 */
export async function retentionOps(h) {
	const { browser: b } = h;
	const browse = await h.thingId(Browse.name);
	const archive = await h.thingId(Archive.name);
	const shown = (selector) => b.wait(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
	const gone = (selector) => b.wait(`!document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
	const count = (selector) => b.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
	const textOf = (selector) => b.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
	const has = (selector, text) =>
		b.wait(`(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '').includes(${JSON.stringify(text)})`);
	const list = async () => {
		await h.page.open(targetPath([h.pi], { kind: "thing", workspace: h.pi, thing: browse }));
		await shown('[data-chronicle-page="list"] [data-chronicle-sessions]');
	};
	const rowOf = (device, session) => `[data-scroll-anchor="${device}~${session}"]`;
	const read = async (device, session) => {
		await b.click(rowOf(device, session));
		await shown('[data-chronicle-page="session"] [data-chronicle-messages]');
		await shown("[data-chronicle-retention]");
	};
	const back = async () => {
		await b.click("[data-chronicle-back]");
		await shown('[data-chronicle-page="list"]');
	};
	const confirmAt = (kind) => `[data-chronicle-curate-confirm="${kind}"]`;
	/** 打开确认，并检查先取消、不抢焦点、不使用弹窗。 */
	const ask = async (kind) => {
		await b.click(kind === "keep" ? "[data-chronicle-keep]" : "[data-chronicle-delete]");
		await shown(`${confirmAt(kind)} [data-homes-accept]`);
		const buttons =
			await b.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${confirmAt(kind)} button`)})].map((button) => ({
			accept: button.hasAttribute('data-homes-accept'),
			top: button.getBoundingClientRect().top,
			bottom: button.getBoundingClientRect().bottom,
			focused: button === document.activeElement,
		}))`);
		assert.deepEqual(
			buttons.map((button) => button.accept),
			[false, true],
			"取消应排在确认之前",
		);
		assert.ok(buttons[0].top < buttons[1].top && !buttons.some((button) => button.focused));
		assert.ok(buttons[1].bottom <= (await b.evaluate("innerHeight")), "确认按钮应在可见区域内");
		await h.noUnexpectedModal();
		await h.fitsViewport();
		return textOf(confirmAt(kind));
	};
	const cancel = async (kind) => {
		await b.click(`${confirmAt(kind)} [data-homes-cancel]`);
		await gone(confirmAt(kind));
	};
	const accept = (kind) => b.click(`${confirmAt(kind)} [data-homes-accept]`);
	/** 触发一次定期刷新。 */
	const poll = () => b.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
	return { ...h, b, browse, archive, shown, gone, count, textOf, has, list, rowOf, read, back, ask, cancel, accept, poll };
}
