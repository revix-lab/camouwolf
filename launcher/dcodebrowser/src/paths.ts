import * as fs from "node:fs";
import * as path from "node:path";
import { setModelDir } from "fpgen-js";
import { parse as parseYaml } from "yaml";
import { LAUNCHER_ROOT } from "../../core/src/data.js";
import { PRODUCT } from "./product.js";

export { rprint, style } from "../../core/src/download.js";
export { OS_NAME } from "../../core/src/host.js";

export const INSTALL_DIR: string = PRODUCT.cacheDir;

export const LOCAL_DATA = path.join(LAUNCHER_ROOT, "dcodebrowser", "data");

/** dcodebrowser.defaults.json: the documented default of each launch option. */
export const DEFAULTS_FILE: string = path.join(
	LOCAL_DATA,
	"dcodebrowser.defaults.json",
);

/** A data file (relative to LOCAL_DATA), parsed as YAML or JSON by its extension. */
export function loadDataFile<T = any>(file: string): T {
	const text = fs.readFileSync(path.resolve(LOCAL_DATA, file), "utf-8");
	return (file.endsWith(".yml") ? parseYaml(text) : JSON.parse(text)) as T;
}

/** Values both launchers use, kept in one file (python/camouwolf/src/launcher-constants.json). */
export interface LauncherConstants {
	plausibleCoreCounts: number[];
	/** Each Apple Silicon chip in Macs, by its WebGL renderer name: the CPU
	 * core counts and unified memory sizes (GB) of Apple's configurations. */
	appleSiliconChips: Record<string, { cores: number[]; memoryGb: number[] }>;
	intelMacIgpCores: number[];
	intelMacDgpuExtraCores: number[];
	appleSiliconPanels: Record<string, [number, number][]>;
	taskbarHeight: Record<"win" | "mac" | "lin", number>;
	plausibleDpr: Record<"win" | "mac" | "lin", number[]>;
	essentialFonts: Record<"win" | "mac" | "lin", string[]>;
	cpuManufacturers: Record<"win" | "mac" | "lin", Record<string, string[]>>;
	intelOnlyCoreCounts: number[];
}
export const LAUNCHER_CONSTANTS: Readonly<LauncherConstants> = loadDataFile(
	"launcher-constants.json",
);

// DCodeBrowser keeps the fpgen model in its cache, beside the browsers.
setModelDir(
	process.env.DCODEBROWSER_FPGEN_DATA || path.join(INSTALL_DIR, "fpgen"),
);
