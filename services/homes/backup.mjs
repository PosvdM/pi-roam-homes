import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	BackupConflictError,
	BackupError,
	BackupSafetyError,
	createGhApi,
	gitBlobSha1,
	pushBackup,
	validateRepo,
} from "./github.mjs";
import { MANAGED_MARKER, parseBackupState, renderBackup } from "./markdown.mjs";

export {
	BackupConflictError,
	BackupError,
	BackupSafetyError,
	createGhApi,
	gitBlobSha1,
	MANAGED_MARKER,
	parseBackupState,
	pushBackup,
	renderBackup,
	validateRepo,
};

const USAGE = "用法：node services/homes/backup.mjs <Homes 数据目录> <owner/repo>";

/** 读取 Homes 快照、渲染 Markdown 并单向增量推送到 GitHub 私有仓库。 */
export async function runBackup({ dir, repo, readSnapshot, serverModule = "./server.mjs", api, signal } = {}) {
	if (typeof dir !== "string" || !dir.trim()) throw new BackupError(USAGE, "INVALID_ARGS");
	validateRepo(repo);

	const resolvedDir = resolve(dir);
	let stats;
	try {
		stats = statSync(resolvedDir);
	} catch {
		throw new BackupError("找不到指定的 Homes 数据目录", "DIR_NOT_FOUND");
	}
	if (!stats.isDirectory()) throw new BackupError("指定的 Homes 数据路径不是目录", "DIR_NOT_FOUND");

	let reader = readSnapshot;
	if (typeof reader !== "function") {
		let mod;
		try {
			mod = await import(serverModule);
		} catch {
			throw new BackupError("无法加载 Homes 服务端模块以读取快照", "SERVER_MODULE_UNAVAILABLE");
		}
		if (typeof mod?.readSnapshot !== "function") {
			throw new BackupError("Homes 服务端模块未导出 readSnapshot", "SERVER_MODULE_INVALID");
		}
		reader = mod.readSnapshot;
	}

	let snapshot;
	try {
		snapshot = reader(resolvedDir);
	} catch (error) {
		if (error instanceof BackupError) throw error;
		throw new BackupError("读取 Homes 数据快照失败，请检查数据目录是否已初始化且可读", "SNAPSHOT_READ_FAILED");
	}
	const files = renderBackup(snapshot);
	const client = api ?? createGhApi();
	return pushBackup({ repo, files, api: client, signal });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
	const stdout = deps.stdout ?? ((line) => console.log(line));
	const stderr = deps.stderr ?? ((line) => console.error(line));
	if (!Array.isArray(argv) || argv.length !== 2 || argv[0]?.startsWith("-") || argv[1]?.startsWith("-")) {
		stderr(USAGE);
		return 1;
	}
	const [dir, repo] = argv;
	try {
		const result = await runBackup({
			dir,
			repo,
			readSnapshot: deps.readSnapshot,
			serverModule: deps.serverModule,
			api: deps.api,
			signal: deps.signal,
		});
		if (result.committed) {
			const deletedPart = result.deleted > 0 ? `，清理旧托管文件 ${result.deleted} 个` : "";
			stdout(
				`备份完成：向 ${result.repo} 的 ${result.branch} 分支提交了 ${result.uploaded} 个文件${deletedPart}（共 ${result.total} 个，未变化 ${result.unchanged} 个，提交 ${result.commit.slice(0, 7)}）。`,
			);
		} else {
			stdout(`备份无变化：${result.repo} 的 ${result.branch} 分支已是最新（共 ${result.total} 个文件）。`);
		}
		return 0;
	} catch (error) {
		const message = error instanceof BackupError ? error.message : "备份执行失败，请检查数据目录、仓库配置和 GitHub CLI 登录。";
		stderr(message);
		return 1;
	}
}

function isDirectRun() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isDirectRun()) {
	process.exitCode = await main(process.argv.slice(2));
}
