import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const service of ["chronicle", "courier"]) {
	const src = join(root, "packages", service);
	if (!existsSync(join(src, "plugin.json"))) continue;
	const out = join(root, "dist", service);
	await rm(out, { recursive: true, force: true });
	await mkdir(join(out, "core"), { recursive: true });
	for (const file of await readdir(src)) {
		if (!/\.(?:ts|tsx|css|json|md)$/.test(file)) continue;
		const content = await readFile(join(src, file), "utf8");
		await writeFile(
			join(out, file),
			content
				.replaceAll("../core/", "./core/")
				.replaceAll("../../docs/configuration.md", "https://github.com/PosvdM/pi-roam-homes/blob/main/docs/configuration.md"),
		);
	}
	// 两篇文档互相链接，须放在同一目录。
	for (const doc of ["configuration.md", "homes.md"]) await copyFile(join(root, "docs", doc), join(out, doc));
	const common = join(root, "packages", "core");
	for (const file of await readdir(common)) {
		if (!/\.(?:ts|tsx|css)$/.test(file) || file === "cli.ts") continue;
		await copyFile(join(common, file), join(out, "core", file));
	}
	await build({
		entryPoints: [join(common, "cli.ts")],
		outfile: join(out, "setup.mjs"),
		define: { SERVICE: JSON.stringify(service) },
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node26",
	});
	await copyFile(join(root, "LICENSE"), join(out, "LICENSE"));
	const tsconfig = {
		extends: "@earendil-works/pi-roam/tsconfig.plugin.json",
		include: ["*.ts", "*.tsx", "core/*.ts", "core/*.tsx"],
	};
	await writeFile(join(out, "tsconfig.json"), `${JSON.stringify(tsconfig, null, 2)}\n`);
	const { version, description } = JSON.parse(await readFile(join(out, "plugin.json"), "utf8"));
	const pkg = {
		name: `pi-roam-${service}`,
		version,
		description,
		keywords: ["pi-roam-plugin", "pi-roam", service],
		repository: { type: "git", url: "git+https://github.com/PosvdM/pi-roam-homes.git", directory: `packages/${service}` },
		homepage: `https://github.com/PosvdM/pi-roam-homes/tree/main/packages/${service}#readme`,
		bugs: { url: "https://github.com/PosvdM/pi-roam-homes/issues" },
		license: "AGPL-3.0-or-later",
		type: "module",
		exports: { "./contract": "./contract.ts" },
		engines: { node: ">=26.15.1" },
		peerDependencies: { "@earendil-works/pi-roam": "^1.12.0" },
		devDependencies: { "@earendil-works/pi-roam": "1.12.0" },
	};
	await writeFile(join(out, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
}
