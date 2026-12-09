/**
 * Chrome identities: drawing one with fpgen and turning it into DCodeBrowser config.
 *
 * An fpgen fingerprint is one recorded Chrome on one real machine, so its
 * fields agree with each other; the launcher maps them and leaves them
 * together. What the record cannot know is filled in afterwards: the Chromium
 * milestone the binary really is, and the client hints that milestone and OS
 * imply (clienthints.ts).
 *
 * TypeScript twin of python/camouwolf/src/fingerprints.py.
 */

import { hasValue, isPlainObject } from "./values.js";
import { generate, InvalidConstraints } from "fpgen-js";
import { randomInt } from "node:crypto";
import { availableParallelism } from "node:os";
import { type OsKey, retargetUserAgent, uaOs } from "./clienthints.js";
import { filterInstalledFonts } from "./host-fonts.js";
import { ValueError } from "./exceptions.js";
import { LAUNCHER_CONSTANTS, loadDataFile } from "./paths.js";
import { webglIdentity } from "./webgl.js";

type Config = Record<string, any>;

/** The fpgen mapping file. */
export const FPGEN_DATA: Readonly<Record<string, any>> =
	loadDataFile<Record<string, any>>("fpgen.yml");

/** DCodeBrowser's OS names and the keys the rest of the launcher uses for them. */
export const OS_KEYS: Readonly<Record<string, OsKey>> = {
	macos: "mac",
	windows: "win",
	linux: "lin",
};
export const OS_NAMES: Readonly<Record<OsKey, string>> = {
	mac: "macos",
	win: "windows",
	lin: "linux",
};

/** The OS name ('macos', 'windows', 'linux') a navigator.platform belongs to. */
export function platformToOs(platform: string): string {
	if (platform.startsWith("Mac")) return "macos";
	if (platform.startsWith("Win")) return "windows";
	return "linux";
}

/** fpgen's OS names, from DCodeBrowser's. */
export const FPGEN_OS: Readonly<Record<string, string>> = {
	lin: "Linux",
	linux: "Linux",
	mac: "macOS",
	macos: "macOS",
	win: "Windows",
	windows: "Windows",
};

/** Python dict.get(key, default): the default only when the key is absent. */
function get(config: Config, key: string, dflt: any = undefined): any {
	return Object.hasOwn(config, key) ? config[key] : dflt;
}

function isNone(value: unknown): boolean {
	return value === null || value === undefined;
}

/** isinstance(value, int): a bool counts, an integral float does not reach here. */
function isInt(value: unknown): value is number | boolean {
	return (
		typeof value === "boolean" ||
		(typeof value === "number" && Number.isInteger(value))
	);
}

export interface ScreenBounds {
	minWidth?: number | null;
	maxWidth?: number | null;
	minHeight?: number | null;
	maxHeight?: number | null;
}

/**
 * A bound on the screen a generated fingerprint may claim: the generated
 * screen must fit inside the given fields.
 */
export class Screen {
	minWidth: number | null;
	maxWidth: number | null;
	minHeight: number | null;
	maxHeight: number | null;

	constructor({
		minWidth = null,
		maxWidth = null,
		minHeight = null,
		maxHeight = null,
	}: ScreenBounds = {}) {
		this.minWidth = minWidth;
		this.maxWidth = maxWidth;
		this.minHeight = minHeight;
		this.maxHeight = maxHeight;
	}

	/**
	 * The bound, as fpgen conditions. fpgen takes a predicate per field and
	 * rejects a value the predicate refuses, so a range is a closure rather
	 * than a list of allowed values.
	 */
	asConditions(): Record<string, (value: unknown) => boolean> {
		const conditions: Record<string, (value: unknown) => boolean> = {};
		const {
			minWidth: loW,
			maxWidth: hiW,
			minHeight: loH,
			maxHeight: hiH,
		} = this;
		const within = (v: unknown, lo: number | null, hi: number | null) =>
			isInt(v) &&
			(lo === null || Number(v) >= lo) &&
			(hi === null || Number(v) <= hi);
		if (loW !== null || hiW !== null)
			conditions["screen.width"] = (w) => within(w, loW, hiW);
		if (loH !== null || hiH !== null)
			conditions["screen.height"] = (h) => within(h, loH, hiH);
		return conditions;
	}

