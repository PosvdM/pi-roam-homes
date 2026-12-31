import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest } from "./device.ts";
import { InvalidBlob, maxBlobBytes, type Remote } from "./remote.ts";

/** 本地联调或离线交换密文用。根目录须事先创建，挂载失效时不能误写到空挂载点。 */
export function folderRemote(root: string): Remote {
	const valid = /^[a-f0-9]{64}$/;
	function file(id: string) {
		if (!valid.test(id)) throw new Error("分块名不正确");
		return join(root, id);
	}
	async function get(id: string, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const handle = await open(file(id), "r");
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > maxBlobBytes) throw new InvalidBlob("分块大小或类型不正确");
			const bytes = await handle.readFile({ signal });
			if (digest(bytes) !== id) throw new InvalidBlob("密文与 id 不符");
			return bytes;
		} finally {
			await handle.close();
		}
	}
	return {
		async list(signal) {
			signal?.throwIfAborted();
			try {
				await mkdir(root, { mode: 0o700 });
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
			return (await readdir(root)).filter((id) => valid.test(id));
		},
		get,
		async put(id, bytes, signal) {
			if (digest(bytes) !== id || bytes.length > maxBlobBytes) throw new Error("分块校验失败");
			const temp = join(root, `.${randomUUID()}`);
			try {
				await writeFile(temp, bytes, { signal, mode: 0o600, flag: "wx", flush: true });
				try {
					await link(temp, file(id));
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
					await get(id, signal);
				}
			} finally {
				await unlink(temp).catch(() => {});
			}
		},
	};
}
