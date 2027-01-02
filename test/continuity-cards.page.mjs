// 双机自动交接后，两端真实会话页面上的卡片数量。会话记录只能说明保存了哪些引用，
// 脚本内的工具调用和提醒条目各画出什么，要在页面上核对。
import assert from "node:assert/strict";
import test from "node:test";
import { SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { Browser, DESKTOP, owner, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { advance, allowHandoff, begin, LETTER, RESUMED, STALE, twoContinuity, waitIdle, waitLetter } from "./continuity-roam.mjs";
import { ctx, eventually, setDefaultModel } from "./homes-roam.mjs";

/** 以所有者身份在真实页面中打开一台运行中实例的会话。 */
async function openSession(t, { server }, path) {
	const { person, name } = await owner(server, ctx);
	const { token } = await server.host.root(
		async (root) =>
			(await root.get(SignIns, {})).issue(
				{ person, name, provider: "test", subject: person, label: "页面测试", kind: "browser" },
				root,
			),
		ctx,
	);
	const browser = await Browser.start();
	t.after(() => browser.close());
	const origin = `http://127.0.0.1:${server.port}`;
	await browser.open(`${origin}/_pi-roam/signed-in`);
	await browser.size(DESKTOP);
	await browser.evaluate(`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)}, ${JSON.stringify(token)})`);
	await browser.open(`${origin}/w/${path.join("/")}`);
	return browser;
}

test("交接完成后两端各显示一张主卡片，各步骤和后续提醒只显示进度", { timeout: 300_000 }, async (t) => {
	const pair = await twoContinuity(t);
	const { a, b } = pair;
	await allowHandoff(a, b);
	await setDefaultModel(b, [advance, "已核对", advance, RESUMED, STALE]);
	const { id, project, source, target } = await begin(pair);
	await waitLetter(a, id, "taken");
	await Promise.all([waitIdle(a, source, 5), waitIdle(b, target, 4)]);

	// 发起端：提醒 ready、提交 release。接手端：提交 ready、提醒 release、提交 take。
	for (const [node, path, progress, answer] of [
		[a, [project, source], 2, "已放行"],
		[b, [target], 3, RESUMED],
	]) {
		const { pi } = await thingsStore(node.server.host, ctx);
		const browser = await openSession(t, node, [pi, ...path]);
		const count = (state) => `document.querySelectorAll('[data-courier-card="${state}"]').length`;
		const shown = () =>
			browser.evaluate(`({
				finished: document.body.textContent.includes(${JSON.stringify(answer)}),
				loading: ${count("loading")},
				mail: ${count("mail")},
				progress: ${count("handoffUpdate")},
				other: ["unavailable", "unlinked", "pending", "offline"].filter((state) => document.querySelector('[data-courier-card=' + state + ']')),
			})`);
		// 先等全部引用画出，再核对哪些是主卡片。
		const cards = await eventually(shown, (now) => now.finished && !now.loading && now.mail + now.progress > progress);
		assert.deepEqual([cards.mail, cards.progress, cards.other], [1, progress, []], `${node.device} 应只有一张主卡片`);
		const card = '[data-courier-card="mail"]';
		assert.equal(await browser.evaluate(`document.querySelector('${card}').dataset.state`), "taken");
		assert.ok((await browser.text(card)).includes("缓存方案"));
		assert.equal(
			await browser.evaluate(`document.body.innerText.includes(${JSON.stringify(LETTER)})`),
			false,
			"交接完成后原文应收起，也不应出现在提醒中",
		);
		await browser.leave();
		assert.deepEqual(browser.errors, []);
	}
});
