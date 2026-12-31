import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { directory, init, load, pair, setAuth } from "./config.ts";
import type { Service } from "./device.ts";

declare const SERVICE: Service;
async function main() {
	const [cmd, root, ...args] = process.argv.slice(2);
	const usage =
		"用法：node setup.mjs init <Roam 数据目录> <设备名> <owner/repo 或 file:绝对路径> [密钥文件]，或 auth <数据目录> gh|token，或 info <数据目录>，或 trust <数据目录> <设备名> <公钥>，或 revoke <数据目录> <设备名>";
	if (!root) throw new Error(usage);
	const dir = directory(SERVICE, root);
	if (cmd === "init" && (args.length === 2 || args.length === 3)) {
		const [device, dest, source] = args;
		const target = dest.startsWith("file:") ? { folder: dest.slice(5) } : { repo: dest };
		const cfg = init(SERVICE, dir, device, target, source ? readFileSync(resolve(source), "utf8").trim() : undefined);
		if (!source) {
			const path = resolve(dir, "recovery.key");
			writeFileSync(path, `${cfg.secret}\n`, { mode: 0o600, flag: "wx", flush: true });
			console.log("请把恢复密钥另存到密码管理器，再移除临时副本：", path);
		}
	} else if (cmd === "trust" && args.length === 2) pair(SERVICE, dir, args[0], args[1]);
	else if (cmd === "revoke" && args.length === 1) pair(SERVICE, dir, args[0]);
	else if (cmd === "auth" && args.length === 1 && (args[0] === "gh" || args[0] === "token")) await setAuth(SERVICE, dir, args[0]);
	else if (cmd !== "info" || args.length !== 0) throw new Error(usage);
	const cfg = load(SERVICE, dir)?.config;
	if (!cfg) throw new Error("请先初始化");
	console.log(
		"配置目录：",
		dir,
		"\n设备名：",
		cfg.device,
		"\n公钥：",
		cfg.trusted[cfg.device],
		"\n受信设备：",
		JSON.stringify(cfg.trusted, null, 2),
	);
	if ("repo" in cfg.target) {
		if (cfg.target.auth) console.log("认证：GitHub CLI（当前 github.com 账号，权限可能覆盖其他仓库）", cfg.target.auth.executable);
		else
			console.log(
				"认证：专用令牌（配置目录下的 github.token）。如需复用 GitHub CLI 登录，运行 node setup.mjs auth <数据目录> gh。",
			);
	}
	if (cmd !== "info") console.log("请重启对应的 Roam 实例。");
}
try {
	await main();
} catch (error) {
	const message = error instanceof Error ? error.message : "";
	console.error(/^[\u4e00-\u9fff]/u.test(message) ? message : "配置失败，请核对目录、密钥、权限和已有配置。");
	process.exitCode = 1;
}
