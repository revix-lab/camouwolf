import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

const manifest = findPackageJSON(import.meta.url);
if (!manifest) throw new Error("Could not locate the launcher package");
export const LAUNCHER_ROOT = path.dirname(manifest);
export const LOCAL_DATA = path.join(LAUNCHER_ROOT, "core", "data");

/** Read a YAML or JSON file from the core data directory. */
export function loadDataFile<T = any>(file: string): T {
	const text = fs.readFileSync(path.join(LOCAL_DATA, file), "utf-8");
	return (file.endsWith(".yml") ? parseYaml(text) : JSON.parse(text)) as T;
}
