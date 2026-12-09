/**
 * Whole-identity coherence: the checks that look at more than one field.
 *
 * An identity is assembled from several sources: an fpgen record, the client
 * hints derived for the binary's milestone, the caller's own `config`, and the
 * host (its core count, its display). A combination no machine has can be built
 * from individually plausible parts: a Windows user agent beside a macOS
 * Sec-CH-UA-Platform, a Direct3D renderer on a Linux identity, an Apple GPU
 * behind an x86 Sec-CH-UA-Arch.
 *
 * Every identity passes through here on every launch, whatever it was built
 * from. Each rule states an invariant that holds on real Chrome, says how to
 * repair an identity that breaks it where a correct value is determined, and is
 * checked again afterwards. `validate()` reports what is still broken;
 * `apply()` repairs what it can.
 *
 * TypeScript twin of python/camouwolf/src/coherence.py.
 */
import { inspect } from "node:util";
import { hasValue } from "./values.js";
import * as clienthints from "./clienthints.js";
import { ValueError } from "./exceptions.js";
import { LAUNCHER_CONSTANTS } from "./paths.js";
import { backendMatchesOs } from "./webgl.js";

type Config = Record<string, any>;
type OsKey = clienthints.OsKey;

/**
 * screen.colorDepth: Chrome reports 24, or 30 on a deep-colour display (most
 * Macs). 32 appears in scraped data and is not a value Chrome emits.
 */
export const PLAUSIBLE_COLOR_DEPTH: ReadonlySet<number> = new Set([24, 30]);

/**
 * navigator.deviceMemory is bucketed: a power of two, floored at 0.25 and
 * capped (at 8 until Chrome 140, at 32 on desktop since).
 */
export const PLAUSIBLE_DEVICE_MEMORY: readonly number[] = [
	0.25, 0.5, 1, 2, 4, 8, 16, 32,
];

/**
 * navigator.hardwareConcurrency: at least one logical core, and no consumer
 * machine has more than this.
 */
export const MAX_PLAUSIBLE_CORES = 256;

/** An Apple Silicon chip Macs ship, with its configurations' cores and memory. */
export interface AppleSiliconChip {
	name: string;
	cores: readonly number[];
	memoryGb: readonly number[];
}

// Keyed lowercased: fpgen hands a predicate the recorded value lowercased.
const APPLE_SILICON_CHIPS: ReadonlyMap<string, AppleSiliconChip> = new Map(
	Object.entries(LAUNCHER_CONSTANTS.appleSiliconChips).map(([name, chip]) => [
		name.toLowerCase(),
		{ name, ...chip },
	]),
);

/** The Apple Silicon chip a WebGL renderer names, or null for any other GPU. */
export function appleSiliconChip(
	gpuRenderer: unknown,
): AppleSiliconChip | null {
	const name = /\bApple M\d+(?: Pro| Max| Ultra)?(?=,|\)|$)/i.exec(
		hasValue(gpuRenderer) ? String(gpuRenderer) : "",
	)?.[0];
	return (name && APPLE_SILICON_CHIPS.get(name.toLowerCase())) || null;
}

/**
 * navigator.deviceMemory on a machine with `gb` of RAM, as Chrome 158 derives
 * it (approximated_device_memory.cc): the nearest power of two, a tie going
 * down, within the desktop's [2, 32].
 */
export function chromeDeviceMemory(gb: number): number {
	const lower = 2 ** Math.floor(Math.log2(gb));
	const nearest = gb - lower <= lower * 2 - gb ? lower : lower * 2;
	return Math.min(32, Math.max(2, nearest));
}

/**
 * Logical core counts of Intel Macs whose WebGL runs on the integrated GPU, and
 * with a discrete one, up to the 28-core Mac Pro. An eGPU can sit behind any.
 */
export const INTEL_MAC_IGP_CORES: ReadonlySet<number> = new Set(
	LAUNCHER_CONSTANTS.intelMacIgpCores,
);
export const INTEL_MAC_DGPU_CORES: ReadonlySet<number> = new Set([
	...LAUNCHER_CONSTANTS.intelMacIgpCores,
	...LAUNCHER_CONSTANTS.intelMacDgpuExtraCores,
]);

