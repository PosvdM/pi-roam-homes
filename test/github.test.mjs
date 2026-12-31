import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { github } from "../packages/core/github.ts";
import { maxBlobBytes } from "../packages/core/remote.ts";

const secret = "ghp_test_secret";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const file = (id) => `chronicle/v1/${id.slice(0, 2)}/${id}.bin`;
const sha = (digit) => digit.repeat(40);
const info = { full_name: "Me/Store", private: true, visibility: "private", fork: false, default_branch: "sync/main" };
const bytes = Buffer.from("密文");
const id = hash(bytes);

/** routes 的键为“方法 路径”，值为响应内容、Response 或函数。未列出的请求返回 404。 */
function fake(routes, repo = "me/store") {
	const calls = [];
	const request = async (url, init) => {
		assert.ok(url.startsWith("https://api.github.com/repos/me/store"));
		assert.equal(init.redirect, "manual");
		assert.equal(init.headers.authorization, `Bearer ${secret}`);
		const key = `${init.method} ${url.slice("https://api.github.com/repos/me/store".length)}`;
		calls.push({ key, body: init.body && JSON.parse(init.body) });
		const found = { "GET ": info, ...routes }[key];
		const value = typeof found === "function" ? await found(init) : found;
		if (value === undefined) return new Response(secret, { status: 404 });
		return value instanceof Response ? value : Response.json(value);
	};
	return { calls, remote: github(repo, async () => secret, request) };
}

test("拒绝格式不正确的仓库名和 id", async () => {
	for (const repo of ["store", "me/..", "me/a/b", "me/a?b", "https://github.com/me/store", "me/store\n"])
		assert.throws(() => github(repo, async () => secret), /owner\/name/);
	const { remote, calls } = fake({});
	await assert.rejects(remote.get("../x"), /id 不正确/);
	await assert.rejects(remote.put(id, Buffer.from("其他内容")), /与 id 不符/);
	const large = Buffer.alloc(maxBlobBytes + 1);
	await assert.rejects(remote.put(hash(large), large), /大小上限/);
	assert.equal(calls.length, 0);
});

test("只接受名称相符的非 fork 私有仓库", async () => {
	const cases = [
		[{ private: false, visibility: "public" }, /不是私有/],
		[{ visibility: "internal" }, /不是私有/],
		[{ visibility: undefined }, /不是私有/],
		[{ fork: true }, /fork/],
		[{ full_name: "me/renamed" }, /改名/],
		[{ default_branch: null }, /默认分支/],
	];
	for (const [change, message] of cases) {
		const { remote, calls } = fake({ "GET ": { ...info, ...change } });
		await assert.rejects(remote.list(), message);
		await assert.rejects(remote.put(id, bytes), message);
		assert.equal(calls.length, 2);
	}
	const moved = fake({ "GET ": () => new Response(null, { status: 301, headers: { location: "https://example.com/" } }) });
	await assert.rejects(moved.remote.list(), /301：仓库已改名/);
	assert.equal(moved.calls.length, 1);
});

test("列出密文并忽略其他路径", async () => {
	const { remote } = fake({
		"GET /branches/sync%2Fmain": { commit: { sha: sha("f"), commit: { tree: { sha: sha("a") } } } },
		[`GET /git/trees/${sha("a")}?recursive=1`]: {
			truncated: false,
			tree: [
				{ path: "README.md", type: "blob" },
				{ path: file(id), type: "blob" },
				{ path: file(id), type: "tree" },
				{ path: `chronicle/v1/${id[0] === "0" ? "11" : "00"}/${id}.bin`, type: "blob" },
				{ path: `old/${file(id)}`, type: "blob" },
			],
		},
	});
	assert.deepEqual(await remote.list(), [id]);
});

test("文件树被截断时逐级读取", async () => {
	const folder = (path, digit) => ({ path, type: "tree", sha: sha(digit) });
	const routes = {
		"GET /branches/sync%2Fmain": { commit: { sha: sha("f"), commit: { tree: { sha: sha("a") } } } },
		[`GET /git/trees/${sha("a")}?recursive=1`]: { truncated: true, tree: [] },
		[`GET /git/trees/${sha("a")}`]: { truncated: false, tree: [folder("docs", "f"), folder("chronicle", "b")] },
		[`GET /git/trees/${sha("b")}`]: { truncated: false, tree: [folder("v1", "c"), folder("v2", "f")] },
		[`GET /git/trees/${sha("c")}`]: { truncated: false, tree: [folder(id.slice(0, 2), "d"), folder("other", "f")] },
		[`GET /git/trees/${sha("d")}`]: { truncated: false, tree: [{ path: `${id}.bin`, type: "blob" }] },
	};
	assert.deepEqual(await fake(routes).remote.list(), [id]);
	routes[`GET /git/trees/${sha("d")}`].truncated = true;
	await assert.rejects(fake(routes).remote.list(), /不完整/);
});

