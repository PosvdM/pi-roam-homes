import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { credentials, type Gh, locateGh } from "./auth.ts";
import { Codec, checkDevice, digest, type Identity, identity, type Service } from "./device.ts";
import { folderRemote } from "./folder.ts";
import { github } from "./github.ts";
import type { Remote } from "./remote.ts";

export type Config = Identity & { target: { repo: string; auth?: Gh } | { folder: string } };
export function directory(service: Service, dataDir: string, home = homedir()) {
	return join(home, ".pi-homes", service, digest(realpathSync.native(dataDir)).slice(0, 24));
}
function write(dir: string, config: Config, replace = false) {
	const path = join(dir, "device.json");
	const start = replace ? `${path}.new` : path;
	writeFileSync(start, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
	if (replace) renameSync(start, path);
}
export function init(service: Service, dir: string, device: string, target: Config["target"], secret?: string) {
	const config = { ...identity(device, secret), target };
	setup(service, dir, config);
	mkdirSync(dir, { mode: 0o700, recursive: true });
	write(dir, config);
	return config;
}
export function pair(service: Service, dir: string, peer: string, key?: string) {
	checkDevice(peer);
	const config = load(service, dir)?.config;
	if (!config || peer === config.device) throw new Error("请先初始化，并指定另一台设备");
	config.revoked ??= {};
	if (key === undefined) {
		if (!Object.hasOwn(config.trusted, peer)) throw new Error("没有对应的受信设备");
		config.revoked[peer] = config.trusted[peer];
		delete config.trusted[peer];
	} else {
		if (Object.hasOwn(config.trusted, peer) && config.trusted[peer] !== key) throw new Error("设备名已占用，不能自动换钥");
		if (Object.hasOwn(config.revoked, peer) && config.revoked[peer] !== key) throw new Error("不能复用已撤销的设备名");
		delete config.revoked[peer];
		config.trusted[peer] = key;
	}
	new Codec(service, config);
	write(dir, config, true);
}
export async function setAuth(service: Service, dir: string, mode: "gh" | "token") {
	const config = load(service, dir)?.config;
	if (!config) throw new Error("请先初始化");
	if (!("repo" in config.target)) throw new Error("本地文件夹模式不需要 GitHub 认证");
	if (mode === "gh") {
		const auth = locateGh();
		await credentials(dir, auth)();
		config.target.auth = auth;
	} else delete config.target.auth;
	write(dir, config, true);
}
function setup(service: Service, dir: string, config: Config) {
	const codec = new Codec(service, config);
	const target = config.target;
	let remote: Remote;
	if ("repo" in target) remote = github(target.repo, credentials(dir, target.auth), fetch, service);
	else {
		if (!isAbsolute(target.folder)) throw new Error("请指定绝对路径");
		remote = folderRemote(join(target.folder, service));
	}
	return { dir, codec, remote, config };
}
export function load(service: Service, dir: string) {
	const path = join(dir, "device.json");
	if (!existsSync(path)) return;
	return setup(service, dir, JSON.parse(readFileSync(path, "utf8")));
}