/**
 * The notched MacBook panels' scaled resolutions and the 24" iMac's default,
 * which only Apple Silicon Macs have.
 */
const APPLE_SILICON_PANELS: ReadonlySet<string> = new Set(
	Object.values(LAUNCHER_CONSTANTS.appleSiliconPanels).flatMap((panels) =>
		panels.map(([width, height]) => `${width}x${height}`),
	),
);

/**
 * window.devicePixelRatio: the scaling steps each OS's display settings offer.
 * Scraped records also carry ratios such as 1.0909, which are a browser zoom
 * folded into the display's scale.
 */
export const PLAUSIBLE_DPR: Readonly<Record<string, readonly number[]>> =
	LAUNCHER_CONSTANTS.plausibleDpr;

/** The CSS geometry a ratio scales: device pixels / devicePixelRatio. */
export const CSS_GEOMETRY_KEYS: readonly string[] = [
	"screen.width",
	"screen.height",
	"screen.availWidth",
	"screen.availHeight",
	"screen.availLeft",
	"screen.availTop",
	"window.outerWidth",
	"window.outerHeight",
	"window.innerWidth",
	"window.innerHeight",
	"window.screenX",
	"window.screenY",
];

export interface Violation {
	rule: string;
	detail: string;
	/**
	 * The caller's own keys that the repair would have changed, and which were
	 * kept as passed instead. Empty when nothing of the caller's is involved.
	 */
	kept: string[];
}

export interface Rule {
	name: string;
	/** Returns a description of the breakage, or null when the identity holds. */
	check: (config: Config, targetOs: string) => string | null;
	/** Repairs the identity in place. null where no correct value is determined. */
	repair: ((config: Config, targetOs: string) => void) | null;
	/**
	 * Keys the repair only adjusts to stay consistent with what it repairs. A
	 * caller who set any of them keeps all of them as they were, the repair
	 * itself still runs, and they never block it.
	 */
	adjusts?: readonly string[];
}

function isNone(value: unknown): boolean {
	return value === null || value === undefined;
}

function renderer(config: Config): string {
	const r = config["webGl:renderer"];
	return hasValue(r) ? String(r) : "";
}

function checkClientHints(config: Config, _targetOs: string): string | null {
	const problems = clienthints.assertCoherent(config);
	return problems.length ? problems.join(" ") : null;
}

function checkTargetOs(config: Config, targetOs: string): string | null {
	const platform = config["navigator.platform"];
	const os = targetOs as OsKey;
	if (hasValue(platform) && platform !== clienthints.NAV_PLATFORM[os]) {
		return (
			`navigator.platform is "${String(platform)}" on a ${clienthints.CH_PLATFORM[os]} ` +
			`identity (expected "${clienthints.NAV_PLATFORM[os]}")`
		);
	}
	return null;
}

function checkGpuMatchesOs(config: Config, targetOs: string): string | null {
	const r = renderer(config);
	if (r && !backendMatchesOs(r, targetOs)) {
		return (
			`WebGL renderer "${r}" is not on an ANGLE backend Chrome uses on ` +
			`${clienthints.CH_PLATFORM[targetOs as OsKey]}`
		);
	}
	return null;
}

/** The CPU architectures an identity can claim (Sec-CH-UA-Arch). */
export const CPU_ARCHES = ["x86", "arm"] as const;
/** The CPUs each OS runs on, by architecture: who makes them. */
export const CPU_MANUFACTURERS: Readonly<
	Record<OsKey, Readonly<Record<string, readonly string[]>>>