test("下载时检查大小和内容", async () => {
	const key = `GET /contents/${file(id)}`;
	const get = (body) => fake({ [key]: { sha: sha("c") }, [`GET /git/blobs/${sha("c")}`]: () => new Response(body) }).remote.get(id);
	assert.deepEqual(Buffer.from(await get(bytes)), bytes);
	await assert.rejects(get("已损坏"), /与 id 不符/);
	await assert.rejects(get(Buffer.alloc(maxBlobBytes + 1)), /大小上限/);
});

test("上传密文，重复上传时核对已有内容", async () => {
	const path = `/contents/${file(id)}`;
	const created = fake({ [`PUT ${path}`]: () => Response.json({}, { status: 201 }) });
	await created.remote.put(id, bytes);
	const { body } = created.calls.at(-1);
	assert.deepEqual(Buffer.from(body.content, "base64"), bytes);
	assert.equal(body.branch, "sync/main");
	assert.equal("sha" in body, false);

	const again = (old) =>
		fake({
			[`PUT ${path}`]: () => new Response(null, { status: 422 }),
			[`GET ${path}`]: old ? { sha: sha("c") } : undefined,
			[`GET /git/blobs/${sha("c")}`]: old,
		}).remote.put(id, bytes);
	await again(() => new Response(bytes));
	await assert.rejects(
		again(() => new Response("其他内容")),
		/与 id 不符/,
	);
	await assert.rejects(again(undefined), /422/);
	const conflict = fake({ [`PUT ${path}`]: () => new Response(null, { status: 409 }) });
	await assert.rejects(conflict.remote.put(id, bytes), /409/);
});

test("错误不包含令牌和响应内容", async () => {
	const leak = async () => {
		throw new Error(secret, { cause: secret });
	};
	const ok = async () => secret;
	const remotes = [
		github("me/store", leak, async () => Response.json(info)),
		github("me/store", ok, leak),
		github("me/store", ok, async () => new Response(secret, { status: 401 })),
		github("me/store", ok, async () => new Response(secret)),
		// 令牌含换行时，Headers 的报错带有完整的请求头。
		github(
			"me/store",
			async () => `${secret}\n${secret}`,
			async (_url, init) => Response.json(info, { headers: init.headers }),
		),
	];
	for (const remote of remotes)
		await assert.rejects(remote.list(), (error) => {
			assert.doesNotMatch(`${error.stack}${JSON.stringify(error)}`, new RegExp(secret));
			assert.equal(error.cause, undefined);
			return true;
		});
});

test("可以取消请求、响应读取和令牌读取", async () => {
	const reason = new Error("已取消");
	const never = () => new Promise(() => {});
	const untilAbort = (_url, { signal }) =>
		new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
	const slowBody = async (_url, { signal }) =>
		new Response(new ReadableStream({ start: (stream) => signal.addEventListener("abort", () => stream.error(signal.reason)) }));
	for (const [token, request] of [
		[never, never],
		[async () => secret, untilAbort],
		[async () => secret, slowBody],
	]) {
		const control = new AbortController();
		const work = github("me/store", token, request).get(id, control.signal);
		setTimeout(() => control.abort(reason), 5);
		await assert.rejects(work, reason);
	}
	const { remote, calls } = fake({});
	await assert.rejects(remote.list(AbortSignal.abort(reason)), reason);
	assert.equal(calls.length, 0);
});

test("请求超时", async (t) => {
	const control = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => control.signal);
	const work = github("me/store", () => new Promise(() => {})).get(id, new AbortController().signal);
	control.abort();
	await assert.rejects(work, /超时/);
});

test("短密文从 Git Blob 读取，重复上传也不依赖文件接口的文本转换", async () => {
	const binary = Buffer.from(Array.from({ length: 288 }, (_, i) => (i % 255) + 1));
	const block = hash(binary);
	const path = `/contents/${file(block)}`;
	const blob = sha("d");
	const { remote, calls } = fake({
		"GET /branches/sync%2Fmain": { commit: { commit: { tree: { sha: sha("a") } } } },
		[`GET /git/trees/${sha("a")}?recursive=1`]: { truncated: false, tree: [{ type: "blob", path: file(block), sha: blob }] },
		[`GET ${path}`]: { sha: blob, size: binary.length, content: Buffer.from(binary.toString()).toString("base64") },
		[`GET /git/blobs/${blob}`]: () => new Response(binary),
		[`PUT ${path}`]: () => new Response(null, { status: 422 }),
	});
	assert.deepEqual(await remote.list(), [block]);
	assert.deepEqual(await remote.get(block), binary);
	assert.equal(calls.at(-1).key, `GET /git/blobs/${blob}`);
	assert.ok(!calls.some(({ key }) => key === `GET ${path}`));
	await remote.put(block, binary);
	assert.equal(calls.at(-1).key, `GET /git/blobs/${blob}`);
});
