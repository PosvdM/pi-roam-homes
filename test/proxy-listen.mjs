import { once } from "node:events";

/** 测试代理在 /probe 直接返回 200。只在系统分配了 fetch 禁用的端口时换端口，不重试业务请求。 */
export async function listenProxy(server) {
	for (let attempt = 1; ; attempt++) {
		await once(server.listen(0, "127.0.0.1"), "listening");
		const origin = `http://127.0.0.1:${server.address().port}`;
		try {
			const reply = await fetch(`${origin}/probe`, { signal: AbortSignal.timeout(5000) });
			await reply.body?.cancel();
			if (reply.status !== 200) throw new Error(`测试代理探测失败：HTTP ${reply.status}`);
			return origin;
		} catch (error) {
			await new Promise((done) => server.close(done));
			if (error.cause?.message !== "bad port" || attempt >= 20) throw error;
		}
	}
}
