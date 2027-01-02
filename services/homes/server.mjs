import { closeSync, fsyncSync, openSync, rmSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { homesPaths } from "../../packages/core/homes.ts";
import { maxBody, parseCheckpoint, parseSubmission, Refusal } from "./protocol.mjs";
import { Store } from "./store.mjs";

export { readSnapshot } from "./store.mjs";

/** @typedef {import("../../packages/core/homes.ts").Channel} Channel */

/** 客户端据此区分 Homes 自身的错误和反向代理生成的错误。 */
const protocolHeader = { "x-homes-protocol": "1" };
// 每台设备可连续发送 1200 个请求，之后每秒恢复 50 个，足够首次补录使用。
const burst = 1200;
const refill = 50;
const maxWaiting = 32;
const maxWatches = 16;
const authTimeout = 5000;
const heartbeat = 30_000;
const seenInterval = 60_000;
/** fetch 拒绝连接这些端口。系统分配的端口不会低于 1024，因此省略更低的部分。 */
const blockedPorts = new Set([
	1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** @param {string} dir @param {string} device @returns {string} 令牌只在此时返回，库中仅保存哈希。 */
export function registerDevice(dir, device) {
	const store = new Store(dir);
	try {
		return store.register(device);
	} finally {
		store.close();
	}
}
/** @param {string} dir @param {string} device */
export function revokeDevice(dir, device) {
	const store = new Store(dir);
	try {
		store.revoke(device);
	} finally {
		store.close();
	}
}

async function readJson(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > maxBody) break;
		chunks.push(chunk);
	}
	if (size > maxBody) {
		// 丢弃剩余内容，否则客户端会一直等待发送完，收不到响应。接收时长受 requestTimeout 限制。
		request.resume();
		throw new Refusal(400, "请求体超过 512 KiB");
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	} catch {
		throw new Refusal(400, "请求体不是有效的 JSON");
	}
}
/** continuity 放在查询参数中。旧版服务会以 400 拒绝，不会忽略它而让客户端漏收。 */
function cursorOf(query, channel) {
	const found = /^after=(\d{1,16})(?:&continuity=(\d{1,16}))?$/.exec(query);
	const after = Number(found?.[1]);
	const continuity = found?.[2] === undefined ? undefined : Number(found[2]);
	const supported = continuity === undefined || ((channel === "chronicle" || channel === "courier") && continuity <= after);
	if (!found || !Number.isSafeInteger(after) || !supported) throw new Refusal(400, "同步游标格式错误");
	return { after, continuity };
}
/** 日志只记录错误代码。错误消息和堆栈可能带有请求内容。 */
function report(error) {
	const code = typeof error?.code === "string" ? error.code : "UNKNOWN";
	console.error(`Homes 处理请求失败：${code}${error?.errcode ? ` ${Number(error.errcode)}` : ""}`);
}

class Homes {
	#store;
	/** 已认证的连接。 @type {Map<import("ws").WebSocket,{channel:Channel,device:string,grant:string,alive:boolean}>} */
	#watches = new Map();
	#waiting = 0;
	#stopped = false;
	#budgets = new Map();
	#seen = new Map();
	#sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
	#timers;
	/** @param {string} dir */
	constructor(dir) {
		this.#store = new Store(dir);
		this.#timers = [setInterval(() => this.#sweep(), 1000), setInterval(() => this.#beat(), heartbeat)];
	}
	#saw(device, force = false) {
		const now = Date.now();
		const seen = this.#seen.get(device) ?? { at: 0, saved: 0 };
		seen.at = now;
		this.#seen.set(device, seen);
		if (this.#stopped || (!force && now - seen.saved < seenInterval)) return;
		seen.saved = now;
		try {
			this.#store.touch(device, now);
		} catch (error) {
			report(error);
		}
	}
	#spend(grant) {
		const now = Date.now();
		const budget = this.#budgets.get(grant) ?? { left: burst, at: now };
		budget.left = Math.min(burst, budget.left + (Math.max(0, now - budget.at) / 1000) * refill);
		budget.at = now;
		this.#budgets.set(grant, budget);
		if (budget.left < 1) throw new Refusal(429, "请求过于频繁，请稍后重试");
		budget.left--;
	}

	/** @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response */
	async #answer(request, response) {
		if (request.headers.origin !== undefined) throw new Refusal(403, "不接受浏览器跨站请求");
		const [path, query, ...rest] = (request.url ?? "").split("?");
		const channel =
			path === homesPaths.chronicle
				? "chronicle"
				: path === homesPaths.courier
					? "courier"
					: path === homesPaths.tasks
						? "tasks"
						: path === homesPaths.retention && this.#store.retention
							? "retention"
							: undefined;
		if (!channel && path !== homesPaths.devices) throw new Refusal(404, "接口不存在");
		const token = /^Bearer ([\w-]+)$/i.exec(request.headers.authorization ?? "")?.[1];
		const { device, grant } = this.#store.login(token);
		const { method } = request;
		const proof = request.headers["x-homes-checkpoint"];
		const checkpoint = channel && (method === "GET" || method === "POST") ? parseCheckpoint(proof) : undefined;
		// 成功和出错时都原样返回，客户端据此确认反向代理没有丢弃或改写该请求头。
		if (checkpoint) response.setHeader("x-homes-checkpoint", String(proof));
		// 客户端据此区分旧版服务不认识新字段和当前服务拒绝内容。
		if (channel === "chronicle" || channel === "courier") response.setHeader("x-homes-continuity", "1");
		this.#spend(grant);
		this.#saw(device);
		if (method !== "GET" && !(channel && method === "POST")) throw new Refusal(405, "请求方法不受支持");
		if (channel && !checkpoint) {
			if (proof === undefined) throw new Refusal(428, "请求缺少同步水位", "checkpoint_required");
			throw new Refusal(400, "同步水位格式错误");
		}
		if (channel && method === "GET") {
			if (rest.length) throw new Refusal(400, "同步游标格式错误");
			const { after, continuity } = cursorOf(query ?? "after=0", channel);
			return this.#store.changes(device, channel, after, checkpoint, continuity);
		}
		if (query !== undefined) throw new Refusal(400, "该接口不接受查询参数");
		if (!channel) {
			const presence = this.#presence(device);
			response.setHeader("x-homes-tasks", "1");
			response.setHeader("x-homes-continuity", "1");
			if (this.#store.retention) response.setHeader("x-homes-retention", "1");
			return presence;
		}
		const submission = parseSubmission(channel, await readJson(request));
		const { receipt, audience, linked } = this.#store.submit(grant, channel, submission, checkpoint);
		if (audience) this.#wake(channel, audience);
		if (linked) this.#wake("chronicle", linked);
		return receipt;
	}
	#presence(self) {
		const online = new Set([...this.#watches.values()].map(({ device }) => device));
		const now = Date.now();
		return this.#store
			.devices()
			.map(({ name, seen, version }) => ({
				device: name,
				online: online.has(name),
				lastSeen: online.has(name) ? now : Math.max(seen, this.#seen.get(name)?.at ?? 0),
				registration: version,
			}))
			.sort((a, b) => Number(b.device === self) - Number(a.device === self));
	}
	/** @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response */
	async handle(request, response) {
		let status = 200;
		let body;
		try {
			body = await this.#answer(request, response);
		} catch (error) {
			if (request.destroyed && !request.complete) return;
			if (error instanceof Refusal) ({ status, body } = error);
			else {
				report(error);
				status = 503;
				body = { error: "unavailable", message: "服务暂时不可用" };
			}
		}
		if (response.destroyed) return;
		const bytes = Buffer.from(JSON.stringify(body));
		response.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": bytes.length,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...protocolHeader,
			...(status === 429 ? { "retry-after": "5" } : {}),
		});
		response.end(bytes);
	}

	/** @param {import("node:http").IncomingMessage} request @param {import("node:stream").Duplex} socket @param {Buffer} head */
	upgrade(request, socket, head) {
		socket.on("error", () => socket.destroy());
		const refusal =
			request.headers.origin !== undefined
				? "403 Forbidden"
				: request.url !== homesPaths.watch
					? "404 Not Found"
					: this.#waiting >= maxWaiting
						? "503 Service Unavailable"
						: undefined;
		if (refusal) {
			socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			return;
		}
		this.#sockets.handleUpgrade(request, socket, head, (watch) => this.#greet(watch));
	}
	/** @param {import("ws").WebSocket} watch */
	#greet(watch) {
		this.#waiting++;
		let waiting = true;
		const settle = () => {
			if (!waiting) return;
			waiting = false;
			this.#waiting--;
			clearTimeout(timer);
		};
		const timer = setTimeout(() => watch.terminate(), authTimeout);
		watch.on("error", () => watch.terminate());
		watch.on("close", () => {
			settle();
			const known = this.#watches.get(watch);
			this.#watches.delete(watch);
			if (known) this.#saw(known.device, true);
		});
		watch.once("message", (bytes, binary) => {
			settle();
			try {
				const { channel, device, grant } = this.#admit(bytes, binary);
				this.#watches.set(watch, { channel, device, grant, alive: true });
				watch.on("pong", () => {
					const known = this.#watches.get(watch);
					if (known) known.alive = true;
				});
				this.#saw(device);
				// 先登记再通知，认证期间的更新不会漏掉。
				watch.send(JSON.stringify({ channel }));
			} catch (error) {
				if (!(error instanceof Refusal)) report(error);
				watch.close(error instanceof Refusal ? 1008 : 1011);
			}
		});
	}
	#admit(bytes, binary) {
		let frame;
		try {
			frame = binary ? undefined : JSON.parse(bytes.toString());
		} catch {}
		const channel = frame?.channel;
		const known =
			channel === "chronicle" || channel === "courier" || channel === "tasks" || (channel === "retention" && this.#store.retention);
		if (!known) throw new Refusal(400, "首帧格式错误");
		const { device, grant } = this.#store.login(frame.token);
		this.#spend(grant);
		if ([...this.#watches.values()].filter((watch) => watch.device === device).length >= maxWatches)
			throw new Refusal(429, "连接数过多");
		return { channel, device, grant };
	}
	/** @param {Channel} channel @param {string[]|"all"} audience */
	#wake(channel, audience) {
		this.#expel();
		for (const [watch, known] of this.#watches) {
			if (known.channel !== channel || (audience !== "all" && !audience.includes(known.device))) continue;
			if (watch.bufferedAmount > 64 * 1024) watch.terminate();
			else if (watch.readyState === watch.OPEN) watch.send(JSON.stringify({ channel }));
		}
	}
	#expel() {
		for (const [watch, { grant }] of this.#watches) {
			try {
				this.#store.identify(grant);
			} catch (error) {
				if (!(error instanceof Refusal)) {
					report(error);
					return;
				}
				this.#watches.delete(watch);
				this.#budgets.delete(grant);
				watch.close(1008);
			}
		}
	}
	/** 撤销可能由另一个进程写入，因此定时核对现有连接。 */
	#sweep() {
		this.#expel();
		this.#store.scrub();
	}
	#beat() {
		for (const [watch, known] of this.#watches) {
			if (!known.alive) {
				watch.terminate();
				continue;
			}
			known.alive = false;
			watch.ping();
		}
	}
	stop() {
		this.#stopped = true;
		for (const timer of this.#timers) clearInterval(timer);
		for (const [device, { at }] of this.#seen) {
			try {
				this.#store.touch(device, at);
			} catch (error) {
				report(error);
			}
		}
		for (const watch of this.#sockets.clients) watch.terminate();
	}
	close() {
		this.#store.close();
	}
}

/** port 为 0 时由系统分配。 @param {{dir:string,port?:number}} options @returns {Promise<{url:string,close():Promise<void>}>} */
export async function startHomes({ dir, port = 8787 }) {
	const homes = new Homes(dir);
	const server = createServer(
		{ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 30_000, keepAliveTimeout: 65_000 },
		(request, response) => void homes.handle(request, response),
	);
	server.maxConnections = 256;
	server.on("upgrade", (request, socket, head) => homes.upgrade(request, socket, head));
	const listen = () =>
		new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, "127.0.0.1", () => {
				server.off("error", reject);
				resolve(/** @type {import("node:net").AddressInfo} */ (server.address()).port);
			});
		});
	let bound;
	try {
		bound = await listen();
		for (let retry = 0; port === 0 && blockedPorts.has(bound) && retry < 20; retry++) {
			await new Promise((resolve) => server.close(resolve));
			bound = await listen();
		}
	} catch (error) {
		homes.stop();
		homes.close();
		throw error;
	}
	server.on("error", report);
	let closing;
	const shutdown = async () => {
		const closed = new Promise((resolve) => server.close(resolve));
		homes.stop();
		server.closeIdleConnections();
		// 给正在处理的请求留出返回时间。
		const timer = setTimeout(() => server.closeAllConnections(), 2000);
		await closed;
		clearTimeout(timer);
		homes.close();
	};
	return {
		url: `http://127.0.0.1:${bound}`,
		close() {
			closing ??= shutdown();
			return closing;
		},
	};
}