> = LAUNCHER_CONSTANTS.cpuManufacturers;
/** Logical core counts only Intel's hybrid parts report. */
export const INTEL_ONLY_CORE_COUNTS: ReadonlySet<number> = new Set(
	LAUNCHER_CONSTANTS.intelOnlyCoreCounts,
);
// GPUs that come only with an ARM CPU, and who makes it.
const ARM_GPUS: readonly [string, readonly string[]][] = [
	["Apple M", ["apple"]],
	["Apple GPU", ["apple"]],
	["Adreno", ["qualcomm"]],
];
// Integrated GPUs, which name the x86 CPU they are part of.
const INTEL_IGPUS = [
	"Intel(R) HD Graphics",
	"Intel(R) UHD Graphics",
	"Intel(R) Iris",
	"Intel(R) Graphics",
	"Intel(R) Arc(TM) Graphics",
	"Intel(R) Arc(TM) 140",
	"Intel(R) Arc(TM) Pro 140",
];
const AMD_IGPUS = [
	"AMD Radeon(TM) Graphics",
	"AMD Radeon(TM) Vega",
	"AMD Radeon(TM) RX Vega",
];
// Renderers that draw on whatever CPU the machine has.
const SOFTWARE_RENDERERS = ["SwiftShader", "llvmpipe"];

/**
 * The CPU architecture a machine with this GPU has, and its possible makers.
 *
 * [null, []] for a software renderer, which runs on any CPU. No makers leaves
 * the maker open within the architecture.
 */
export function gpuCpu(
	gpuRenderer: unknown,
	targetOs: string,
): [string | null, readonly string[]] {
	// fpgen hands its conditions the recorded renderer lowercased.
	const r = (hasValue(gpuRenderer) ? String(gpuRenderer) : "").toLowerCase();
	const has = (names: readonly string[]) =>
		names.some((n) => r.includes(n.toLowerCase()));
	if (!r || has(SOFTWARE_RENDERERS)) return [null, []];
	for (const [marker, makers] of ARM_GPUS) {
		if (r.includes(marker.toLowerCase())) return ["arm", makers];
	}
	if (targetOs === "mac" || has(INTEL_IGPUS)) return ["x86", ["intel"]];
	if (has(AMD_IGPUS)) return ["x86", ["amd"]];
	// A discrete card: no ARM machine on sale carries one Chrome would name.
	return ["x86", []];
}

/**
 * [arch, manufacturer] for a caller's `cpu` option on `targetOs`.
 *
 * Throws ValueError for anything no machine running `targetOs` is: an unknown
 * key, architecture or maker, or a pair such as an AMD Mac. A maker alone
 * implies its architecture.
 */
export function resolveCpu(
	cpu: unknown,
	targetOs: OsKey,
): [string, string | null] {
	if (cpu === null || typeof cpu !== "object" || Array.isArray(cpu)) {
		throw new ValueError(
			`cpu must be a dict such as {'arch': 'x86', 'manufacturer': 'intel'}, not ${inspect(cpu)}`,
		);
	}
	const given = cpu as Record<string, unknown>;
	const unknown = Object.keys(given)
		.filter((k) => k !== "arch" && k !== "manufacturer")
		.sort();
	if (unknown.length) {
		throw new ValueError(
			`cpu takes 'arch' and 'manufacturer', not ${unknown.map((k) => inspect(k)).join(", ")}`,
		);
	}
	let arch = (given.arch ?? null) as string | null;
	const maker = (given.manufacturer ?? null) as string | null;
	if (arch !== null && !(CPU_ARCHES as readonly string[]).includes(arch)) {
		throw new ValueError(
			`cpu arch must be one of ('x86', 'arm'), not ${inspect(arch)}`,
		);
	}
	const table = CPU_MANUFACTURERS[targetOs];
	const name = clienthints.CH_PLATFORM[targetOs];
	if (maker !== null) {
		const arches = CPU_ARCHES.filter((a) => (table[a] ?? []).includes(maker));
		if (!arches.length) {
			const known = [...new Set(Object.values(table).flat())].sort();
			throw new ValueError(
				`no ${name} identity has a CPU made by ${inspect(maker)}; on ${name} it is one of ${known.join(", ")}`,
			);
		}
		if (arch !== null && !(arches as string[]).includes(arch)) {
			throw new ValueError(
				`no ${name} identity has an ${arch} CPU made by ${inspect(maker)}`,
			);
		}
		arch = arches[0];
	} else if (arch !== null && !(table[arch] ?? []).length) {
		throw new ValueError(`no ${name} identity has an ${arch} CPU`);
	}
	return [arch ?? "x86", maker];
}

