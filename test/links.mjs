// Pi Roam 的检查和测试要为插件目录创建链接。Windows 普通用户可以创建目录联接。
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

if (process.platform === "win32") {
	const link = fs.symlink;
	fs.symlink = (source, dest, type) => link(source, dest, type === "dir" ? "junction" : type);
	syncBuiltinESMExports();
}