/** 先独占新建文件，再登记设备。任何一步失败都不留下可用的令牌。 */
function add(dir, device, output) {
	const handle = openSync(output, "wx", 0o600);
	let registered = false;
	try {
		const token = registerDevice(dir, device);
		registered = true;
		writeSync(handle, token);
		fsyncSync(handle);
		closeSync(handle);
	} catch (error) {
		try {
			closeSync(handle);
		} catch {}
		if (registered) revokeDevice(dir, device);
		rmSync(output, { force: true });
		throw error;
	}
}

const usage = `用法：
  node services/homes/server.mjs serve DIR [PORT]
  node services/homes/server.mjs add DIR DEVICE OUTPUT_FILE
  node services/homes/server.mjs revoke DIR DEVICE`;

/** @param {string[]} argv */
async function main([command, dir, ...args]) {
	if (command === "serve" && dir && args.length <= 1) {
		const port = Number(args[0] ?? 8787);
		if (!/^\d+$/.test(args[0] ?? "8787") || port > 65535) throw new Error("端口应为 0 至 65535 的整数");
		const homes = await startHomes({ dir, port });
		for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void homes.close());
		console.log(`Homes 服务已启动：${homes.url}`);
	} else if (command === "add" && dir && args.length === 2) {
		add(dir, args[0], args[1]);
		console.log("设备已登记，令牌已写入指定文件。");
	} else if (command === "revoke" && dir && args.length === 1) {
		revokeDevice(dir, args[0]);
		console.log("设备已撤销。");
	} else throw new Error(usage);
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
