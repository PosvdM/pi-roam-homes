import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import test from "node:test";
import { person, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-roam/v1/worker";
import { Inbox } from "../packages/courier/contract.ts";
import { ctx, eventually, sessionWorker, two } from "./roam.mjs";

async function sync(node) {
	await node.call("manage", "sync");
	return eventually(
		() => node.call("manage", "status"),
		(v) => v.status !== "syncing",
	);
}
const checklist = { authorization: "允许联调演示", progress: "准备完毕", revision: "v1", changes: "无", files: "演示文档" };
const send = { key: "demo-01", to: "laptop", kind: "handoff", text: "演示交接", checklist };
const lookup = async (node, id) => (await node.call("use", "list", { id })).letters[0];
const confirm = (node, id, action) => node.call("use", "respond", { id, action, text: "确认", checklist });
async function run(h, method, args) {
	const code = `return await tools.posvdm__courier__inbox__${method}(${JSON.stringify(args)})`;
	h.respond([reply([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }), reply("结束")]);
	assert.equal((await h.ask("虚构演示", ctx)).status, "done");
	return h.results().at(-1).text;
}

test("独立安装：跨实例发信、回执、断线重发和双方交接", async (t) => {
	const { a, b, folder } = await two(t, "courier", Inbox);
	const { pi } = await thingsStore(a.server.host, ctx);
	await assert.rejects(a.call("manage", "route", { session: pi, notify: true }));
	const h1 = await a.harness();
	const h2 = await b.harness();
	assert.match(await run(h1, "send", send), /无权收发|forbidden/);
	await a.call("manage", "route", { session: h1.session, notify: false });
	await b.call("manage", "route", { session: h2.session, notify: false });
	await rename(folder, `${folder}.down`);
	const queued = await run(h1, "send", send);
	assert.match(queued, /演示交接/);
	const id = "desk/demo-01";
	assert.equal((await sync(a)).status, "error");
	assert.equal(await lookup(b, id), undefined);
	await rename(`${folder}.down`, folder);
	assert.equal((await sync(a)).pending, 0);
	await sync(b);
	assert.match(await run(h2, "list", {}), /演示交接/);
	assert.equal((await lookup(b, id)).state, "received");
	await sync(a);
	assert.equal((await lookup(a, id)).state, "received");
	await assert.rejects(confirm(a, id, "release"));
	await assert.rejects(confirm(b, id, "take"));
	await assert.rejects(b.call("use", "respond", { id, action: "ready", text: "未核对" }));
	assert.match(await run(h2, "respond", { id, action: "ready", text: "准备", checklist }), /ready/);
	await sync(b);
	await sync(a);
	assert.equal((await confirm(a, id, "release")).state, "released");
	await assert.rejects(confirm(a, id, "cancel"));
	await sync(a);
	await sync(b);
	assert.equal((await confirm(b, id, "take")).state, "taken");
	assert.equal((await confirm(b, id, "take")).state, "taken");
	await sync(b);
	await sync(a);
	assert.equal((await lookup(a, id)).state, "taken");
	await a.restart();
	await sync(a);
	const letter = await a.call("use", "send", send);
	assert.equal(letter.state, "taken");
	assert.equal(letter.steps.length, 4);
	await assert.rejects(a.call("use", "send", { ...send, text: "换了内容" }));
	const receiver = await sessionWorker(a, ["收到通知"]);
	await a.call("manage", "route", { session: receiver.session, notify: true });
	const newId = (await b.call("use", "send", { to: "desk", key: "q", text: "能帮我查演示吗？", kind: "help" })).id;
	await sync(b);
	await sync(a);
	const notice = await eventually(receiver.entries, (items) => items.some((i) => i.kind === "pi.assistant"));
	assert.match(JSON.stringify(notice), /信使有新信件/);
	assert.doesNotMatch(JSON.stringify(notice), /能帮我查演示/);
	await a.call("use", "respond", { id: newId, action: "reply", text: "可以" });
	await sync(a);
	await sync(b);
	assert.equal((await lookup(b, newId)).state, "replied");
	await person(b.server, { name: "Guest", in: [h2.workspace], role: "viewer" }, ctx);
	assert.match(await run(h2, "list", {}), /单人实例|forbidden/);
});
