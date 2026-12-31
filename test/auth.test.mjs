import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { credentials, locateGh } from "../packages/core/auth.ts";
import { directory, init, load, setAuth } from "../packages/core/config.ts";

async function sandbox(t) {
	const home = await mkdtemp(join(tmpdir(), "homes gh-"));
	t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
	return home;
}

test("默认只读专用文件，未知模式、相对路径和其他程序均被拒绝", async (t) => {
	const home = await sandbox(t);
	assert.throws(() => locateGh("."), /找不到/);
	for (const auth of [null, {}, { kind: "gh", executable: "gh" }, { kind: "gh", executable: process.execPath }])
		assert.throws(() => credentials(home, auth), /配置无效/);
	const token = credentials(home);
	await assert.rejects(token());
	await writeFile(join(home, "github.token"), "example-file\n");
	assert.equal(await token(), "example-file");
	const dir = join(home, "folder");
	init("courier", dir, "demo", { folder: home });
	await assert.rejects(setAuth("courier", dir, "gh"), /文件夹/);
});

test("查找 gh 时跳过同名目录，Windows 可使用引号包围的 PATH 条目", async (t) => {
	const home = await sandbox(t);
	const name = process.platform === "win32" ? "gh.exe" : "gh";
	const first = join(home, "first");
	await mkdir(join(first, name), { recursive: true });
	const file = join(home, name);
	await writeFile(file, "", { mode: 0o700 });
	assert.equal(locateGh([first, home].join(delimiter)).executable, file);
	if (process.platform === "win32") assert.equal(locateGh(`"${home}"`).executable, file);
});

test("两个安装包显式切换 gh 和文件认证，保留身份与配对，不写出令牌", async (t) => {
	const home = await sandbox(t);
	const data = join(home, "data");
	await mkdir(data);
	// 把 Node 链接成临时 gh，让它运行当前目录的 auth 脚本。测试不接触真实 gh 或网络。
	const exe = join(home, process.platform === "win32" ? "gh.exe" : "gh");
	await link(process.execPath, exe).catch(() => copyFile(process.execPath, exe));
	const script = join(home, "auth");
	const successful = `if(process.argv.slice(2).join(' ')!=='token --hostname github.com'||process.env.GH_TOKEN||process.env.GITHUB_TOKEN||process.env.GH_DEBUG||process.env.GH_PROMPT_DISABLED!=='1') process.exit(1); console.log('example-gh');`;
	const failed = `console.error('stderr-private');console.log('stdout-private');process.exit(1);`;
	for (const svc of ["chronicle", "courier"]) {
		const cli = resolve("dist", svc, "setup.mjs");
		const env = {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			GH_TOKEN: "environment",
			GITHUB_TOKEN: "environment",
			GH_DEBUG: "api",
		};
		for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
		env.PATH = home;
		const run = (cmd, ...args) => {
			const result = spawnSync(process.execPath, [cli, cmd, data, ...args], { env, cwd: home, encoding: "utf8", timeout: 10000 });
			assert.ifError(result.error);
			assert.doesNotMatch(result.stdout + result.stderr, /example-gh|stderr-private|stdout-private|example-file/);
			return result;
		};
		assert.equal(run("init", "desk", "me/store").status, 0);
		const dir = directory(svc, data, home);
		const before = load(svc, dir).config;
		const file = join(dir, "device.json");
		await writeFile(join(dir, "github.token"), "example-file");
		await writeFile(script, failed);
		const error = run("auth", "gh");
		assert.equal(error.status, 1);
		assert.match(error.stderr, /gh auth status/);
		assert.deepEqual(load(svc, dir).config, before);
		await writeFile(script, successful);
		assert.equal(run("auth", "gh").status, 0);
		assert.match(run("info").stdout, /GitHub CLI/);
		assert.doesNotMatch(await readFile(file, "utf8"), /example-gh|example-file/);
		const { target } = load(svc, dir).config;
		assert.deepEqual(target.auth, { kind: "gh", executable: exe });
		await writeFile(script, failed);
		const token = credentials(dir, target.auth);
		const prev = process.cwd();
		process.chdir(home);
		try {
			await assert.rejects(token(), (e) => /gh auth status/.test(e.message) && !String(e.stack).includes("private"));
			await writeFile(script, successful);
			const retry = token();
			assert.equal(retry, token());
			assert.equal(await retry, "example-gh");
		} finally {
			process.chdir(prev);
		}
		assert.equal(run("auth", "token").status, 0);
		assert.deepEqual(load(svc, dir).config, before);
		assert.equal(await credentials(dir)(), "example-file");
	}
});