	/** dataclasses.asdict(), with the Python field names. */
	toPyDict(): Record<string, number | null> {
		return {
			min_width: this.minWidth,
			max_width: this.maxWidth,
			min_height: this.minHeight,
			max_height: this.maxHeight,
		};
	}
}

/**
 * Core counts real desktop machines ship with, from the recorded presets. 2 is
 * excluded although the scraped corpus has it: no Apple Silicon part has fewer
 * than 8 cores, so 2 beside the common "Apple M1" renderer is a machine that
 * does not exist. A host outside the table is snapped into it.
 */
export const PLAUSIBLE_CORE_COUNTS: readonly number[] =
	LAUNCHER_CONSTANTS.plausibleCoreCounts;

export interface HostCpu {
	/** Logical CPUs of the host (default: hostCpuCount()). */
	cpuCount?: number | null;
}

/** The host's logical CPUs, or null where they are unknown. */
export function hostCoreCount(host: HostCpu = {}): number | null {
	return ("cpuCount" in host ? host.cpuCount : availableParallelism()) || null;
}

/** Report the host parallelism, bounded by recorded desktop core counts. */
export function fixHardwareConcurrency(
	config: Config,
	host: HostCpu = {},
): void {
	const count = hostCoreCount(host);
	if (!count) return;
	config["navigator.hardwareConcurrency"] =
		[...PLAUSIBLE_CORE_COUNTS].reverse().find((cores) => cores <= count) ??
		PLAUSIBLE_CORE_COUNTS[0];
}

/** Enforce inner <= outer <= avail <= screen on both axes. */
export function clampWindowDimensions(config: Config): void {
	for (const axis of ["Width", "Height"]) {
		const screen = config[`screen.${axis.toLowerCase()}`];
		const avail = config[`screen.avail${axis}`];
		const outer = config[`window.outer${axis}`];
		const inner = config[`window.inner${axis}`];

		// avail must not exceed screen
		if (hasValue(screen) && hasValue(avail) && Number(avail) > Number(screen)) {
			config[`screen.avail${axis}`] = screen;
		}
		const availClamped = get(config, `screen.avail${axis}`, screen);

		// outer must not exceed avail (or screen if avail is unknown)
		const outerCap = !isNone(availClamped) ? availClamped : screen;
		if (
			hasValue(outer) &&
			hasValue(outerCap) &&
			Number(outer) > Number(outerCap)
		) {
			const chrome = hasValue(inner)
				? Math.max(0, Number(outer) - Number(inner))
				: 0;
			config[`window.outer${axis}`] = outerCap;
			if (hasValue(inner))
				config[`window.inner${axis}`] = Math.max(1, Number(outerCap) - chrome);
		}

		// inner must not exceed outer
		const outerClamped = get(config, `window.outer${axis}`, outer);
		const innerNow = config[`window.inner${axis}`];
		if (
			hasValue(innerNow) &&
			hasValue(outerClamped) &&
			Number(innerNow) > Number(outerClamped)
		) {
			config[`window.inner${axis}`] = outerClamped;
		}
	}
}

/**
 * Shrink screen.width/height down to the bounds of the real display, keeping
 * the taskbar delta. Run clampWindowDimensions afterwards.
 */
export function clampScreenToDisplay(
	config: Config,
	maxWidth: number | null | undefined,
	maxHeight: number | null | undefined,
): void {
	for (const [axis, cap] of [
		["width", maxWidth],
		["height", maxHeight],
	] as const) {
		const screen = config[`screen.${axis}`];
		if (
			!(hasValue(screen) && hasValue(cap)) ||
			Number(screen) <= (cap as number)
		)
			continue;
		const availKey =
			axis === "width" ? "screen.availWidth" : "screen.availHeight";
		const avail = config[availKey];
		config[`screen.${axis}`] = cap;
		if (hasValue(avail)) {
			config[availKey] = Math.max(
				1,
				(cap as number) - Math.max(0, Number(screen) - Number(avail)),
			);
		}
	}
}

