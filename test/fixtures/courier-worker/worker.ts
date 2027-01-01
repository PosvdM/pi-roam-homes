import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { courier } from "./plugin.ts";
import { registerWork } from "./work-worker.ts";

const dir = process.env.COURIER_WORK_TEST_DIR ?? "";
export default defineFacet((host, self) => {
	registerWork(host, self, { limit: Number(process.env.COURIER_WORK_TEST_LIMIT ?? 60_000), poll: 200 });
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: courier.id("work-probe"),
			hooks: [
				// 记录模型收到的内容。最后一条输入含 [hold:名称] 时，等同名文件出现后才发送请求。
				hook(GenerationTask, {
					beforeRequest: async ({ messages }, _api, context) => {
						appendFileSync(join(dir, "requests.jsonl"), `${JSON.stringify(messages)}\n`);
						const last = JSON.stringify(messages.findLast(({ role }) => role === "user"));
						const name = /\[hold:([a-z0-9-]+)\]/.exec(last)?.[1];
						while (name && !existsSync(join(dir, name))) await wait(25, undefined, { signal: context.abortSignal });
						return undefined;
					},
				}),
			],
		}),
	]);
});
