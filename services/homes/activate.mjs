import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BackupError } from "./backup-errors.mjs";
import { CUTOVER_DEVICE, CUTOVER_KEY } from "./backup-lineage.mjs";
import { formatStateComment, parseBackupState, renderBackup } from "./markdown.mjs";
import { cutoverData, readEvents, readRetentionSnapshot, retentionVersion } from "./retention-backup.mjs";

const USAGE = `用法：
  node services/homes/activate.mjs <Homes 数据目录> --readme <备份仓库根 README.md 的本地副本>
  node services/homes/activate.mjs <Homes 数据目录> --empty
从未备份过时使用 --empty。运行前请停止 Homes 服务和定时备份，并保留数据库的离线副本。切换后不能撤销。`;
const legacyVersion = 2;
const maxReadmeBytes = 1024 * 1024;

function need(ok, message, code = "ACTIVATION_REFUSED") {
	if (!ok) throw new BackupError(message, code);
}

/** 只读取本机的普通文件，不跟随符号链接，也不接受网址。 */
function readReadme(path) {
	need(
		typeof path === "string" && path && !/^[a-z][a-z0-9+.-]+:\/\//i.test(path),
		"请提供根 README.md 的本地文件路径",
		"INVALID_ARGS",
	);
	let bytes;
	try {
		need(lstatSync(path).isFile(), "根 README.md 的副本必须是普通文件");
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		try {
			const stats = fstatSync(fd);
			need(stats.isFile() && stats.size <= maxReadmeBytes, "根 README.md 的副本必须是不超过 1 MiB 的普通文件");
			bytes = readFileSync(fd);
		} finally {
			closeSync(fd);
		}
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch (error) {
		if (error instanceof BackupError) throw error;
		throw new BackupError("无法读取根 README.md 的副本", "README_UNREADABLE");
	}
}

/** 切换不能撤销，因此只接受备份程序原样写出的状态行，不容忍多余或改动过的字段。 */
function legacyState(text) {
	const parsed = parseBackupState(text);
	need(parsed.kind === "valid", "该文件不是有效的备份根 README.md，或状态标记已损坏", "INVALID_README");
	const { state } = parsed;
	need(state.v === 1, "该 README.md 来自已切换的备份仓库，不能用于切换", "INVALID_README");
	need(text.split(/\r?\n/)[1] === formatStateComment(state), "README.md 的状态标记被改动过", "INVALID_README");
	const started = state.maxSeq > 0;
	need(started === Boolean(state.tip) && started === state.anchors.length > 0, "README.md 的状态标记不完整", "INVALID_README");
	return state;
}

/** 切换前最后一次备份须能在本库中找到对应的事件。正文已因禁录清除时，仍可用事件编号核对。 */
function checkHistory(db, state) {
	const events = readEvents(db, state.maxSeq);
	const last = events.at(-1);
	const entities = new Set(events.map(({ e }) => e));
	const known =
		state.maxSeq === 0 ||
		(last?.seq === state.maxSeq &&
			last.e === state.tip.e &&
			last.u === state.tip.u &&
			state.anchors.every((anchor) => entities.has(anchor)) &&
			(!state.tasks || events.some(({ channel }) => channel === "tasks")));
	need(
		known,
		"README.md 与数据库的历史不符，未作任何改动。请确认两者属于同一套 Homes，README.md 取自备份仓库的最新提交，且数据库没有还原过旧副本。",
		"HISTORY_MISMATCH",
	);
}

function begin(db) {
	try {
		// 独占模式下，只要其他进程仍打开着数据库就会失败，可据此发现没有停止的服务。
		db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
	} catch {
		throw new BackupError("数据库正在使用或无法写入。请先停止 Homes 服务和定时备份，并使用服务的系统账户运行", "DATABASE_BUSY");
	}
}

/**
 * 将数据库从 v2 切换到 v3。切换后，备份只新增已永久收录的对话。
 * readme 是旧备份仓库根 README.md 的本地副本。从未备份过时改传 empty: true。
 * 全部检查和写入在同一事务中完成，任何一步失败都不改动数据库。
 * @param {{dir:string,readme?:string,empty?:boolean}} options
 */
export function activateRetention({ dir, readme, empty = false }) {
	need(typeof dir === "string" && dir.trim(), USAGE, "INVALID_ARGS");
	need(empty ? readme === undefined : readme !== undefined, "请在 --readme 和 --empty 中选择一项", "INVALID_ARGS");
	const state = empty ? { maxSeq: 0 } : legacyState(readReadme(readme));
	const path = join(resolve(dir), "homes-server.sqlite");
	let found = false;
	try {
		found = lstatSync(path).isFile();
	} catch {
		// 下面统一提示。
	}
	need(found, "找不到 Homes 数据库。新建的库请先启动一次服务，停止后再切换", "DATABASE_NOT_FOUND");

	const db = new DatabaseSync(path, { timeout: 1000 });
	try {
		begin(db);
		const version = db.prepare("PRAGMA user_version").get().user_version;
		need(version !== retentionVersion, "该数据库已经切换，无需重复操作", "ALREADY_ACTIVE");
		need(version === legacyVersion, "数据库版本不受支持", "UNSUPPORTED_DATABASE");
		need(db.prepare("PRAGMA quick_check(1)").get().quick_check === "ok", "数据库已损坏，未作任何改动", "DATABASE_CORRUPT");
		need(
			!db.prepare("SELECT 1 FROM updates WHERE channel IN ('cutover','retention') OR device=? LIMIT 1").get(CUTOVER_DEVICE),
			"数据库中有来历不明的永久收录记录，未作任何改动",
			"DATABASE_CORRUPT",
		);
		checkHistory(db, state);
		const { lastInsertRowid } = db
			.prepare("INSERT INTO updates(anchor,channel,device,key,kind,data) VALUES (?,'cutover',?,?,'cutover',?)")
			.run(randomBytes(16).toString("hex"), CUTOVER_DEVICE, CUTOVER_KEY, cutoverData(state.maxSeq, state.tip ?? null));
		db.exec(`PRAGMA user_version=${retentionVersion}`);
		// 提交前先完整读取并渲染一次，避免切换到无法备份的状态。
		renderBackup(readRetentionSnapshot(db));
		db.exec("COMMIT");
		return { seq: Number(lastInsertRowid), freeze: state.maxSeq };
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	} finally {
		db.close();
	}
}

export function main(argv = process.argv.slice(2), { stdout = console.log, stderr = console.error } = {}) {
	const [dir, mode, readme, ...rest] = argv;
	const withReadme = mode === "--readme" && readme !== undefined;
	const empty = mode === "--empty" && readme === undefined;
	if (!dir || dir.startsWith("-") || rest.length || !(withReadme || empty)) {
		stderr(USAGE);
		return 1;
	}
	try {
		const { seq, freeze } = activateRetention({ dir, ...(empty ? { empty } : { readme }) });
		const kept = freeze ? `切换前已备份到序号 ${freeze}，这部分内容会保留，其余` : "";
		stdout(`已切换（序号 ${seq}）。${kept}对话在永久收录后才备份。请使用同一版本的服务和备份脚本。`);
		return 0;
	} catch (error) {
		stderr(error instanceof BackupError ? error.message : "切换失败，未作任何改动。请检查数据库是否完整，以及目录权限。");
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

if (isDirectRun()) process.exitCode = main();
