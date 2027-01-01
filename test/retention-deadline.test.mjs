import assert from "node:assert/strict";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { allow, constant, defineFacet, deny, PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { ActivityFeed, Feed } from "../packages/chronicle/feed.ts";
import { Library } from "../packages/chronicle/library.ts";
import { RetentionLink } from "../packages/chronicle/retention-link.ts";
import { RetentionRunner } from "../packages/chronicle/retention-runner.ts";
import { configureHub, openHub } from "../packages/core/hub.ts";
import { soleMember } from "../packages/core/personal.ts";
import { renderBackup } from "../services/homes/backup.mjs";
import { chronicleEntityHash } from "../services/homes/backup-lineage.mjs";
import { ctx, eventually, LEAVE_OUT, sessionWorker, startHomesServer } from "./homes-roam.mjs";

const period = 14 * 24 * 60 * 60 * 1000;

/** 只加载正式工作进程。测试端负责装配本机库、调度和同步，所有会话逐个授权。 */
async function workerPlugin(root) {
	const dir = join(root, "chronicle");
	await mkdir(dir);
	for (const file of ["plugin.json", "plugin.ts", "worker.ts", "capture.ts", "contract.ts", "feed.ts", "retention-clock.ts"])
		await copyFile(new URL(`../packages/chronicle/${file}`, import.meta.url), join(dir, file));
	return dir;
}

test("升级后由 Roam 重新核实最后活动，满 14 天的对话才进入 Homes 可读备份", async (t) => {
	const homes = await startHomesServer(t, { retention: true, manageCleanup: false });
	const dir = join(homes.root, "desk");
	const device = "desk";
	let library, server, runner, link, now;
	t.after(async () => {
		await runner?.stop();
		await server?.close(ctx);
		await link?.close();
		await library?.close();
		await homes.cleanup();
		assert.deepEqual(server?.errors, []);
	});
	configureHub(dir, { url: homes.url, device, token: homes.register(device) });
	library = new Library(openHub("chronicle", dir));
	await library.start();

	// 首轮保留 Roam 原始时间。快进后每轮问答视作发生在同一毫秒，消息和活动摘要使用同一个测试时钟。
	const reports = [];
	const facet = defineFacet((host) => {
		const admit = (_, p) => constant(p.kind === "worker" ? allow({ session: p.session }) : deny("只接受本会话工作进程"));
		const single = (context) => server.host.root(soleMember, context);
		host.serve(
			Feed,
			(_, _p, { session }) => ({
				cursor: async ({ conversation }, context) => ((await single(context)) ? library.cursor(session, conversation) : null),
				append: async (batch, context) => {
					if (!(await single(context))) return null;
					const messages = batch.messages.map((m) => ({ ...m, at: now ?? m.at }));
					return library.append(session, { ...batch, messages });
				},
			}),
			{ admit },
		);
		host.serve(
			ActivityFeed,
			(_, _p, { session }) => ({
				from: async (_, context) => ((await single(context)) ? library.surveyFrom(session) : null),
				report: async (survey, context) => {
					if (!(await single(context))) return false;
					const activity = survey.activity && survey.since ? { first: now, last: now, gap: 0 } : survey.activity;
					const saved = library.surveyed(session, { ...survey, activity });
					if (saved) reports.push({ session, now, ...survey });
					return saved;
				},
			}),
			{ admit },
		);
	});
	server = await testServer(
		{
			plugins: [await workerPlugin(homes.root), TEST_MODEL_PROVIDER],
			facets: [{ name: "test.deadline", facet }],
			leaveOut: LEAVE_OUT,
			idleMs: 1000,
		},
		ctx,
	);
	const idle = () => eventually(async () => Object.keys(await server.workers(ctx)).length === 0);
	const backup = () => [...renderBackup(homes.snapshot()).values()].join("\n");
	const active = ({ session }) =>
		homes.snapshot().retention.events.some((e) => e.kind === "active" && e.e === chronicleEntityHash(device, session));
	const uploaded = async ({ session }, count) => {
		const messages = await eventually(
			() => library.messages({ device, session, direction: "newer" }).messages,
			(rows) => rows.length === count,
		);
		await eventually(() => library.status().pending === 0);
		return messages;
	};
	const seed = async (name) => {
		const chat = await sessionWorker({ server }, [`${name}答复`, `${name}续答`]);
		library.grant({ session: chat.session, archive: "all", read: false });
		await chat.ask(name);
		const messages = await uploaded(chat, 2);
		assert.ok(active(chat));
		assert.deepEqual(
			messages.map((m) => m.text),
			[name, `${name}答复`],
		);
		return { ...chat, last: messages.at(-1).at };
	};
	const quiet = await seed("远洋");
	const delayed = await seed("浅滩");
	await idle();
	await library.close();
	await homes.restart();
	assert.ok(active(quiet) && active(delayed));
	assert.doesNotMatch(backup(), /浅滩|远洋/);

	// 在旧档案上首次启用静默期。工作进程均已退出，只有调度器能发起扫描。
	now = quiet.last + period - 1;
	const archive = openHub("chronicle", dir);
	library = new Library(archive, { now: () => now });
	await library.start();
	const entry = (chat) => library.retention.entry(chat.session);
	link = new RetentionLink({ dir, archive, allowed: (s) => library.retention.canPublish(s), changed: () => runner?.wake() });
	await link.start();
	await eventually(() => link.ready());
	for (const chat of [delayed, quiet]) assert.equal(entry(chat).scanned, false);
	const runtime = await server.host.registry(ServerRuntime, ctx);
	runner = new RetentionRunner({ library, link, runtime: () => runtime.value, ctx });
	for (const chat of [delayed, quiet]) {
		await eventually(() => entry(chat).scanned);
		assert.ok(reports.some((r) => r.session === chat.session && r.after === 0 && r.activity?.last === chat.last));
		assert.equal(entry(chat).last, chat.last);
		assert.equal(entry(chat).due, chat.last + period);
	}
	await idle();
	assert.equal(entry(quiet).phase, "active");
	assert.doesNotMatch(backup(), /浅滩|远洋/);

	// 到期时没有工作进程。必须再收到一次无新活动的报告，不能仅凭上次扫描结果转为永久。
	now++;
	runner.wake();
	await eventually(() => link.state(device, quiet.session) === "confirmed");
	assert.ok(reports.some((r) => r.session === quiet.session && r.now === now && r.since === quiet.last && r.activity === null));
	assert.equal(entry(quiet).phase, "permanent");
	assert.equal(entry(delayed).phase, "active");
	assert.match(backup(), /远洋答复/);
	await idle();
	now++;
	await quiet.ask("远洋续聊");
	await eventually(() => backup().includes("远洋续答"));
	assert.equal(entry(quiet).phase, "permanent");

	// 另一会话在到期前一毫秒续聊。到新的期限时原会话已归档，无法再次核实。
	now = delayed.last + period - 1;
	await delayed.ask("浅滩补记");
	await eventually(() => entry(delayed).last === now);
	assert.equal((await uploaded(delayed, 4)).at(-1).at, now);
	const postponed = now + period;
	assert.equal(entry(delayed).due, postponed);
	await idle();
	await server.host.root(async (root) => {
		const workspace = await root.get(Workspace, { workspace: PI_WORKSPACE });
		await workspace.archiveWorkspace({ workspace: delayed.session, archived: true }, root);
	}, ctx);
	now = postponed;
	runner.wake();
	await eventually(() => runner.waiting === 1);
	assert.equal(entry(delayed).phase, "active");
	assert.ok(active(delayed));
	assert.doesNotMatch(backup(), /浅滩/);
	assert.match(backup(), /远洋续聊/);
	assert.equal(runner.problem, "");
});
