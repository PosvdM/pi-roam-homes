import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const windows = process.platform === "win32";
const program = windows ? "gh.exe" : "gh";
export type Gh = { kind: "gh"; executable: string };

function absolute(path: string) {
	return windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path);
}

// 在配置时解析路径。服务启动时的 PATH 可能不同，不能从工作目录查找同名程序。
export function locateGh(path = process.env.PATH ?? ""): Gh {
	for (const entry of path.split(delimiter)) {
		const dir = windows && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
		if (!absolute(dir)) continue;
		const executable = join(dir, program);
		try {
			if (!statSync(executable).isFile()) continue;
			accessSync(executable, constants.X_OK);
			return { kind: "gh", executable };
		} catch {
			// 继续检查下一个目录。
		}
	}
	throw new Error("找不到 GitHub CLI，请安装 gh 并检查 PATH");
}

async function login(executable: string) {
	const env = { ...process.env };
	// 只读取登录状态，避免服务或 CI 环境里的临时令牌覆盖当前账号。
	for (const name of Object.keys(env)) if (/^(?:GH_TOKEN|GITHUB_TOKEN|GH_DEBUG)$/i.test(name)) delete env[name];
	env.GH_PROMPT_DISABLED = "1";
	env.GH_NO_UPDATE_NOTIFIER = "1";
	try {
		const { stdout } = await run(executable, ["auth", "token", "--hostname", "github.com"], {
			env,
			timeout: 8000,
			windowsHide: true,
			maxBuffer: 8192,
		});
		const token = stdout.trim();
		if (token && !/\s/.test(token)) return token;
	} catch {
		// 子进程错误可能带有输出，不能传给调用方。
	}
	throw new Error("无法读取 gh 登录，请用运行 Pi Roam 的账户检查 gh auth status --hostname github.com");
}

export function credentials(dir: string, auth?: Gh): () => Promise<string> {
	if (auth === undefined) {
		return async () => {
			const value = readFileSync(join(dir, "github.token"), "utf8").trim();
			if (!value) throw new Error("未配置 GitHub 令牌");
			return value;
		};
	}
	if (
		auth?.kind !== "gh" ||
		typeof auth.executable !== "string" ||
		!absolute(auth.executable) ||
		basename(auth.executable) !== program
	)
		throw new Error("GitHub 认证配置无效");
	const { executable } = auth;
	// 一次轮询通常连续发出多个请求，短暂复用同一次读取，失败时不回退到别的凭据。
	let current: Promise<string> | undefined;
	return () => {
		if (!current) {
			const pending = login(executable);
			current = pending;
			const clear = () => {
				if (current === pending) current = undefined;
			};
			void pending.then(() => setTimeout(clear, 10000).unref(), clear);
		}
		return current;
	};
}
