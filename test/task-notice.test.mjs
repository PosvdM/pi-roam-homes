import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { constant, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { standing } from "../packages/courier/card-access.ts";
import { ctx, entriesOf, eventually, makeProject, setDefaultModel, workspaceSession } from "./homes-roam.mjs";
import { enableTaskPair, findDeliveryEntries, runCourierTool, startTaskRelay, twoTaskHomes, waitTaskReady } from "./task-roam.mjs";

test("发起会话归档时通知暂停，恢复后只唤醒一次；会话删除后停止通知，其他会话不受影响", async (t) => {
	let homesRef;
	let release;
	const released = new Promise((resolve) => {
		release = resolve;
	});
	// 暂缓全部结果，先归档和删除发起会话，再放行。
	const relay = await startTaskRelay(t, () => homesRef.url, {
		beforeTaskPost: async ({ data }) => {
			if (data?.kind === "result") await released;
		},
	});
	const { a, b, homes } = await twoTaskHomes(t, {
		hubUrl: (device, service) => {
			homesRef = service;
			return device === "laptop" ? relay.url : service.url;
		},
	});
	t.after(release);
	await enableTaskPair(a, b);
	await setDefaultModel(b, ["远端结论"]);
	const project = await makeProject(a, "归档与删除");
	const open = async (name) => {
		const { session } = await workspaceSession(a, project, ["就绪"], { name });
		const made = await runCourierTool(a, session, "spawn", { key: "task", to: "laptop", title: name, text: "请给出结论" });
		assert.equal(made.ok, true, made.error);
		return { session, id: made.value.id };
	};
	const archived = await open("归档会话");
	const removed = await open("删除会话");
	const control = await open("对照会话");
	const inProject = (run) =>
		a.server.host.root(async (root) => run(withTicks(await root.get(Workspace, { workspace: project }), "move"), root), ctx);
	const archive = (value) =>
		inProject((place, root) => place.archiveWorkspace({ workspace: archived.session, archived: value }, root));
	const cards = async ({ session }, id) => findDeliveryEntries(await entriesOf(a, session, undefined, 100), { kind: "task", id });
	const quiet = async (ms) => {
		for (const end = Date.now() + ms; Date.now() < end; await wait(250))
			assert.equal((await a.call("manage", "status")).problem, "", "归档或删除的会话不应产生持续警告");
	};

	await archive(true);
	await inProject((place, root) => place.removeWorkspace({ workspace: removed.session }, root));
	release();
	await eventually(
		() => homes.snapshot().tasks.filter(({ data }) => data.kind === "result").length,
		(count) => count === 3,
	);
	await eventually(
		() => cards(control, control.id),
		(found) => found.length === 1,
	);
	await quiet(8000);
	await a.restart();
	await waitTaskReady(a);
	await quiet(5000);

	// 恢复后自动补投，再次归档、恢复和重启都不重复唤醒。
	await archive(false);
	const delivered = async () => {
		const entries = await entriesOf(a, archived.session, undefined, 100);
		const [card] = findDeliveryEntries(entries, { kind: "task", id: archived.id });
		return !!card && entries.some(({ kind, id }) => kind === "pi.assistant" && id > card.entry.id);
	};
	await eventually(delivered, (value) => value, 50_000);
	await archive(true);
	await quiet(4000);
	await archive(false);
	await a.restart();
	await waitTaskReady(a);
	await quiet(6000);
	assert.equal((await cards(archived, archived.id)).length, 1);
	assert.equal((await cards(control, control.id)).length, 1);
	// 已删除会话的通知不转给其他会话。
	for (const other of [archived, control]) assert.deepEqual(await cards(other, removed.id), []);
});

test("实例还原备份期间找不到会话时不当作已删除", async () => {
	const ask = (rows, restoring = false) => {
		const things = { archivedOf: async () => rows.shift() ?? [], restoring: constant(restoring) };
		return standing({ ...ctx, get: async () => things }, "会话");
	};
	const row = (archived) => [{ workspace: "会话", archived }];
	assert.equal(await ask([row(false)]), "live");
	assert.equal(await ask([row(true)]), "archived");
	assert.equal(await ask([]), "deleted");
	assert.equal(await ask([], true), "unknown");
	// 两次读取之间还原完成。
	assert.equal(await ask([[], row(false)]), "live");
});