/** Keep the window box inside the screen: 0 <= screenX/Y <= screen - outer. */
export function clampWindowPosition(config: Config): void {
	for (const [axis, posKey] of [
		["Width", "window.screenX"],
		["Height", "window.screenY"],
	] as const) {
		const screen = config[`screen.${axis.toLowerCase()}`];
		const outer = config[`window.outer${axis}`];
		const pos = config[posKey];
		if (isNone(pos) || !(hasValue(screen) && hasValue(outer))) continue;
		config[posKey] = Math.max(
			0,
			Math.min(Number(pos), Number(screen) - Number(outer)),
		);
	}
}

/** `rounding` of a device-pixel edge, unless it is within 0.001 of a whole pixel. */
function outward(value: number, rounding: (v: number) => number): number {
	const nearest = Math.round(value);
	return Math.abs(nearest - value) < Math.fround(0.001)
		? nearest
		: rounding(value);
}

/**
 * The window position and size, in CSS pixels, Chrome reads back on X11 for a
 * window it was asked to open at `position` and `size`.
 *
 * The bounds go to device pixels as ToPixelRect (float32, enclosing rect, a
 * 0.001 rounding allowance) and come back as ToDIPRect (float32 times
 * 1.f/scale, enclosing rect, no allowance), so at 1.75 a 1000 px window is
 * reported 1001 px wide.
 */
export function chromeWindowReports(
	position: number,
	size: number,
	dpr: number,
): [number, number] {
	const f = Math.fround;
	const scale = f(dpr);
	const left = f(f(position) * scale);
	const right = f(left + f(f(size) * scale));
	const leftPx = outward(left, Math.floor);
	const rightPx = outward(right, Math.ceil);
	const inverse = f(1 / scale);
	const back = f(f(leftPx) * inverse);
	const backRight = f(back + f(f(rightPx - leftPx) * inverse));
	return [Math.floor(back), Math.ceil(backRight) - Math.floor(back)];
}

/**
 * The innerWidth Chrome reports in a window `width` CSS pixels wide.
 *
 * The page spans the window, sized up to whole device pixels and read back
 * to the nearest CSS pixel, so at 1.25 a window 1537 wide reports an
 * innerWidth of 1538, wider than the window itself.
 */
export function chromeViewportWidth(width: number, dpr: number): number {
	const f = Math.fround;
	const scale = f(dpr);
	return Math.floor(outward(f(f(width) * scale), Math.ceil) / scale + 0.5);
}

/** (switch input, what Chrome reports for it) around `position`, `size`. */
function windowInputs(
	position: number,
	size: number,
	dpr: number,
): [[number, number], [number, number]][] {
	const out: [[number, number], [number, number]][] = [];
	for (let p = Math.max(0, position - 8); p < position + 3; p++) {
		for (let z = Math.max(1, size - 16); z < size + 5; z++) {
			out.push([[p, z], chromeWindowReports(p, z, dpr)]);
		}
	}
	return out;
}

/**
 * Claim the nearest window Chrome can report at its devicePixelRatio.
 *
 * At a fractional ratio some positions and sizes are never read back (at 1.75
 * no window reports screenX 7). The claim moves to the nearest one Chrome
 * does report, inside the drawn window's box so it still fits the screen, and
 * no narrower than the page Chrome lays out in it.
 */
export function snapWindowToDevicePixels(config: Config): void {
	const dpr = Number(config["window.devicePixelRatio"] || 1);
	for (const [axis, posKey] of [
		["Width", "window.screenX"],
		["Height", "window.screenY"],
	] as const) {
		const sizeKey = `window.outer${axis}`;
		const size = config[sizeKey];
		if (!hasValue(size)) continue;
		const position = Number(config[posKey] || 0);
		let best: [number, number] | undefined;
		let bestShift = Number.POSITIVE_INFINITY;
		for (const [, seen] of windowInputs(position, Number(size), dpr)) {
			if (!(position >= seen[0] && seen[0] >= 0)) continue;
			if (seen[0] + seen[1] > position + Number(size)) continue;
			// Down the window the toolbar keeps the page shorter than it; across, the page spans it.
			if (axis === "Width" && chromeViewportWidth(seen[1], dpr) > seen[1])
				continue;
			const shift =
				Math.abs(position - seen[0]) + Math.abs(Number(size) - seen[1]);
			if (shift < bestShift) {
				best = seen;
				bestShift = shift;
			}
		}
		if (best) {
			config[sizeKey] = best[1];
			if (posKey in config) config[posKey] = best[0];
		}
	}
}