/** Why a machine with this GPU and core count cannot have this CPU, or null. */
export function cpuMisfit(
	gpuRenderer: unknown,
	cores: unknown,
	targetOs: string,
	arch: string,
	maker: string | null,
): string | null {
	const [byGpu, makers] = gpuCpu(gpuRenderer, targetOs);
	const claimed = [maker, arch].filter(Boolean).join(" ");
	if (
		byGpu !== null &&
		(byGpu !== arch || (maker && makers.length && !makers.includes(maker)))
	) {
		return `a ${claimed} CPU beside the WebGL renderer "${String(gpuRenderer)}"`;
	}
	if (
		arch === "x86" &&
		maker &&
		maker !== "intel" &&
		Number.isInteger(cores) &&
		INTEL_ONLY_CORE_COUNTS.has(Number(cores))
	) {
		return `a ${claimed} CPU with hardwareConcurrency ${String(cores)}, which only Intel CPUs report`;
	}
	return null;
}

/**
 * Why no Mac with this GPU has these cores and this screen, or null.
 *
 * It checks drawn records, which are rejected, as well as finished identities.
 * fpgen's records include browsers that randomise hardwareConcurrency.
 */
export function machineMisfit(
	gpuRenderer: unknown,
	targetOs: string,
	cores: unknown,
	width: unknown,
	height: unknown,
): string | null {
	const name = hasValue(gpuRenderer) ? String(gpuRenderer) : "";
	if (targetOs !== "mac" || !name || !Number.isInteger(cores)) return null;
	const count = Number(cores);
	if (name.includes("Apple M")) {
		// Chrome reports every core, as Apple Silicon has no SMT.
		const chip = appleSiliconChip(name);
		if (!chip) return `"${name}" is no Apple Silicon chip a Mac ships`;
		if (chip.cores.includes(count)) return null;
		return `"${name}" with hardwareConcurrency ${count}; the ${chip.name} ships [${chip.cores.join(", ")}]`;
	}
	const allowed = name.includes("Intel")
		? INTEL_MAC_IGP_CORES
		: INTEL_MAC_DGPU_CORES;
	if (!allowed.has(count)) {
		return `"${name}" with hardwareConcurrency ${count}; no Intel Mac with that GPU reports it`;
	}
	if (APPLE_SILICON_PANELS.has(`${String(width)}x${String(height)}`)) {
		return `"${name}" behind a ${String(width)}x${String(height)} panel, which only Apple Silicon Macs have`;
	}
	return null;
}

function checkMacHardware(config: Config, targetOs: string): string | null {
	return machineMisfit(
		renderer(config),
		targetOs,
		config["navigator.hardwareConcurrency"],
		config["screen.width"],
		config["screen.height"],
	);
}

function checkArchitecture(config: Config, targetOs: string): string | null {
	const arch = config["userAgentData.architecture"];
	const r = renderer(config);
	const [expected] = gpuCpu(r, targetOs);
	if (hasValue(arch) && expected && arch !== expected) {
		return (
			`Sec-CH-UA-Arch is "${String(arch)}" beside the WebGL renderer "${r}"; ` +
			`that GPU is only in ${expected} machines`
		);
	}
	return null;
}

function repairArchitecture(config: Config, targetOs: string): void {
	config["userAgentData.architecture"] = gpuCpu(renderer(config), targetOs)[0];
}

/** Python's `value in container` for numbers: 24.0 == 24, True == 1. */
function numberIn(value: unknown, container: Iterable<number>): boolean {
	if (
		typeof value !== "number" &&
		typeof value !== "boolean" &&
		typeof value !== "bigint" &&
		!(value !== null && typeof value === "object" && "value" in value)
	) {
		return false;
	}
	const n = Number(value);
	for (const item of container) if (item === n) return true;
	return false;
}

