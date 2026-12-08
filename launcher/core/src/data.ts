import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

const moduleRoot = path.resolve(
	fileURLToPath(new URL("../../", import.meta.url)),
);
export const LAUNCHER_ROOT =
	path.basename(moduleRoot) === "dist" ? path.dirname(moduleRoot) : moduleRoot;
export const LOCAL_DATA = path.join(LAUNCHER_ROOT, "core", "data");

/** Read a YAML or JSON file from the core data directory. */
export function loadDataFile<T = any>(file: string): T {
	const text = fs.readFileSync(path.join(LOCAL_DATA, file), "utf-8");
	return (file.endsWith(".yml") ? parseYaml(text) : JSON.parse(text)) as T;
}