/**
 * The --window-position/--window-size values Chrome reports back as
 * `position`, `size`; the claim itself when no input near it does.
 */
export function windowSwitchBounds(
	position: number,
	size: number,
	dpr: number,
): [number, number] {
	for (const [given, seen] of windowInputs(position, size, dpr)) {
		if (seen[0] === position && seen[1] === size) return given;
	}
	return [position, size];
}

/** The smallest screen mainstream hardware still ships. */
export const MODERN_SCREEN_FLOOR: readonly [number, number] = [1366, 768];

/**
 * Lift netbook-era screen geometry to the modern floor, keeping the
 * screen-to-avail gaps. Call BEFORE clampScreenToDisplay.
 */
export function raiseScreenToModernFloor(config: Config): void {
	const [minW, minH] = MODERN_SCREEN_FLOOR;
	const sw = config["screen.width"];
	const sh = config["screen.height"];
	if (
		!(hasValue(sw) && hasValue(sh)) ||
		(Number(sw) >= minW && Number(sh) >= minH)
	)
		return;

	// Measure the gaps before mutating, or they get folded into themselves.
	const aw = config["screen.availWidth"];
	const ah = config["screen.availHeight"];
	const gapW = hasValue(aw) ? Number(sw) - Number(aw) : null;
	const gapH = hasValue(ah) ? Number(sh) - Number(ah) : null;

	const newW = Math.max(Number(sw), minW);
	const newH = Math.max(Number(sh), minH);
	config["screen.width"] = newW;
	config["screen.height"] = newH;
	if (gapW !== null)
		config["screen.availWidth"] = Math.max(1, newW - Math.max(0, gapW));
	if (gapH !== null)
		config["screen.availHeight"] = Math.max(1, newH - Math.max(0, gapH));
}

const SOFTWARE_RENDERERS: readonly string[] = [
	"llvmpipe",
	"Microsoft Basic Render Driver",
	"SwiftShader",
	"Generic Renderer",
];

/**
 * Whether `renderer` is a software rasterizer rather than real hardware.
 * Case-insensitive: fpgen hands a condition's predicate the value lowercased.
 */
export function isSoftwareRenderer(
	renderer: string | null | undefined,
): boolean {
	if (!renderer) return false;
	const lowered = renderer.toLowerCase();
	return SOFTWARE_RENDERERS.some((name) =>
		lowered.includes(name.toLowerCase()),
	);
}

/**
 * The taskbar, menu bar or panel a desktop reserves, in CSS pixels. A screen
 * whose available area equals its whole area on both axes has none, which only
 * a kiosk shows.
 */
export const TASKBAR_HEIGHT: Readonly<Record<OsKey, number>> =
	LAUNCHER_CONSTANTS.taskbarHeight;

/** Reserve the OS's taskbar when the identity's available area is its whole screen. */
export function fixScreenNoTaskbar(config: Config, targetOs: OsKey): void {
	const width = config["screen.width"];
	const height = config["screen.height"];
	if (!(hasValue(width) && hasValue(height))) return;
	const availW = config["screen.availWidth"];
	const availH = config["screen.availHeight"];
	if (isNone(availW) || isNone(availH)) return;
	if (Number(availW) !== Number(width) || Number(availH) !== Number(height))
		return;
	const taskbar = TASKBAR_HEIGHT[targetOs];
	config["screen.availHeight"] = Number(height) - taskbar;
	if (targetOs === "mac") config["screen.availTop"] = taskbar;
	const outer = config["window.outerHeight"];
	if (hasValue(outer) && Number(outer) > Number(height) - taskbar) {
		config["window.outerHeight"] = Number(height) - taskbar;
	}
}

/**
 * Families every installation of the OS has. fpgen records the fonts a probe
 * list found, so a short record (six families on some Linux machines) would
 * otherwise leave a page with almost nothing to render in.
 */