function checkColorDepth(config: Config, _targetOs: string): string | null {
	const depth = config["screen.colorDepth"];
	if (!isNone(depth) && !numberIn(depth, PLAUSIBLE_COLOR_DEPTH)) {
		return `screen.colorDepth ${String(depth)} is not a value Chrome reports (24 or 30)`;
	}
	return null;
}

function repairColorDepth(config: Config, _targetOs: string): void {
	config["screen.colorDepth"] = 24;
}

function checkTouchPoints(config: Config, targetOs: string): string | null {
	const touch = config["navigator.maxTouchPoints"];
	if (targetOs === "mac" && hasValue(touch)) {
		return `macOS identity with maxTouchPoints ${String(touch)}; no Mac has a touchscreen`;
	}
	return null;
}

function repairTouchPoints(config: Config, _targetOs: string): void {
	config["navigator.maxTouchPoints"] = 0;
}

function checkDeviceMemory(config: Config, _targetOs: string): string | null {
	const memory = config["navigator.deviceMemory"];
	if (isNone(memory)) return null;
	if (!numberIn(memory, PLAUSIBLE_DEVICE_MEMORY)) {
		return `navigator.deviceMemory ${String(memory)} is not one of the buckets Chrome reports`;
	}
	const chip = appleSiliconChip(renderer(config));
	const buckets = chip?.memoryGb.map(chromeDeviceMemory) ?? [];
	if (chip && !buckets.includes(Number(memory))) {
		return `navigator.deviceMemory ${String(memory)} beside an ${chip.name}, whose Macs report [${[...new Set(buckets)].join(", ")}]`;
	}
	return null;
}

function repairDeviceMemory(config: Config, _targetOs: string): void {
	// Most of fpgen's records predate Chrome raising the cap from 8; a Mac
	// whose record reports no memory its chip ships claims its smallest.
	const chip = appleSiliconChip(renderer(config));
	if (chip) {
		config["navigator.deviceMemory"] = chromeDeviceMemory(
			Math.min(...chip.memoryGb),
		);
		return;
	}
	const memory = Number(config["navigator.deviceMemory"]);
	const below = PLAUSIBLE_DEVICE_MEMORY.filter((bucket) => bucket <= memory);
	// int(bucket) if bucket >= 1 else bucket: an integral bucket is an int, and
	// a plain number is one already.
	config["navigator.deviceMemory"] = below.length
		? below[below.length - 1]
		: PLAUSIBLE_DEVICE_MEMORY[0];
}

function checkCores(config: Config, _targetOs: string): string | null {
	const cores = config["navigator.hardwareConcurrency"];
	if (isNone(cores)) return null;
	if (
		!Number.isInteger(cores) ||
		typeof cores === "boolean" ||
		!(Number(cores) >= 1 && Number(cores) <= MAX_PLAUSIBLE_CORES)
	) {
		return `navigator.hardwareConcurrency ${inspect(cores)} is not a core count`;
	}
	return null;
}

function checkScreenShape(config: Config, _targetOs: string): string | null {
	const width = config["screen.width"];
	const height = config["screen.height"];
	if (!hasValue(width) || !hasValue(height)) return null;
	if (Number(height) > Number(width)) {
		return `portrait screen ${String(width)}x${String(height)}; desktop panels are landscape`;
	}
	if (Number(width) < 1024) {
		return `screen ${String(width)}x${String(height)} is smaller than any current desktop panel`;
	}
	return null;
}

function checkAvailBounds(config: Config, _targetOs: string): string | null {
	const width = config["screen.width"];
	const height = config["screen.height"];
	const availW = config["screen.availWidth"];
	const availH = config["screen.availHeight"];
	if (hasValue(width) && hasValue(availW) && Number(availW) > Number(width)) {
		return `screen.availWidth ${String(availW)} exceeds screen.width ${String(width)}`;
	}
	if (hasValue(height) && hasValue(availH) && Number(availH) > Number(height)) {
		return `screen.availHeight ${String(availH)} exceeds screen.height ${String(height)}`;
	}
	return null;
}

