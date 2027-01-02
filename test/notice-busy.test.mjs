import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { drawnInput } from "@earendil-works/pi-roam/v1/harness";
import { callAnswer, owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { IdleWriter } from "../packages/courier/card-access-contract.ts";
import { Delivery } from "../packages/courier/cards-contract.ts";
import { Inbox } from "../packages/courier/contract.ts";
import { ctx, eventually, twoHomes, workspaceSession } from "./homes-roam.mjs";

const checklist = { authorization: "演示", progress: "准备", revision: "v1", changes: "无", files: "齐全" };

/** 在脚本模型收到输入前暂停，让交接在同一轮对话中推进。 */
async function heldPlugin(dir) {
	const plugin = join(dir, "courier");
	await cp(resolve(process.env.HOMES_PACKED_DIR ?? "dist", "courier"), plugin, { recursive: true });
	const worker = join(plugin, "worker.ts");
	const source = await readFile(worker, "utf8");
	assert.match(source, /serveCardWriter\(host\);/);
	const gate = `
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { courier as testCourier } from "./plugin.ts";

function pause(self) {
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: testCourier.id("notice-test"),
			hooks: [
				hook(GenerationTask, {
					beforeRequest: async ({ messages }, _api, context) => {
						const last = JSON.stringify(messages.findLast(m => m.role === "user"));
						for (const key of ["first", "second"]) {
							if (!last?.includes("等待-" + key)) continue;
							while (!existsSync(join(${JSON.stringify(dir)}, key)))
								await wait(25, undefined, { signal: context.abortSignal });
						}
					},
				}),
			],
		}),
	]);
}
`;
	await writeFile(worker, source.replace("serveCardWriter(host);", "serveCardWriter(host); pause(self);") + gate);
	return plugin;
}

test("真实会话忙时只写主卡，已接手不再提醒；只查看未接手的放行在闲时提醒一次", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "notice-busy-"));
	try {
		await t.test("双机交接", async (t) => {
			const { a, b } = await twoHomes(t, "courier", Inbox, { pluginPath: await heldPlugin(dir) });
			const list = (key) => `await tools.posvdm__courier__inbox__list({id:"desk/${key}"})`;
			const take = { id: "desk/first", action: "take", text: "确认", checklist };
			const worker = await workspaceSession(b, (await thingsStore(b.server.host, ctx)).pi, [
				callAnswer("codemode", {
					code: `${list("first")};return await tools.posvdm__courier__inbox__respond(${JSON.stringify(take)})`,
				}),
				"已接手",
				callAnswer("codemode", { code: `return ${list("second")}` }),
				"只查看",
				"已提醒",
			]);
			const { session, entries } = worker;
			await b.call("manage", "route", { session, notify: true });
			const rpc = (host, method, args = {}) =>
				host.root(async (root) => (await root.get(IdleWriter, { session }))[method](args, root), ctx);
			const client = await b.server.client(await owner(b.server, ctx), ctx);
			await assert.rejects(rpc(client, "probe"), { code: "forbidden" });
			const probe = () => rpc(b.server.host, "probe");
			const stale = await probe();
			const cards = (items) => items.filter((e) => e.kind === Delivery.kind).map((e) => drawnInput(e)?.data ?? e.data);
			const state = (node, id, want) =>
				eventually(
					async () => (await node.call("use", "list", { id })).letters[0]?.state,
					(s) => s === want,
				);
			for (const key of ["first", "second"]) {
				const asking = worker.ask(`等待-${key}`);
				await eventually(probe, (v) => v === "");
				const { id } = await a.call("use", "send", { to: "laptop", kind: "handoff", text: "演示", checklist, key });
				await eventually(entries, (items) => cards(items).some((c) => c.id === id));
				await b.call("use", "respond", { id, action: "ready", text: "准备", checklist });
				await state(a, id, "ready");
				await a.call("use", "respond", { id, action: "release", text: "放行", checklist });
				await state(b, id, "released");
				await wait(3600);
				assert.equal(await probe(), "");
				await writeFile(join(dir, key), "");
				await asking;
				await eventually(probe);
				if (key === "first") {
					await state(a, id, "taken");
					assert.equal(await rpc(b.server.host, "remind", { stamp: stale, text: "过期提醒", requestId: "stale" }), false);
					await wait(3600);
					assert.doesNotMatch(JSON.stringify(await entries()), /信使有新信件|过期提醒/);
				}
			}
			await eventually(entries, (items) => cards(items).some((c) => c.update));
			await wait(3600);
			const items = await entries();
			assert.deepEqual(cards(items), [
				{ kind: "mail", id: "desk/first" },
				{ kind: "mail", id: "desk/second" },
				{ kind: "mail", id: "desk/second", update: true },
			]);
			assert.equal(items.filter((e) => e.kind === "pi.assistant").length, 5);
		});
	} finally {
		await rm(dir, { recursive: true, force: true, maxRetries: 5 });
	}
});