export const ESSENTIAL_FONTS: Readonly<Record<OsKey, string[]>> =
	LAUNCHER_CONSTANTS.essentialFonts;

/**
 * The devices a machine with nothing plugged in enumerates, before the page
 * has media permission: one entry per kind, with empty id, label and group.
 */
export const MEDIA_DEVICE_KINDS: readonly string[] = [
	"audioinput",
	"videoinput",
	"audiooutput",
];
export const DEFAULT_MEDIA_DEVICES: Readonly<Record<OsKey, string[]>> = {
	win: ["audioinput|||", "videoinput|||", "audiooutput|||"],
	mac: ["audioinput|||", "videoinput|||", "audiooutput|||"],
	lin: ["audioinput|||", "audiooutput|||"],
};

/**
 * fpgen's device counts as `mediaDevices:enumerated` entries.
 *
 * Before a page holds media permission Chrome lists at most one device of
 * each kind, with empty deviceId, label and groupId.
 */
export function mediaDevices(devices: unknown): string[] | null {
	if (!isPlainObject(devices)) return null;
	const listed = MEDIA_DEVICE_KINDS.filter(
		(kind) => Number(hasValue(devices[kind]) ? devices[kind] : 0) > 0,
	).map((kind) => `${kind}|||`);
	return listed.length ? listed : null;
}

/**
 * fpgen's speechSynthesis voices as `voices` entries: name|lang|uri|local|default.
 *
 * Network voices (Google's) only with `network`: they come with Chrome, not
 * Chromium, so only a build whose product is Chrome claims them.
 */
export function packVoices(voices: unknown, network = false): string[] | null {
	if (!Array.isArray(voices)) return null;
	const packed: string[] = [];
	for (const voice of voices) {
		if (
			!isPlainObject(voice) ||
			!hasValue(voice.name) ||
			!hasValue(voice.lang) ||
			(!network && !hasValue(voice.localService))
		) {
			continue;
		}
		const fields = [
			voice.name,
			voice.lang,
			hasValue(voice.voiceURI) ? voice.voiceURI : voice.name,
		].map(String);
		// The separator; no recorded voice has one.
		if (fields.some((field) => field.includes("|"))) continue;
		packed.push(
			[
				...fields,
				hasValue(voice.localService) ? "1" : "0",
				hasValue(voice.default) ? "1" : "0",
			].join("|"),
		);
	}
	return packed.length ? packed : null;
}

/** A WebCodecs codec string's prefix, as media::GetCodecName names the codec. */
export const CODEC_NAMES: Record<string, string> = {
	avc1: "h264",
	avc3: "h264",
	vp8: "vp8",
	vp09: "vp9",
	av01: "av1",
	hev1: "hevc",
	hvc1: "hevc",
};

/**
 * The receive formats Chrome's hardware decoder factory adds for a codec: H264
 * High at the fixed level 3.1, and HEVC Main and Main 10 at the level of an
 * 8K-capable decoder (what a recorded macOS Chrome reports).
 */
export const RTC_DECODE_FORMATS: Record<string, string[]> = {
	h264: [
		"H264|level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f",
		"H264|level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=64001f",
	],
	hevc: [
		"H265|level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST",
		"H265|level-id=180;profile-id=2;tier-flag=0;tx-mode=SRST",
	],
};

/**
 * The identity's hardware codecs, as the media:* keys.
 *
 * A decoder is the GPU's when the record decoded it with prefer-hardware. The
 * hardware encoders are the sender formats software never offers (H264 High,
 * H265). AAC is encoded by the OS on Windows and macOS. A record without the
 * data claims nothing.
 */