function repairAvailBounds(config: Config, _targetOs: string): void {
	const width = config["screen.width"];
	const height = config["screen.height"];
	if (
		hasValue(width) &&
		Number(config["screen.availWidth"] ?? 0) > Number(width)
	) {
		config["screen.availWidth"] = width;
	}
	if (
		hasValue(height) &&
		Number(config["screen.availHeight"] ?? 0) > Number(height)
	) {
		config["screen.availHeight"] = height;
	}
}

function checkWindowFits(config: Config, _targetOs: string): string | null {
	for (const axis of ["Width", "Height"]) {
		const screen = config[`screen.${axis.toLowerCase()}`];
		const outer = config[`window.outer${axis}`];
		if (hasValue(screen) && hasValue(outer) && Number(outer) > Number(screen)) {
			return `window.outer${axis} ${String(outer)} exceeds screen.${axis.toLowerCase()} ${String(screen)}`;
		}
	}
	return null;
}

function repairWindowFits(config: Config, _targetOs: string): void {
	for (const axis of ["Width", "Height"]) {
		const screen = config[`screen.${axis.toLowerCase()}`];
		const outer = config[`window.outer${axis}`];
		if (hasValue(screen) && hasValue(outer) && Number(outer) > Number(screen)) {
			const avail = config[`screen.avail${axis}`];
			config[`window.outer${axis}`] = hasValue(avail) ? avail : screen;
		}
	}
}

/** A devicePixelRatio no display mode of the OS offers. */
export function isZoomedRatio(dpr: unknown, targetOs: string): boolean {
	const allowed = PLAUSIBLE_DPR[targetOs];
	if (!allowed || typeof dpr !== "number" || !(dpr > 0)) return false;
	return !allowed.includes(dpr);
}

function checkDevicePixelRatio(
	config: Config,
	targetOs: string,
): string | null {
	const dpr = config["window.devicePixelRatio"];
	if (!isNone(dpr) && isZoomedRatio(dpr, targetOs))
		return `window.devicePixelRatio ${inspect(dpr)} is not a display mode ${targetOs} offers`;
	return null;
}

/**
 * Move the ratio to the nearest display step and rescale the CSS geometry by
 * the zoom that was folded in, so the screen is still the display behind it:
 * 1760x990 at 1.0909 is a 1920x1080 monitor at 1.
 */
/** `keep` names sizes that are not the record's (a caller's window) and stay
 * as they are. */
export function repairDevicePixelRatio(
	config: Config,
	targetOs: string,
	keep: readonly string[] = [],
): void {
	const dpr = config["window.devicePixelRatio"];
	if (!isZoomedRatio(dpr, targetOs)) return;
	const step = PLAUSIBLE_DPR[targetOs].reduce((best, v) =>
		Math.abs(v - dpr) < Math.abs(best - dpr) ? v : best,
	);
	config["window.devicePixelRatio"] = step;
	const scale = dpr / step;
	for (const key of CSS_GEOMETRY_KEYS) {
		const value = config[key];
		if (!keep.includes(key) && typeof value === "number")
			config[key] = Math.round(value * scale);
	}
}

export const RULES: readonly Rule[] = [
	{ name: "client-hints", check: checkClientHints, repair: null },
	{ name: "target-os", check: checkTargetOs, repair: null },
	{ name: "gpu-matches-os", check: checkGpuMatchesOs, repair: null },
	{
		name: "architecture",
		check: checkArchitecture,
		repair: repairArchitecture,
	},
	{ name: "mac-hardware", check: checkMacHardware, repair: null },
	{ name: "color-depth", check: checkColorDepth, repair: repairColorDepth },
	{ name: "touch-points", check: checkTouchPoints, repair: repairTouchPoints },
	{
		name: "device-memory",
		check: checkDeviceMemory,
		repair: repairDeviceMemory,
	},
	{ name: "hardware-concurrency", check: checkCores, repair: null },
	{
		name: "device-pixel-ratio",
		check: checkDevicePixelRatio,
		repair: repairDevicePixelRatio,
		adjusts: CSS_GEOMETRY_KEYS,
	},
	{ name: "screen-shape", check: checkScreenShape, repair: null },
	{ name: "avail-bounds", check: checkAvailBounds, repair: repairAvailBounds },
	{
		name: "window-fits-screen",
		check: checkWindowFits,
		repair: repairWindowFits,
	},
];

/**
 * The rules whose violation is refused at launch rather than warned about: a
 * page, or the server before any page runs, reads each of them directly.
 */
export const FATAL_RULES: ReadonlySet<string> = new Set([
	"client-hints",
	"target-os",
	"gpu-matches-os",
]);

/** Whether the screen is one no desktop reports (portrait, or tiny). */
export function screenIsImplausible(config: Config): boolean {
	return checkScreenShape(config, "") !== null;
}

/**
 * Turn a portrait screen landscape, keeping the panel's own dimensions.
 *
 * A recorded 1440x2560 screen is a phone panel, or a desktop one captured
 * while rotated. Either way a desktop identity that claims it is answering a
 * `matchMedia('(orientation: portrait)')` the way no desktop does, so the axes
 * are swapped rather than the numbers invented. Run before the window clamps,
 * which then bound the window to the new screen.
 */
export function repairScreenOrientation(config: Config): boolean {
	const width = config["screen.width"];
	const height = config["screen.height"];
	if (!hasValue(width) || !hasValue(height) || Number(height) <= Number(width))
		return false;
	config["screen.width"] = height;
	config["screen.height"] = width;
	const availW = config["screen.availWidth"];
	const availH = config["screen.availHeight"];
	if (hasValue(availW) && hasValue(availH)) {
		config["screen.availWidth"] = availH;
		config["screen.availHeight"] = availW;
	}
	return true;
}

function changed(
	before: Config,
	after: Config,
	keys: ReadonlySet<string>,
): string[] {
	return [...keys]
		.filter(
			(k) =>
				k in before !== k in after ||
				JSON.stringify(before[k]) !== JSON.stringify(after[k]),
		)
		.sort();
}

/** Every invariant this identity breaks. Empty means coherent. */
export function validate(config: Config, targetOs: string): Violation[] {
	const violations: Violation[] = [];
	for (const rule of RULES) {
		const detail = rule.check(config, targetOs);
		if (detail) violations.push({ rule: rule.name, detail, kept: [] });
	}
	return violations;
}

/**
 * Repair what is determined, and report what is left.
 *
 * A rule with no repair -- a Windows GPU on a macOS identity, a portrait
 * screen -- cannot be corrected without inventing a machine, so it is returned
 * for the caller to decide about. The caller that draws the identity can
 * simply draw again.
 *
 * `keep` names the keys the caller set. A repair that would change one of
 * them is not made: the caller's value stands, and the violation comes back
 * with those keys in `kept` so the launcher can warn about it. A repair that
 * only touches other keys still runs.
 */
export function apply(
	config: Config,
	targetOs: string,
	keep: ReadonlySet<string> = new Set(),
): Violation[] {
	const kept = new Map<string, string[]>();
	for (const rule of RULES) {
		if (!rule.repair || !rule.check(config, targetOs)) continue;
		const repaired: Config = { ...config };
		rule.repair(repaired, targetOs);
		if (rule.adjusts?.some((key) => keep.has(key))) {
			for (const key of rule.adjusts) {
				if (key in config) repaired[key] = config[key];
				else delete repaired[key];
			}
		}
		const blocked = changed(config, repaired, keep);
		if (blocked.length) {
			kept.set(rule.name, blocked);
		} else {
			for (const key of Object.keys(config))
				if (!(key in repaired)) delete config[key];
			Object.assign(config, repaired);
		}
	}
	return validate(config, targetOs).map((v) => ({
		...v,
		kept: kept.get(v.rule) ?? [],
	}));
}