export function platformCodecs(
	fingerprint: Record<string, any>,
	targetOs: OsKey | null,
): Record<string, string[]> {
	const decoders = fingerprint.mediaDecoderSupport?.video;
	const codecs = fingerprint.rtcCapabilities?.video?.codecs;
	if (!isPlainObject(decoders) || !Array.isArray(codecs)) return {};
	const decoded = new Set<string>();
	for (const [codec, configs] of Object.entries(decoders)) {
		const name = CODEC_NAMES[codec.split(".", 1)[0]];
		if (
			name &&
			Array.isArray(configs) &&
			configs.some(
				(config) =>
					isPlainObject(config) &&
					Object.keys(config).length === 1 &&
					config.hardwareAcceleration === "prefer-hardware",
			)
		) {
			decoded.add(name);
		}
	}
	const encodeFormats: string[] = [];
	const encoded = new Set<string>();
	for (const codec of codecs) {
		const name = String(codec?.mimeType ?? "").replace(/^video\//, "");
		const fmtp = codec?.sdpFmtpLine ?? "";
		if (
			name === "H265" ||
			(name === "H264" && fmtp.includes("profile-level-id=64"))
		) {
			encodeFormats.push(`${name}|${fmtp}`);
			encoded.add(name === "H265" ? "hevc" : "h264");
		}
	}
	if (targetOs === "win" || targetOs === "mac") encoded.add("aac");
	const decodedList = [...decoded].sort();
	return {
		"media:platformDecoders": decodedList,
		"media:platformEncoders": [...encoded].sort(),
		"media:rtcEncodeFormats": encodeFormats,
		"media:rtcDecodeFormats": decodedList.flatMap(
			(codec) => RTC_DECODE_FORMATS[codec] ?? [],
		),
	};
}

/**
 * The WebGPU adapter of an fpgen record, as webGpu:* keys.
 *
 * The preferred canvas format is the OS's, so it is claimed from any record,
 * including one of a machine that had no adapter (an empty list), except on a
 * Linux identity: the browser is Chrome on Linux at its own milestone, and
 * fpgen's Linux records predate the milestone that moved Linux to rgba8unorm.
 * The adapter is claimed only from a record of the identity's GPU, which
 * gpuInfo names in unmaskedRenderer.
 */
export function webgpuAdapter(
	gpuInfo: unknown,
	renderer: unknown,
	targetOs: string | null | undefined,
): Record<string, unknown> {
	if (!isPlainObject(gpuInfo)) return {};
	const out: Record<string, unknown> = {};
	const format = gpuInfo.preferredCanvasFormat;
	if (
		targetOs !== "lin" &&
		(format === "bgra8unorm" || format === "rgba8unorm")
	) {
		out["webGpu:preferredCanvasFormat"] = format;
	}
	if (!renderer || gpuInfo.unmaskedRenderer !== renderer) return out;
	const adapter = gpuInfo.adapter;
	const dflt = isPlainObject(adapter) ? adapter.default : null;
	const info = isPlainObject(dflt) ? dflt.info : null;
	if (!isPlainObject(info)) return out;
	for (const key of ["vendor", "architecture", "device"]) {
		if (typeof info[key] === "string") out[`webGpu:${key}`] = info[key];
	}
	for (const key of ["subgroupMinSize", "subgroupMaxSize"]) {
		if (Number.isInteger(info[key]) && info[key] >= 0) {
			out[`webGpu:${key}`] = info[key];
		}
	}
	const features = dflt.features;
	if (Array.isArray(features) && features.every((f) => typeof f === "string")) {
		out["webGpu:features"] = features;
	}
	const limits = dflt.limits;
	if (isPlainObject(limits)) {
		const numeric = Object.fromEntries(
			Object.entries(limits).filter(
				([, v]) => Number.isInteger(v) || typeof v === "bigint",
			),
		);
		if (Object.keys(numeric).length) out["webGpu:limits"] = numeric;
	}
	return out;
}

/**
 * The identity's installed families: the record's, with the OS's own, less
 * families CoreText cannot see on this Mac.
 */
export function fontList(fonts: unknown, targetOs: OsKey): string[] | null {
	if (!Array.isArray(fonts) || !fonts.length) return null;
	return filterInstalledFonts([...fonts, ...ESSENTIAL_FONTS[targetOs]]);
}

/** Copy the scalar fields fpgen.yml names into DCodeBrowser config properties. */
function castToProperties(
	dcodebrowserData: Config,
	castEnum: Record<string, any>,
	fp: Record<string, any>,
): void {
	for (const [key, raw] of Object.entries(fp)) {
		const typeKey = Object.hasOwn(castEnum, key) ? castEnum[key] : undefined;
		if (!hasValue(typeKey)) continue;
		if (isPlainObject(raw)) {
			if (isPlainObject(typeKey))
				castToProperties(dcodebrowserData, typeKey, raw);
			continue;
		}
		// fpgen writes a field the browser did not have as None or "undefined".
		if (isNone(raw) || raw === "" || raw === "undefined" || Array.isArray(raw))
			continue;
		if (typeof typeKey !== "string") continue;
		let data: any = raw;
		// Fix values that are out of bounds
		if (typeKey.startsWith("screen.") && isInt(data) && Number(data) < 0)
			data = 0;
		dcodebrowserData[typeKey] = data;
	}
}

/** Sets window.screenY based on the generated screenX value. */
export function handleScreenXY(
	dcodebrowserData: Config,
	fingerprint: Record<string, any>,
): void {
	// Skip if manually provided
	if ("window.screenY" in dcodebrowserData) return;
	const screen = hasValue(fingerprint.screen) ? fingerprint.screen : {};
	const window = hasValue(fingerprint.window) ? fingerprint.window : {};
	// Default screenX to 0 if not provided
	const screenX = window.screenX;
	if (!hasValue(screenX)) {
		dcodebrowserData["window.screenX"] = 0;
		dcodebrowserData["window.screenY"] = 0;
		return;
	}
	// If screenX is within [-50, 50], use the same value for screenY
	const x = Number(screenX);
	if (Number.isInteger(x) && x >= -50 && x <= 50) {
		dcodebrowserData["window.screenY"] = screenX;
		return;
	}
	// The generator thinks the browser is windowed. Randomly generate a screenY.
	const screenY =
		Number(hasValue(screen.availHeight) ? screen.availHeight : 0) -
		Number(hasValue(window.outerHeight) ? window.outerHeight : 0);
	if (screenY === 0) dcodebrowserData["window.screenY"] = 0;
	else if (screenY > 0)
		dcodebrowserData["window.screenY"] = randomInt(0, screenY);
	else dcodebrowserData["window.screenY"] = randomInt(screenY, 0);
}

/**
 * The record with its window position settled, so fromFpgen reads it rather
 * than drawing a screenY on every launch: a saved identity keeps its window
 * where it was, as Chrome restores window bounds in a profile.
 */
export function settleWindowPosition(
	fingerprint: Record<string, any>,
): Record<string, any> {
	const placed: Config = {};
	castToProperties(placed, FPGEN_DATA, fingerprint);
	handleScreenXY(placed, fingerprint);
	const window = {
		...(hasValue(fingerprint.window) ? fingerprint.window : {}),
	};
	for (const key of ["screenX", "screenY"]) {
		const value = placed[`window.${key}`];
		if (value !== undefined) window[key] = value;
	}
	return { ...fingerprint, window };
}

/** The OS key ('win', 'mac', 'lin') an fpgen fingerprint was recorded on. */
export function fingerprintOs(fingerprint: Record<string, any>): OsKey | null {
	const navigator = hasValue(fingerprint.navigator)
		? fingerprint.navigator
		: {};
	const userAgent = navigator.userAgent;
	return typeof userAgent === "string" ? uaOs(userAgent) : null;
}

/**
 * Converts an fpgen Chrome fingerprint to a DCodeBrowser config.
 *
 * `chromeVersion` is the Chromium milestone of the browser that will run; the
 * recorded user agent is rewritten to it. `networkVoices` keeps the recorded
 * network voices, for a build whose product is Chrome (packVoices).
 */
export function fromFpgen(
	fingerprint: Record<string, any>,
	chromeVersion?: string | number | null,
	networkVoices = false,
): Config {
	const dcodebrowserData: Config = {};
	castToProperties(dcodebrowserData, FPGEN_DATA, fingerprint);
	handleScreenXY(dcodebrowserData, fingerprint);

	const userAgent = dcodebrowserData["navigator.userAgent"];
	if (hasValue(chromeVersion) && typeof userAgent === "string") {
		dcodebrowserData["navigator.userAgent"] = retargetUserAgent(
			userAgent,
			String(chromeVersion).split(".", 1)[0],
		);
	}
	const targetOs = fingerprintOs(fingerprint);

	const voices = packVoices(fingerprint.voices, networkVoices);
	if (voices) dcodebrowserData.voices = voices;
	Object.assign(
		dcodebrowserData,
		webglIdentity(fingerprint, dcodebrowserData["webGl:renderer"]),
		webgpuAdapter(
			fingerprint.gpuInfo,
			dcodebrowserData["webGl:renderer"],
			targetOs,
		),
		platformCodecs(fingerprint, targetOs),
	);
	const devices = mediaDevices(fingerprint.devices);
	if (devices) dcodebrowserData["mediaDevices:enumerated"] = devices;
	if (targetOs) {
		const fonts = fontList(fingerprint.allFonts, targetOs);
		if (fonts) dcodebrowserData.fonts = fonts;
	}
	return dcodebrowserData;
}

/** Sets a custom outer window size and centers it in the screen (in place). */
export function handleWindowSize(
	fp: Record<string, any>,
	outerWidth: number,
	outerHeight: number,
): void {
	fp.screen ??= {};
	fp.window ??= {};
	const screen = fp.screen;
	const window = fp.window;

	// Center the window on the screen
	window.screenX =
		(window.screenX || 0) +
		Math.floor(((screen.width || outerWidth) - outerWidth) / 2);
	window.screenY = Math.floor(
		((screen.height || outerHeight) - outerHeight) / 2,
	);

	// Update inner dimensions if set
	if (hasValue(window.innerWidth)) {
		window.innerWidth = Math.max(
			outerWidth - (window.outerWidth || 0) + window.innerWidth,
			0,
		);
	}
	if (hasValue(window.innerHeight)) {
		window.innerHeight = Math.max(
			outerHeight - (window.outerHeight || 0) + window.innerHeight,
			0,
		);
	}

	// Set outer dimensions
	window.outerWidth = outerWidth;
	window.outerHeight = outerHeight;
}

export interface GenerateFingerprintOptions {
	/** Outer window size [width, height], applied after generation. */
	window?: readonly [number, number] | null;
	/** A bound on the generated screen (best-effort, see below). */
	screen?: Screen | null;
	/** DCodeBrowser OS name(s): 'linux', 'macos', 'windows' (or lin/mac/win). */
	os?: string | readonly string[] | null;
	/** Any other fpgen conditions. */
	[condition: string]: any;
}

/**
 * Generates a Chrome fingerprint with fpgen (the model must be installed:
 * `await ensureFpgenModel()`).
 *
 * `screen` bounds the generated screen; `window` overrides the outer window
 * size afterwards. `os` is DCodeBrowser's name for the platform ('linux',
 * 'macos', 'windows', or several); anything else is passed to fpgen as a
 * condition.
 */
export function generateFingerprint({
	window,
	screen,
	os,
	...conditions
}: GenerateFingerprintOptions = {}): Record<string, any> {
	if (os?.length) {
		const names = typeof os === "string" ? [os] : [...os];
		const resolved = names.map((n) => {
			const key = String(n).toLowerCase();
			if (!Object.hasOwn(FPGEN_OS, key)) {
				throw new ValueError(
					`Unknown OS for fingerprint generation: ${JSON.stringify(key)}`,
				);
			}
			return FPGEN_OS[key];
		});
		// fpgen takes one value, or a set of alternatives (Python: a tuple; an
		// array is read as one value).
		conditions.os = resolved.length === 1 ? resolved[0] : new Set(resolved);
	}
	const screenConditions = screen ? screen.asConditions() : {};
	let fingerprint: Record<string, any>;
	try {
		fingerprint = generate({
			browser: "Chrome",
			...conditions,
			...screenConditions,
		});
	} catch (err) {
		if (
			!Object.keys(screenConditions).length ||
			!(err instanceof InvalidConstraints)
		)
			throw err;
		// The screen bound is best-effort: a display the model has nothing to
		// fit (a 1x1 Xvfb, a small panel) must not stop generation, and
		// clampScreenToDisplay() still bounds the result afterwards.
		fingerprint = generate({ browser: "Chrome", ...conditions });
	}
	if (window) handleWindowSize(fingerprint, window[0], window[1]);
	return fingerprint;
}
