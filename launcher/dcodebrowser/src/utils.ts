import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { inspect } from "node:util";
import { ensureModel, ValueError as FpgenValueError } from "fpgen-js";
import { LAUNCHER_ROOT } from "../../core/src/data.js";
import { largestDisplay } from "../../core/src/display.js";
import { geoipAllowed, getGeolocation } from "../../core/src/geolocation.js";
import {
	freshPublicIP,
	type IpFamily,
	ipFamily,
	launchProxy,
	type ParsedProxy,
	type ProxyConfig,
	parseProxy,
	proxyServer,
	publicIP,
	publicIPv6,
	validIPv4,
	validIPv6,
} from "../../core/src/ip.js";
import { handleLocales } from "../../core/src/locales.js";
import {
	checkPassthrough,
	IDENTITY_OPTIONS,
	warnPassthrough,
} from "../../core/src/passthrough.js";
import { applyDefaults, loadDefaults } from "../../core/src/settings.js";
import { addDefaultAddons, confirmPaths, type DefaultAddon } from "./addons.js";
import * as clienthints from "./clienthints.js";
import * as coherence from "./coherence.js";
import { rememberInheritedCrashpad } from "./crashpad.js";
import { attachDriverDefaults } from "./driver_defaults.js";
import {
	ExitMoved,
	type ExitPlace,
	IdentityDrift,
	IncoherentIdentity,
	InvalidOS,
	InvalidPropertyType,
	NonChromeFingerprint,
	NotImplementedError,
	RuntimeError,
	UnknownIPLocation,
	UnknownProperty,
	UnsupportedOSSpoof,
	ValueError,
} from "./exceptions.js";
import {
	clampScreenToDisplay,
	clampWindowDimensions,
	clampWindowPosition,
	DEFAULT_MEDIA_DEVICES,
	ESSENTIAL_FONTS,
	fingerprintOs,
	fixHardwareConcurrency,
	fixScreenNoTaskbar,
	fromFpgen,
	generateFingerprint,
	type HostCpu,
	handleWindowSize,
	hostCoreCount,
	OS_KEYS,
	OS_NAMES,
	packVoices,
	raiseScreenToModernFloor,
	Screen,
	settleWindowPosition,
	snapWindowToDevicePixels,
	windowSwitchBounds,
} from "./fingerprints.js";
import { hostGpu } from "./host_rendering.js";
import { hostFact, oneLaunch } from "./host-facts.js";
import { filterInstalledFonts } from "./host-fonts.js";
import { type HumanizeSetting, normalize } from "./humanize.js";
import { launchPath, resolveVersion } from "./local-browser.js";
import { DEFAULTS_FILE, loadDataFile, OS_NAME } from "./paths.js";
import { PRODUCT } from "./product.js";
import {
	auditSwitches,
	IGNORED_DEFAULT_ARGS,
	LAUNCHER_DISABLED_FEATURES,
	mergeListSwitches,
	PLAYWRIGHT_DISABLED_FEATURES,
	PLAYWRIGHT_HEADLESS_BLINK_SETTINGS,
} from "./switches.js";
import { hasValue, isPlainObject } from "./values.js";
import { LeakWarning, loadWarnings, warn } from "./warnings.js";
import { chromeGpus, readoutNames, usableGpu } from "./webgl.js";

type ListOrString = string | readonly string[];
type Config = Record<string, any>;
export type TargetOS = clienthints.OsKey;
export type OsName = "windows" | "macos" | "linux";
export type EnvVars = Record<string, string | number | boolean | undefined>;

/** System colours of each OS's default theme, by OS name. */
export const SYSTEM_COLORS: Readonly<Record<string, Record<string, number>>> =
	loadDataFile<Record<string, Record<string, number>>>(
		"data/system-colors.json",
	);

/**
 * How many fingerprints to draw before giving up on one whose GPU the identity
 * can claim. fpgen's GPU condition already excludes software renderers, so a
 * redraw only happens for a record whose ANGLE backend its own OS never uses.
 */
export const MAX_FINGERPRINT_DRAWS = 20;

/**
 * A canvas farbling token: 128 bits in lowercase hex. Patch 0047 CHECKs its
 * 16-byte decode, so anything else would crash the renderer.
 */
export const FARBLING_TOKEN = /^[0-9a-f]{32}$/;

/** What the launch reads from the host; the tests replace these. */
export const utilsDeps = {
	osName: (): TargetOS => OS_NAME,
	/** os.environ, for DCODEBROWSER_EXECUTABLE_PATH and the default `env`. */
	environ: (): NodeJS.ProcessEnv => process.env,
	largestDisplay,
	/** Overrides for the host CPU probes of fixHardwareConcurrency. */
	hostCpu: (): HostCpu => ({}),
	/** The host's CPU architecture, as os.arch() names it. */
	print: (line: string): void => {
		process.stdout.write(`${line}\n`);
	},
	addDefaultAddons,
	confirmPaths,
	/** fpgen's model is fetched on first use, like Python's. */
	ensureModel: async (): Promise<void> => {
		await ensureModel();
	},
	generateFingerprint,
	chromeGpus,
	hostGpu,
	/** A launch's canvas farbling token: 128 random bits, like Brave's (FARBLING_TOKEN). */
	farblingToken: (): string => randomBytes(16).toString("hex"),
	publicIp: publicIP,
	/** The public IP past publicIp's cache, for a saved identity's exit. */
	freshPublicIp: freshPublicIP,
	publicIpv6: publicIPv6,
	geoipAllowed,
	getGeolocation,
};

/*
 * Environment: the identity travels in DCODEBROWSER_CONFIG_<n>, never in argv.
 */

/** Compact JSON for Chromium’s config parser. */
export function configJson(value: unknown): string {
	// Preserve integer literals beyond JS's safe range for Chromium's JSON parser.
	const { rawJSON } = JSON as typeof JSON & {
		rawJSON: (literal: string) => unknown;
	};
	return JSON.stringify(value, (_, item) =>
		typeof item === "bigint" ? rawJSON(item.toString()) : item,
	);
}

/** Find config values that JSON serialization would silently drop. */
function unserializable(value: unknown): string | null {
	if (value === undefined) return "Type is not JSON serializable: undefined";
	if (value === null) return null;
	if (typeof value === "function" || typeof value === "symbol")
		return `Type is not JSON serializable: ${typeof value}`;
	if (typeof value === "number" && !Number.isFinite(value)) return null;
	if (typeof value !== "object") return null;
	if (Array.isArray(value)) {
		for (const item of value) {
			const problem = unserializable(item);
			if (problem) return problem;
		}
		return null;
	}
	if (!isPlainObject(value)) {
		return `Type is not JSON serializable: ${value.constructor?.name ?? "object"}`;
	}
	for (const item of Object.values(value)) {
		const problem = unserializable(item);
		if (problem) return problem;
	}
	return null;
}

/** Slice `s` into chunks of `size` code points (Python str slicing). */
function chunkCodePoints(s: string, size: number): string[] {
	// Fast path: no astral characters, so UTF-16 units == code points.
	if (!/[\ud800-\udfff]/.test(s)) {
		const out: string[] = [];
		for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
		return out;
	}
	const cps = Array.from(s);
	const out: string[] = [];
	for (let i = 0; i < cps.length; i += size) {
		out.push(cps.slice(i, i + size).join(""));
	}
	return out;
}

/**
 * The config as DCODEBROWSER_CONFIG_1..N environment variables.
 *
 * Chunk the JSON while preserving whole Unicode code points.
 */
export function configEnvVars(
	configMap: Config,
	chunkSize?: number | null,
): Record<string, string> {
	const problem = unserializable(configMap);
	if (problem) {
		throw new InvalidPropertyType(
			`The config cannot be serialized to JSON: ${problem}`,
		);
	}
	const configStr = configJson(configMap);
	const size = chunkSize ?? 32767;
	const out: Record<string, string> = {};
	chunkCodePoints(configStr, size).forEach((chunk, i) => {
		out[`DCODEBROWSER_CONFIG_${i + 1}`] = chunk;
	});
	return out;
}

/** Keep the renderer and the rest of Chromium on the same timezone. */
export function getEnvVars(configMap: Config): Record<string, string> {
	const env = configEnvVars(configMap);
	if (configMap.timezone) env.TZ = configMap.timezone;
	return env;
}

/*
 * Config validation
 */

interface PropertyEntry {
	property: string;
	type: string;
}

const properties = new Map(
	(
		JSON.parse(
			fs.readFileSync(
				path.join(LAUNCHER_ROOT, "../browser/settings/properties.json"),
				"utf8",
			),
		) as PropertyEntry[]
	).map((entry) => [entry.property, entry]),
);

/**
 * Validates the config map: every key must be one the browser reads, with a
 * value of its type. An unknown key throws UnknownProperty.
 */
export function validateConfig(configMap: Config): void {
	for (const [key, value] of Object.entries(configMap)) {
		const entry = properties.get(key);
		if (!entry) {
			throw new UnknownProperty(
				`Unknown property '${key}': this DCodeBrowser build reads no such config key. ` +
					`Known properties: ${[...properties.keys()].sort().join(", ")}`,
			);
		}
		const expectedType = entry.type;
		if (!validateType(value, expectedType)) {
			throw new InvalidPropertyType(
				`Invalid type for property ${key}. Expected ${expectedType}, got ${typeof value}`,
			);
		}
		if (
			expectedType === "array" &&
			!(value as unknown[]).every((item) => typeof item === "string")
		) {
			throw new InvalidPropertyType(
				`Invalid type for property ${key}. Expected an array of strings.`,
			);
		}
		if (key === "webGl:parameters" || key === "webGl2:parameters") {
			validateWebglParameters(key, value);
		}
		// Named, never quoted: the token is a secret of the environment's.
		if (key === "canvas:farblingToken" && !FARBLING_TOKEN.test(value)) {
			throw new InvalidPropertyType(
				"Invalid canvas:farblingToken: it is 32 lowercase hex digits.",
			);
		}
		if (key === "systemColors") {
			const allInts = Object.values(value).every(
				(v) =>
					typeof v === "bigint" ||
					(typeof v === "number" && Number.isInteger(v)),
			);
			if (!allInts) {
				throw new InvalidPropertyType(
					"Invalid systemColors: every value must be an 0xRRGGBB integer.",
				);
			}
		}
	}
}

/**
 * Every entry is a decimal pname and a scalar, or a list of 2 to 4 numbers
 * (the typed arrays getParameter returns); the browser reads nothing else.
 */
export function validateWebglParameters(key: string, parameters: Config): void {
	const isNumber = (v: unknown) =>
		typeof v === "number" || typeof v === "bigint";
	for (const [pname, value] of Object.entries(parameters)) {
		if (!/^\p{Nd}+$/u.test(pname)) {
			throw new InvalidPropertyType(
				`Invalid ${key} key ${JSON.stringify(pname)}: expected a decimal GLenum.`,
			);
		}
		const scalar =
			typeof value === "boolean" ||
			typeof value === "string" ||
			isNumber(value);
		const array =
			Array.isArray(value) &&
			value.length >= 2 &&
			value.length <= 4 &&
			value.every(isNumber);
		if (!scalar && !array) {
			throw new InvalidPropertyType(
				`Invalid ${key}[${pname}]: expected a number, boolean, string or a list of 2 to 4 numbers, ` +
					`got ${typeof value}.`,
			);
		}
	}
}

/** Validates the type of the value. */
export function validateType(value: unknown, expectedType: string): boolean {
	if (expectedType === "bool") return typeof value === "boolean";
	if (typeof value === "boolean") return false;
	const isNumber = typeof value === "number" || typeof value === "bigint";
	// isinstance(value, int) or (isinstance(value, float) and value.is_integer())
	const integral =
		typeof value === "bigint" || (isNumber && Number.isInteger(Number(value)));
	switch (expectedType) {
		case "str":
			return typeof value === "string";
		case "int":
			return integral;
		case "uint":
			return integral && Number(value) >= 0;
		case "double":
			return isNumber;
		case "array":
			return Array.isArray(value);
		case "dict":
			return isPlainObject(value);
		default:
			return false;
	}
}

/*
 * Identity helpers
 */

/**
 * Gets the OS from the config if the user agent is set, otherwise returns the
 * OS of the current system.
 */
export function getTargetOs(config: Config): TargetOS {
	const userAgent = config["navigator.userAgent"];
	if (hasValue(userAgent)) {
		const target = clienthints.uaOs(String(userAgent));
		if (!target) {
			throw new ValueError("Could not determine OS from user agent");
		}
		return target;
	}
	return utilsDeps.osName();
}

/** Checks if the target OS is valid. */
export function checkValidOs(osValue: ListOrString): void {
	if (typeof osValue !== "string") {
		for (const osName of osValue) checkValidOs(osName);
		return;
	}
	// Assert that the OS is lowercase (str.islower(): has a cased char, none upper)
	if (
		!(osValue !== osValue.toUpperCase() && osValue === osValue.toLowerCase())
	) {
		throw new InvalidOS(`OS values must be lowercase: '${osValue}'`);
	}
	// Assert that the OS is supported by DCodeBrowser
	if (!["windows", "macos", "linux"].includes(osValue)) {
		throw new InvalidOS(`DCodeBrowser does not support the OS: '${osValue}'`);
	}
}

/** The local build supports macOS identities only. */
export function checkOsPolicy(names: readonly string[]): void {
	if (names.some((name) => name !== "macos")) {
		throw new UnsupportedOSSpoof(
			"DCodeBrowser on Apple Silicon only supports macOS identities.",
		);
	}
}

/**
 * Merges new keys/values from the source into the target, given that the key
 * does not exist in the target.
 */
export function mergeInto(target: Config, source: Config): void {
	for (const [key, value] of Object.entries(source)) {
		if (!(key in target)) target[key] = value;
	}
}

/** dict.setdefault() */
function setDefault(target: Config, key: string, value: unknown): void {
	if (!(key in target)) target[key] = value;
}

/** Checks if a domain is set in the config. */
export function isDomainSet(config: Config, ...properties: string[]): boolean {
	for (const prop of properties) {
		// A trailing . or : makes it a prefix
		if (prop.endsWith(".") || prop.endsWith(":")) {
			if (Object.keys(config).some((key) => key.startsWith(prop))) return true;
		} else if (prop in config) {
			return true;
		}
	}
	return false;
}

/**
 * Warns for each coherence violation the launch left in place because the
 * caller set the values involved. DCodeBrowser does not overwrite what the caller
 * passed, but an identity no real machine presents is detectable.
 */
export function warnKeptIncoherent(violations: coherence.Violation[]): void {
	for (const violation of violations) {
		if (!violation.kept.length) continue;
		const keys = violation.kept.join(", ");
		warn(
			loadWarnings()
				.caller_value_incoherent.replaceAll("{keys}", () => keys)
				.replaceAll("{detail}", () => violation.detail),
			"LeakWarning",
		);
	}
}

/**
 * Warns the user if they are manually setting properties that DCodeBrowser
 * already sets internally.
 */
export function warnManualConfig(config: Config): void {
	if (isDomainSet(config, "navigator.languages"))
		LeakWarning.warn(loadWarnings().locale, false);
	if (isDomainSet(config, "geolocation:", "timezone"))
		LeakWarning.warn(loadWarnings().geolocation, false);
	if (
		Object.keys(config).some(
			(key) =>
				(key.startsWith("navigator.") || key.startsWith("userAgentData.")) &&
				key !== "navigator.languages",
		)
	) {
		LeakWarning.warn(loadWarnings().navigator, false);
	}
	if (isDomainSet(config, "screen.", "window."))
		LeakWarning.warn(loadWarnings().viewport, false);
}

/**
 * Asserts that the passed fingerprint is a Chrome fingerprint, and warns the
 * user that passing their own fingerprint is not recommended.
 */
export function checkCustomFingerprint(fingerprint: Config): void {
	const navigator = hasValue(fingerprint.navigator)
		? fingerprint.navigator
		: {};
	const userAgent: string = hasValue(navigator.userAgent)
		? String(navigator.userAgent)
		: "";
	if (
		!userAgent.includes("Chrome/") ||
		/Edg\/|OPR\/|Firefox\//.test(userAgent)
	) {
		throw new NonChromeFingerprint(
			"This fingerprint is not from Chrome " +
				`(user agent: ${JSON.stringify(userAgent || "none")}). DCodeBrowser is Chromium; a fingerprint from another ` +
				'browser WILL lead to detection. Generate one with fpgen and browser="Chrome".',
		);
	}
	LeakWarning.warn(loadWarnings().custom_fingerprint, false);
}

/** Chrome's default language list per first language (data/chrome-languages.json). */
export const CHROME_LANGUAGES: {
	readonly fallback: string;
	readonly lists: Readonly<Record<string, string[]>>;
} = loadDataFile("data/chrome-languages.json");

/**
 * The language list for a resolved locale: every listed locale, or Chrome's
 * own default list for the primary one (data/chrome-languages.json).
 *
 * The default is the list an off-the-record profile serves whatever the user
 * set, so a Playwright context and a persistent one claim the same list.
 */
export function languagesFor(localeConfig: Config): string[] | null {
	const listed = localeConfig["locale:all"];
	if (hasValue(listed)) {
		return String(listed)
			.split(",")
			.map((tag) => tag.trim())
			.filter((tag) => tag);
	}
	const language = localeConfig["locale:language"];
	const region = localeConfig["locale:region"];
	if (!hasValue(language)) return null;
	const primary: string = hasValue(region) ? `${language}-${region}` : language;
	// language_prefs.cc GetIncognitoLanguageList: a first language the table
	// lacks is followed by the en-US list.
	const known = CHROME_LANGUAGES.lists[primary];
	return known
		? [...known]
		: [primary, ...CHROME_LANGUAGES.lists[CHROME_LANGUAGES.fallback]];
}

/**
 * Merge `prefs` into the profile's Default/Preferences file.
 *
 * Keys are Chromium's dotted pref paths ("credentials_enable_service",
 * "profile.default_content_setting_values.notifications") or nested objects; a
 * dotted key is expanded into the nested form Chromium stores.
 */
export function writeChromiumPrefs(userDataDir: string, prefs: Config): string {
	const file = path.join(userDataDir, "Default", "Preferences");
	let current: Config;
	try {
		const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isPlainObject(data))
			throw new Error(`${file} must contain a JSON object`);
		current = data;
	} catch (error) {
		if (error instanceof SyntaxError)
			throw new Error(`${file} contains invalid JSON`, { cause: error });
		if (
			(error as NodeJS.ErrnoException).code !== "ENOENT" ||
			fs.lstatSync(file, { throwIfNoEntry: false })
		)
			throw error;
		current = {};
	}
	const merge = (target: Config, source: Config): void => {
		for (const [key, value] of Object.entries(source)) {
			if (isPlainObject(value) && isPlainObject(target[key]))
				merge(target[key], value);
			else target[key] = value;
		}
	};
	for (const [key, value] of Object.entries(prefs)) {
		let nested: any = value;
		for (const part of key.split(".").reverse()) nested = { [part]: nested };
		merge(current, nested);
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(current));
	return file;
}

/*
 * What a set of launch options carries
 */

/** The DCODEBROWSER_CONFIG_<n> chunks of a set of launch options, joined in order. */
export function dcodebrowserConfigBlob(fromOptions: Config): string {
	const env: Record<string, any> = fromOptions.env ?? {};
	return Object.entries(env)
		.filter(([k]) => /^DCODEBROWSER_CONFIG_\d+$/.test(k))
		.map(
			([k, v]) =>
				[
					Number.parseInt(k.slice(k.lastIndexOf("_") + 1), 10),
					String(v),
				] as const,
		)
		.sort((a, b) => a[0] - b[0])
		.map(([, v]) => v)
		.join("");
}

/** The config a set of launch options carries in its environment. */
export function launchConfig(fromOptions: Config): Config {
	const blob = dcodebrowserConfigBlob(fromOptions);
	if (!blob) return {};
	try {
		const config = JSON.parse(blob);
		return isPlainObject(config) ? config : {};
	} catch {
		return {};
	}
}

/**
 * The OS ('macos', 'windows' or 'linux') of the identity these launch options
 * claim, the host's when they claim no user agent.
 */
export function launchOs(fromOptions: Config): OsName {
	return OS_NAMES[getTargetOs(launchConfig(fromOptions))] as OsName;
}

export interface GeolocationOption {
	latitude: number;
	longitude: number;
	accuracy?: number;
}

/**
 * Whether these launch options are a passthrough launch's: every drawn
 * identity claims a user agent, and a passthrough launch draws none.
 */
export function launchIsPassthrough(fromOptions: Config): boolean {
	return !("navigator.userAgent" in launchConfig(fromOptions));
}

/**
 * The position these launch options place the browser at, as Playwright's
 * `geolocation` option, or null.
 */
export function launchGeolocation(
	fromOptions: Config,
): GeolocationOption | null {
	return geolocationOf(launchConfig(fromOptions));
}

/**
 * The position an identity places its browser at, as Playwright's
 * `geolocation` option, or null.
 */
export function geolocationOf(config: Config): GeolocationOption | null {
	const latitude = config["geolocation:latitude"];
	const longitude = config["geolocation:longitude"];
	if (
		latitude === null ||
		latitude === undefined ||
		longitude === null ||
		longitude === undefined
	) {
		return null;
	}
	const geolocation: GeolocationOption = { latitude, longitude };
	if (hasValue(config["geolocation:accuracy"]))
		geolocation.accuracy = config["geolocation:accuracy"];
	return geolocation;
}

/*
 * Context defaults
 */

/**
 * Playwright emulates four media features on every context it creates, whether
 * or not the caller asked: `colorScheme` defaults to "light" and reducedMotion
 * / forcedColors / contrast to their no-preference values. That is an
 * override, not a passthrough: the page then reports it whatever the host is
 * set to. `null` is Playwright's own opt-out (Python's "no-override"): it
 * sends no emulation at all and the browser answers for itself.
 */
export const STOCK_MEDIA_DEFAULTS = {
	colorScheme: null,
	reducedMotion: null,
	forcedColors: null,
	contrast: null,
} as const;

/**
 * Playwright context options that would make one context's pages a different
 * machine from its workers and request headers, which answer from the
 * context's identity whatever Playwright emulates in a page. Named as Playwright's JS API names
 * them (Python: user_agent, is_mobile, device_scale_factor, screen, has_touch).
 */
export const PER_CONTEXT_IDENTITY_OPTIONS: Readonly<Record<string, string>> = {
	userAgent:
		"navigator.userAgent comes from the identity; NewContext draws a context's own",
	isMobile: "DCodeBrowser only has desktop identities",
	deviceScaleFactor:
		"it changes the device pixel ratio without the screen the identity claims",
	screen:
		"the screen comes from the launch identity; use the `screen` launch option",
	hasTouch: "the launch identity reports no touchscreen",
};

/**
 * The context options in `options` that would make a context's pages disagree
 * with its identity, each with the reason.
 */
export function perContextIdentityProblems(options: Config): string[] {
	return Object.entries(PER_CONTEXT_IDENTITY_OPTIONS)
		.filter(
			([option]) => options[option] !== null && options[option] !== undefined,
		)
		.map(([option, why]) => `${option}= cannot be set per context: ${why}`);
}

/**
 * Throw IncoherentIdentity for a context option that would make a context's
 * pages disagree with its identity.
 */
export function refusePerContextIdentity(options: Config): void {
	const problems = perContextIdentityProblems(options);
	if (problems.length) {
		throw new IncoherentIdentity(
			`${problems.join("; ")}. Workers and request headers would still answer as the context's ` +
				"identity. NewContext draws a context its own.",
		);
	}
}

/**
 * The adjustment every newPage()/newContext() of a DCodeBrowser browser gets.
 *
 * - no viewport: Playwright's default 1280x720 viewport is a device-metrics
 *   override, which replaces the window size the identity launched with and
 *   reports the viewport as the screen. Without it the page reads the real
 *   window. A caller's `viewport` wins.
 * - the host's own media features instead of Playwright's emulated ones.
 * - the launch's geolocation (geoip, or geolocation:* in config), without
 *   granting the permission; sites see "prompt" until granted explicitly.
 * - a LeakWarning for an option its pages would answer with against the
 *   context's identity (NewContext refuses those outright), unless the
 *   launch is passthrough.
 *
 * Returns the adjusted copy of the options.
 */
export function contextDefaults(
	geolocation: GeolocationOption | null | undefined,
	passthrough = false,
): (options?: Config) => Config {
	return (options?: Config): Config => {
		const out: Config = { ...options };
		// A passthrough browser has no identity to contradict.
		for (const problem of passthrough ? [] : perContextIdentityProblems(out)) {
			warn(
				loadWarnings().per_context_identity.replaceAll(
					"{problem}",
					() => problem,
				),
				"LeakWarning",
			);
		}
		// Python's no_viewport=True is `viewport: null` in Playwright's JS API.
		if ("noViewport" in out) {
			const noViewport = out.noViewport;
			delete out.noViewport;
			if (noViewport && !("viewport" in out)) out.viewport = null;
		} else if (!("viewport" in out)) {
			out.viewport = null;
		}
		for (const [option, value] of Object.entries(STOCK_MEDIA_DEFAULTS)) {
			if (!(option in out)) out[option] = value;
		}
		if (geolocation && !("geolocation" in out)) {
			out.geolocation = { ...geolocation };
		}
		return out;
	};
}

/**
 * Patch 0031 sends a proxied context's WebRTC through the proxy; this keeps it
 * to TCP there, with no UDP at all.
 */
export const WEBRTC_BLOCK_SWITCH =
	"--force-webrtc-ip-handling-policy=disable_non_proxied_udp";

/**
 * Camoufox's NewContext options that would name another browser build than the
 * one running, which every context shares.
 */
export const OTHER_BUILD_OPTIONS: readonly string[] = [
	"preset",
	"ff_version",
	"chrome_version",
];

/**
 * Whether this host has a public IPv6 address that geolocates where the IPv4
 * identity does. Warns when it has one that does not.
 */
export async function keepsIpv6(
	geoConfig: Config,
	geoipDb: string | undefined,
	iKnowWhatImDoing: boolean | undefined,
): Promise<boolean> {
	const ipv6 = await hostFact("ipv6", () => utilsDeps.publicIpv6());
	if (ipv6 === null) return false;
	let ipv6Config: Config = {};
	try {
		ipv6Config = (await utilsDeps.getGeolocation(ipv6, geoipDb)).asConfig();
	} catch (error) {
		if (!(error instanceof UnknownIPLocation)) throw error;
	}
	if (
		["timezone", "locale:region"].every(
			(key) => ipv6Config[key] === geoConfig[key],
		)
	)
		return true;
	LeakWarning.warn(loadWarnings().ipv6_elsewhere, iKnowWhatImDoing);
	return false;
}

/**
 * Throw for a NewContext option a context cannot take: NotImplementedError for
 * a Camoufox one naming another browser build than the one every context runs
 * in, IncoherentIdentity for one its pages would contradict.
 */
export function refuseContextOptions(contextOptions: Config): void {
	for (const option of OTHER_BUILD_OPTIONS) {
		if (
			contextOptions[option] !== null &&
			contextOptions[option] !== undefined
		) {
			throw new NotImplementedError(
				`NewContext(${option}=) is not implemented in DCodeBrowser: a context runs in the ` +
					"browser's own Chromium build. Launch another browser for another build.",
			);
		}
	}
	refusePerContextIdentity(contextOptions);
}

/** The language list these launch options give the browser. */
export function launchLanguages(fromOptions: Config): string[] | null {
	for (const arg of fromOptions.args ?? []) {
		if (String(arg).startsWith("--accept-lang=")) {
			return String(arg).split("=").slice(1).join("=").split(",");
		}
	}
	return null;
}

/**
 * The Chromium version the launch's identity claims: the binary's, or the
 * chrome_version milestone the launch was given.
 */
export function launchFullVersion(fromOptions: Config): string {
	const fullVersion = resolveVersion(fromOptions.executablePath);
	const claimed = /Chrome\/(\d+)/.exec(
		String(launchConfig(fromOptions)["navigator.userAgent"] ?? ""),
	);
	if (
		claimed &&
		Number(claimed[1]) !== Number.parseInt(fullVersion.split(".", 1)[0], 10)
	) {
		return `${Number(claimed[1])}.0.0.0`;
	}
	return fullVersion;
}

/** What NewContext draws a context's identity from. */
export interface ContextIdentityOptions {
	proxy?: ParsedProxy;
	os?: string | null;
	fingerprint?: Record<string, any> | null;
	config?: Config | null;
	webgl_config?: [string, string] | null;
	webrtc_ip?: string | null;
	fonts?: string[] | null;
	custom_fonts_only?: boolean | null;
	locale?: string | string[] | null;
	timezoneId?: string | null;
	i_know_what_im_doing?: boolean | null;
}

/**
 * Keys of the browser rather than of a machine, which a context keeps from the
 * launch: its renderers read the context's config in place of the launch's.
 */
export const BROWSER_KEYS = [
	"network:ipv4Only",
	"allowAddonNewtab",
	"instantAnimations",
	"showcursor",
] as const;

/**
 * A context's own identity and language list, drawn for the browser that
 * `fromOptions` launched.
 *
 * The machine is drawn afresh on the launch's OS, screen, window and core
 * count, which one browser process cannot vary. A proxied context is placed
 * where the proxy exits, looked up through it; any other leaves from the
 * browser's address and so keeps the launch's place and languages.
 */
export async function contextIdentity(
	fromOptions: Config,
	{
		proxy,
		os,
		fingerprint,
		config: callerConfig,
		webgl_config,
		webrtc_ip,
		fonts,
		custom_fonts_only,
		locale,
		timezoneId,
		i_know_what_im_doing,
	}: ContextIdentityOptions = {},
): Promise<{ identity: Config; languages: string[] }> {
	const launch = launchConfig(fromOptions);
	if (!Object.keys(launch).length) {
		throw new ValueError(
			"NewContext needs a browser launched by DCodeBrowser: a context identity is drawn to fit it",
		);
	}
	if (launchIsPassthrough(fromOptions)) {
		throw new ValueError(
			"NewContext draws a context its own identity, and a passthrough browser injects none. " +
				"Use browser.newContext(), whose pages are this machine as the rest of the browser is.",
		);
	}
	const targetOs = launchOs(fromOptions);
	if (os !== undefined && os !== null && os !== targetOs) {
		throw new ValueError(
			`NewContext(os='${os}'): the browser launched as '${targetOs}', and its contexts share the ` +
				"fonts and maths library it launched with. Launch another browser for another OS.",
		);
	}
	const config: Config = { ...(callerConfig ?? {}) };
	if (!i_know_what_im_doing) warnManualConfig(config);
	if (timezoneId) config.timezone = timezoneId;
	if (webrtc_ip) {
		config[validIPv4(webrtc_ip) ? "webrtc:ipv4" : "webrtc:ipv6"] = webrtc_ip;
	}
	let contextLocale = locale;
	if (!proxy) {
		for (const [key, value] of Object.entries(launch)) {
			if (
				key === "timezone" ||
				key.startsWith("geolocation:") ||
				key.startsWith("webrtc:")
			) {
				setDefault(config, key, value);
			}
		}
		contextLocale = hasValue(locale) ? locale : launchLanguages(fromOptions);
	}
	const canvasNoise = "canvas:farblingToken" in launch;
	// An unfarbled canvas is the host's, so a context claims the launch's GPU
	// (the host's, where fpgen has it) as a launch claims the host's.
	const launchGpu: [string, string] = [
		launch["webGl:vendor"],
		launch["webGl:renderer"],
	];
	const { languages } = await drawIdentity(config, {
		os: targetOs,
		webgl_config,
		geoip: Boolean(proxy),
		proxy,
		block_webrtc: (fromOptions.args ?? []).includes(WEBRTC_BLOCK_SWITCH),
		locale: contextLocale,
		fingerprint,
		screen: null,
		fonts,
		custom_fonts_only,
		fullVersion: launchFullVersion(fromOptions),
		i_know_what_im_doing: Boolean(i_know_what_im_doing),
		launch,
		canvas_noise: canvasNoise,
		hostCanvas: canvasNoise ? null : async () => launchGpu,
	});
	for (const key of BROWSER_KEYS) {
		if (key in launch) config[key] = launch[key];
	}
	// The browser serves navigator.languages from the context's language pref.
	delete config["navigator.languages"];
	if (!languages?.length) {
		throw new ValueError(
			"NewContext needs a locale: neither it nor the launch names one",
		);
	}
	return { identity: config, languages };
}

/**
 * The newContext() options NewContext passes for a context with `identity`:
 * the caller's, placed where the identity is.
 */
export function newContextOptions(
	contextOptions: Config,
	identity: Config,
	proxy?: ProxyConfig | null,
	geolocation?: GeolocationOption | null,
): Config {
	let storageState = contextOptions.storageState;
	if (typeof storageState === "string") {
		storageState = JSON.parse(fs.readFileSync(storageState, "utf8"));
	}
	if (storageState?.origins?.length) {
		// Playwright writes them from a page, and a context takes its identity
		// before its first renderer.
		throw new ValueError(
			"NewContext(storageState) with origins' localStorage is not supported: set it from a " +
				"page of the new context instead. Cookies alone are.",
		);
	}
	const options: Config = { ...contextOptions };
	if (proxy) options.proxy = proxy;
	const place = geolocation ?? geolocationOf(identity);
	if (place) {
		options.geolocation = place;
	}
	return options;
}

/** Target.setBrowserContextIdentity's parameters (patch 0034). */
export function setContextIdentityParams(
	contextId: string,
	identity: Config,
	languages: string[],
): Config {
	return {
		browserContextId: contextId,
		identity: configJson(identity),
		languages,
	};
}

/**
 * The one browser context Target.getBrowserContexts lists in `after` and not
 * in `before`.
 */
export function createdContextId(before: Config, after: Config): string {
	const known = new Set<string>(before.browserContextIds);
	const created = (after.browserContextIds as string[]).filter(
		(id) => !known.has(id),
	);
	if (created.length !== 1) {
		throw new Error(
			`Expected one new browser context, found ${created.length}: was another made at the same time?`,
		);
	}
	return created[0];
}

/**
 * Launch options for launchPersistentContext(). The launch itself creates the
 * context, so the defaults newContext() would get go into the options.
 */
export function persistentContextOptions(fromOptions: Config): Config {
	return contextDefaults(
		launchGeolocation(fromOptions),
		launchIsPassthrough(fromOptions),
	)(fromOptions);
}

/**
 * Warn that a non-persistent launch carries extensions its contexts will not
 * run.
 */
export function warnAddonsWithoutProfile(fromOptions: Config): void {
	const args: unknown[] = fromOptions.args ?? [];
	if (args.some((arg) => String(arg).startsWith("--load-extension="))) {
		warn(loadWarnings().addons_need_persistent_context, "RuntimeWarning");
	}
}

const LAUNCH_OPTIONS = Symbol("dcodebrowserLaunchOptions");

// NewContext and Playwright's newPage both call the wrapped newContext.
const parsedContextProxies = new WeakMap<ProxyConfig, ParsedProxy>();

export function playwrightContextProxy(parsed: ParsedProxy): ProxyConfig {
	const options = playwrightProxy(parsed);
	parsedContextProxies.set(options, parsed);
	return options;
}

export function validateContextProxyAccount(
	parsed: ParsedProxy,
	launched: Config,
): void {
	const { username, password } = parsed;
	if (!username && !password) return;
	const ours = launched["proxy:credentials"]?.[proxyServer(parsed)];
	if (!ours) {
		throw new ValueError(
			"The browser answers proxy authentication only for the launch's proxy. Give this " +
				"proxy to a launch (proxy=), or use one without a username and password here.",
		);
	}
	if (ours.username !== username || ours.password !== password) {
		throw new ValueError(
			"This proxy is the launch's, and the browser answers it with the launch's username " +
				"and password: one account per proxy per launch. Leave them off this context, or " +
				"use another launch for the other account.",
		);
	}
}

/** Keep context proxy credentials out of Playwright, which would answer origin challenges with them. */
export function contextProxyOptions(
	options: Config | undefined,
	launched: Config,
): Config | undefined {
	if (options?.proxy == null) return options;
	const parsed =
		parsedContextProxies.get(options.proxy) ?? parseProxy(options.proxy);
	validateContextProxyAccount(parsed, launched);
	return { ...options, proxy: playwrightContextProxy(parsed) };
}

/**
 * Give every newPage()/newContext() of `browser` DCodeBrowser's defaults, and keep
 * the launch options NewContext draws a context's identity to fit.
 */
export function attachContextDefaults<T>(browser: T, fromOptions: Config): T {
	(browser as any)[LAUNCH_OPTIONS] = fromOptions;
	const adjust = contextDefaults(
		launchGeolocation(fromOptions),
		launchIsPassthrough(fromOptions),
	);
	const launched = launchConfig(fromOptions);
	for (const name of ["newPage", "newContext"] as const) {
		const original = (browser as any)[name];
		if (typeof original !== "function") continue;
		(browser as any)[name] = async (options?: Config, ...rest: any[]) =>
			original.call(
				browser,
				adjust(contextProxyOptions(options, launched)),
				...rest,
			);
	}
	attachDriverDefaults(browser);
	return browser;
}

/*
 * Defaults
 */

/**
 * The effective options: each one the caller left unset taken from the
 * defaults file, overlaid with the user's own. Every entry resolves its
 * caller's options through this, once. Beside a saved `identity`, an option
 * that would set what it fixes throws, the defaults file sets none of them,
 * and a humanize setting that is on takes the identity's seed.
 */
export function launchDefaults<T extends object>(options: T): T {
	const defaults = loadDefaults(PRODUCT, DEFAULTS_FILE);
	const identity: SavedIdentity | undefined = (options as Config).identity;
	if (!identity) return applyDefaults(defaults, options as Config) as T;
	refuseWithIdentity(options as LaunchOptions);
	checkIdentityVersion(identity);
	for (const name of [...IDENTITY_OPTIONS, "passthrough"])
		delete defaults[name];
	const resolved = applyDefaults(defaults, options as Config);
	resolved.humanize = identityHumanize(resolved.humanize, identity);
	return resolved as T;
}

const IDENTITY_LAUNCH = Symbol("dcodebrowserIdentityLaunch");

export function attachIdentityLaunch<T>(
	target: T,
	outcome: IdentityLaunch | undefined,
): T {
	if (outcome) (target as any)[IDENTITY_LAUNCH] = outcome;
	return target;
}

/**
 * What the launch of `target` (a browser or persistent context from
 * DCodeBrowser or NewBrowser) found for its saved identity; undefined without one.
 */
export function identityLaunchOf(target: unknown): IdentityLaunch | undefined {
	return (target as any)?.[IDENTITY_LAUNCH];
}

/** The launch options a DCodeBrowser browser was launched with. */
export function launchOptionsOf(browser: unknown): Config {
	const fromOptions = (browser as any)?.[LAUNCH_OPTIONS];
	if (!fromOptions) {
		throw new ValueError(
			"NewContext needs a browser from NewBrowser or DCodeBrowser: a context identity is drawn to fit it",
		);
	}
	return fromOptions;
}

/*
 * The launch
 */

/** A bound on the screen a generated fingerprint may claim. */
export type ScreenConstraint =
	| Screen
	| {
			min_width?: number;
			max_width?: number;
			min_height?: number;
			max_height?: number;
			minWidth?: number;
			maxWidth?: number;
			minHeight?: number;
			maxHeight?: number;
	  };

function toScreen(screen: ScreenConstraint): Screen {
	if (screen instanceof Screen) return screen;
	const s = screen as Record<string, number | undefined>;
	return new Screen({
		minWidth: s.minWidth ?? s.min_width,
		maxWidth: s.maxWidth ?? s.max_width,
		minHeight: s.minHeight ?? s.min_height,
		maxHeight: s.maxHeight ?? s.max_height,
	});
}

/** repr() of a list of (vendor, renderer) tuples. */
function reprPairs(pairs: ReadonlyArray<readonly [string, string]>): string {
	return `[${pairs.map(([v, r]) => `(${JSON.stringify(v)}, ${JSON.stringify(r)})`).join(", ")}]`;
}

/** An fpgen condition on navigator.languages: the first is `language`'s. */
/** A Camoufox-format preset's OS, GPU and recorded config values. */
export interface PresetIdentity {
	os: OsName;
	webglConfig: [string, string];
	config: Config;
}

// A preset's fields and the config keys they set; the rest of the identity is
// drawn from an fpgen record of a machine with the preset's GPU.
const PRESET_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> =
	{
		navigator: {
			hardwareConcurrency: "navigator.hardwareConcurrency",
			maxTouchPoints: "navigator.maxTouchPoints",
		},
		screen: {
			width: "screen.width",
			height: "screen.height",
			colorDepth: "screen.colorDepth",
			availWidth: "screen.availWidth",
			availHeight: "screen.availHeight",
			devicePixelRatio: "window.devicePixelRatio",
		},
	};

/**
 * The OS, GPU and recorded values of a Camoufox-format preset recorded from
 * Chrome. Its user agent names only the OS: the version is the binary's.
 */
export function presetIdentity(preset: unknown): PresetIdentity {
	if (!isPlainObject(preset)) {
		throw new ValueError(
			`fingerprint_preset must be a dict, not ${typeof preset}`,
		);
	}
	const userAgent = String(preset.navigator?.userAgent || "");
	if (!userAgent.includes("Chrome/") || userAgent.includes("Firefox/")) {
		throw new NonChromeFingerprint(
			`fingerprint_preset was not recorded from Chrome (its user agent is ${inspect(userAgent)}); ` +
				"a Firefox preset describes a browser DCodeBrowser is not",
		);
	}
	const targetOs = clienthints.uaOs(userAgent);
	if (targetOs === null) {
		throw new ValueError(
			`fingerprint_preset user agent ${inspect(userAgent)} names no desktop OS`,
		);
	}
	const webgl = preset.webgl || {};
	if (!(webgl.unmaskedVendor && webgl.unmaskedRenderer)) {
		throw new ValueError(
			"fingerprint_preset needs webgl.unmaskedVendor and webgl.unmaskedRenderer",
		);
	}
	const config: Config = {};
	for (const [section, fields] of Object.entries(PRESET_KEYS)) {
		for (const [field, key] of Object.entries(fields)) {
			const value = preset[section]?.[field];
			if (value !== undefined && value !== null) config[key] = value;
		}
	}
	if (hasValue(preset.timezone)) config.timezone = preset.timezone;
	return {
		os: OS_NAMES[targetOs] as OsName,
		webglConfig: [webgl.unmaskedVendor, webgl.unmaskedRenderer],
		config,
	};
}

/** The OSes in `os` that have `cpu`; ValueError when none does. */
export function osesForCpu(cpu: unknown, os: ListOrString): ListOrString {
	const names = typeof os === "string" ? [os] : [...os];
	const fits: string[] = [];
	const errors: string[] = [];
	for (const name of names) {
		try {
			coherence.resolveCpu(cpu, OS_KEYS[name] ?? (name as TargetOS));
			fits.push(name);
		} catch (err) {
			if (!(err instanceof ValueError)) throw err;
			errors.push(err.message);
		}
	}
	if (!fits.length) {
		throw new ValueError(`cpu=${inspect(cpu)}: ${errors.join("; ")}`);
	}
	return typeof os === "string" ? os : fits;
}

function playwrightProxy(parsed: ParsedProxy): ProxyConfig {
	return {
		server: proxyServer(parsed),
		...(parsed.bypass === undefined ? {} : { bypass: parsed.bypass }),
	};
}

function browserProxyCredentials(parsed: ParsedProxy): Config | undefined {
	const { username, password } = parsed;
	if (username || password) {
		return { [proxyServer(parsed)]: { username, password } };
	}
}

/** The config with proxy credentials masked, for printing. */
export function maskedConfig(config: Config): Config {
	const credentials = config["proxy:credentials"];
	return {
		...config,
		// The key is the proxy's endpoint, and a username is often its access token.
		...(hasValue(credentials)
			? {
					"proxy:credentials": Object.fromEntries(
						Object.keys(credentials as Config).map((_, index) => [
							`proxy ${index + 1}`,
							{ username: "***", password: "***" },
						]),
					),
				}
			: {}),
		// An environment's token is its own and stable: shown, it names it.
		...("canvas:farblingToken" in config
			? { "canvas:farblingToken": "***" }
			: {}),
	};
}

const PEM_CERTIFICATE =
	/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

/**
 * Move certificatePaths into certificates: each file's certificates, PEM or
 * DER, as the base64 DER the browser trusts.
 */
export function readCertificatePaths(config: Config): void {
	const paths: string[] = config.certificatePaths || [];
	delete config.certificatePaths;
	const certificates: string[] = (config.certificates || []).map((c: string) =>
		c.replace(PEM_CERTIFICATE, "$1"),
	);
	for (const file of paths) {
		const data = fs.readFileSync(file);
		const bodies = [...data.toString("latin1").matchAll(PEM_CERTIFICATE)].map(
			(m) => m[1],
		);
		certificates.push(...(bodies.length ? bodies : [data.toString("base64")]));
	}
	if (certificates.length) {
		config.certificates = certificates.map((c) => c.replace(/\s+/g, ""));
	}
}

export function speaks(language: string): (value: unknown) => boolean {
	const wanted = language.split("-")[0].toLowerCase();
	return (value) =>
		Array.isArray(value) &&
		value.length > 0 &&
		String(value[0]).split("-")[0].toLowerCase() === wanted;
}

/** Whether `err` is fpgen finding no recorded machine that fits the constraints. */
function noRecordedMachine(err: unknown): boolean {
	return (
		err instanceof ValueError ||
		err instanceof FpgenValueError ||
		err instanceof RuntimeError
	);
}

/**
 * Draw an fpgen Chrome fingerprint whose GPU the identity may claim.
 *
 * Without `webglConfig`, any recorded hardware GPU on a backend its OS uses.
 * With it, a record of exactly that device: its limits, screen and fonts are
 * then the ones a machine with that GPU reported.
 *
 * With `language`, a record of Chrome in that language where fpgen has one:
 * a machine's voices and fonts follow the language its OS was installed in.
 *
 * `hostCanvas` reads the GPU this host's canvas renders on. A draw on this
 * host's OS then claims it where fpgen recorded it beside the other
 * constraints, so the canvas is the claimed machine's and needs no farbling
 * (drawIdentity).
 *
 * The machine reports its recorded cores, no more than the host has, as a page
 * can time the host's parallelism. A context reports its browser's `cores`
 * (one process), so it draws a chip that ships them.
 */
export async function drawFingerprint(
	os: ListOrString | null | undefined,
	screen: Screen | null | undefined,
	window: readonly [number, number] | null | undefined,
	webglConfig: readonly [string, string] | null | undefined,
	language?: string,
	cpu?: Record<string, string> | null,
	hostCanvas?: HostCanvas | null,
	cores?: number | null,
): Promise<Config> {
	if (hostCanvas && !webglConfig?.length) {
		const fingerprint = await drawFingerprint(
			os,
			screen,
			window,
			null,
			language,
			cpu,
			null,
			cores,
		);
		const host =
			fingerprintOs(fingerprint) === utilsDeps.osName()
				? await hostCanvas()
				: null;
		const hostOs = OS_NAMES[utilsDeps.osName()];
		if (
			!host ||
			!utilsDeps
				.chromeGpus(hostOs)
				.some(([v, r]) => v === host[0] && r === host[1])
		) {
			return fingerprint;
		}
		// fpgen may have the host's GPU but no machine with it that also fits
		// the screen, window or CPU; the first draw then stands, farbled.
		try {
			return await drawFingerprint(
				hostOs,
				screen,
				window,
				host,
				language,
				cpu,
				null,
				cores,
			);
		} catch (err) {
			if (noRecordedMachine(err)) return fingerprint;
			throw err;
		}
	}
	await utilsDeps.ensureModel();
	const names: string[] =
		typeof os === "string" ? [os] : [...(os ?? ["macos"])];
	checkOsPolicy(names);
	let gpu: (value: unknown) => boolean;
	if (webglConfig?.length) {
		const [vendor, renderer] = webglConfig;
		const has = (name: string) =>
			utilsDeps
				.chromeGpus(name)
				.some(([v, r]) => v === vendor && r === renderer);
		if (!names.some(has)) {
			const possible = names
				.flatMap((name) => utilsDeps.chromeGpus(name))
				.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
			throw new ValueError(
				`No recorded Chrome device with vendor ${inspect(vendor)} and renderer ${inspect(renderer)} on ` +
					`${names.join(", ")}. Possible pairs: ${reprPairs(possible)}`,
			);
		}
		// fpgen hands a predicate the recorded value lowercased.
		const wantedVendor = vendor.toLowerCase();
		const wantedRenderer = renderer.toLowerCase();
		gpu = (value) =>
			isPlainObject(value) &&
			String(value.vendor ?? null).toLowerCase() === wantedVendor &&
			String(value.renderer ?? null).toLowerCase() === wantedRenderer;
	} else {
		gpu = (value) => usableGpu(value);
	}
	if (cpu !== undefined && cpu !== null) {
		const claims = names.map(
			(name) =>
				[OS_KEYS[name], coherence.resolveCpu(cpu, OS_KEYS[name])] as const,
		);
		if (webglConfig?.length) {
			const misfits = claims.map(([osKey, claim]) =>
				coherence.cpuMisfit(webglConfig[1], null, osKey, ...claim),
			);
			if (misfits.every(Boolean)) {
				throw new ValueError(
					`cpu=${inspect(cpu)}: no machine has ${misfits[0]}`,
				);
			}
		}
		const anyGpu = gpu;
		gpu = (value) =>
			anyGpu(value) &&
			claims.some(
				([osKey, claim]) =>
					!coherence.cpuMisfit(
						isPlainObject(value) ? value.renderer : null,
						null,
						osKey,
						...claim,
					),
			);
	}

	const host = hostCoreCount(utilsDeps.hostCpu());
	const fitsCores = (count: unknown) =>
		Number.isInteger(count) &&
		(hasValue(cores) ? count === cores : !host || Number(count) <= host);
	// MacIntel and the UA platform string appear in both kinds of Mac records.
	// The chip is drawn among those that ship a fitting core count: fpgen's
	// sampler fails on some narrow conditions on the core count itself.
	const appleSilicon = (value: unknown) =>
		usableGpu(value, "mac") &&
		isPlainObject(value) &&
		coherence.gpuCpu(value.renderer, "mac")[1].includes("apple") &&
		(coherence.appleSiliconChip(value.renderer)?.cores.some(fitsCores) ??
			false);
	const conditions: Record<string, unknown> = {
		gpu: (value: unknown) => appleSilicon(value) && gpu(value),
	};
	if (language) conditions.languages = speaks(language);
	for (let i = 0; i < MAX_FINGERPRINT_DRAWS; i++) {
		let fingerprint: Config;
		try {
			fingerprint = utilsDeps.generateFingerprint({
				window,
				screen,
				os: "macos",
				...conditions,
			});
		} catch (err) {
			if (!("languages" in conditions)) throw err;
			// fpgen has no record of Chrome in this language on these machines
			// (its sampler throws a TypeError on a pairing it never recorded).
			// The draw is then a machine installed in another language.
			delete conditions.languages;
			continue;
		}
		const drawnOs = fingerprintOs(fingerprint);
		const navigator = hasValue(fingerprint.navigator)
			? fingerprint.navigator
			: {};
		const platform = navigator.platform ?? null;
		const expected = drawnOs ? clienthints.NAV_PLATFORM[drawnOs] : null;
		if (platform !== expected) continue;
		if (drawnOs !== "mac" || !appleSilicon(fingerprint.gpu)) continue;
		if (!readoutNames(fingerprint, fingerprint.gpu.renderer)) continue;
		// macOS ships local voices; a record without one (taken before they
		// loaded) would claim a Mac whose speechSynthesis lists none.
		if (!packVoices(fingerprint.voices)) continue;
		if (!hasValue(cores) && !fitsCores(navigator.hardwareConcurrency)) continue;
		const drawnScreen = hasValue(fingerprint.screen) ? fingerprint.screen : {};
		if (
			coherence.machineMisfit(
				fingerprint.gpu.renderer,
				drawnOs ?? "",
				navigator.hardwareConcurrency,
				drawnScreen.width,
				drawnScreen.height,
			)
		)
			continue;
		if (
			cpu !== undefined &&
			cpu !== null &&
			coherence.cpuMisfit(
				fingerprint.gpu.renderer,
				navigator.hardwareConcurrency,
				drawnOs ?? "",
				...coherence.resolveCpu(cpu, drawnOs as TargetOS),
			)
		)
			continue;
		return fingerprint;
	}
	const coreLimit = hasValue(cores)
		? `a chip that ships the browser's ${cores} cores`
		: host
			? `no more cores than the host's ${host}`
			: "a recorded core count";
	throw new RuntimeError(
		`fpgen drew no desktop Chrome fingerprint with a usable GPU, local voices and ${coreLimit} ` +
			`for os=${inspect(os ?? null)} in ${MAX_FINGERPRINT_DRAWS} draws`,
	);
}

export interface LaunchOptions {
	/** DCodeBrowser properties to use; they win over generated values. An unknown
	 * key throws UnknownProperty (see data/properties.json). */
	config?: Record<string, any>;
	/** Identity OS, defaults to macOS. */
	os?: string | string[];
	/** Whether to block all images. */
	block_images?: boolean;
	/** Keep WebRTC to TCP through the proxy, with no UDP. Without it, a
	 * proxied launch's WebRTC is a machine's at the proxy's exit: UDP goes
	 * through a SOCKS5 proxy's relay, and through no other proxy. */
	block_webrtc?: boolean;
	/** Whether to block WebGL. To prevent leaks, only use this for special cases. */
	block_webgl?: boolean;
	/** Ignore Cross-Origin-Opener-Policy headers, so a popup a COOP page opens
	 * keeps its opener. A COOP page is then not crossOriginIsolated, which it
	 * can read, so it warns. */
	disable_coop?: boolean;
	/** Finish every finite CSS and Web Animation at once. A page reads the zero
	 * duration back, so it warns. */
	instant_animations?: boolean;
	/** Show where automation clicks, with DevTools' click visualization: a
	 * ripple at each mouse or pointer press, painted in the overlay a page
	 * cannot read. Screenshots and a watched window show it. */
	show_cursor?: boolean;
	/** Use a specific WebGL vendor/renderer pair. It must be one fpgen has
	 * recorded from Chrome on `os` (chromeGpus); the whole identity is then
	 * drawn from a machine with that GPU. */
	webgl_config?: [string, string];
	/** The CPU the identity claims: {arch: "x86" | "arm", manufacturer}, either
	 * key optional (a manufacturer implies its arch). It is Sec-CH-UA-Arch, and
	 * the GPU is drawn from machines with that CPU. Manufacturers: windows x86
	 * intel or amd, arm qualcomm; macos x86 intel, arm apple; linux x86 intel or
	 * amd. The browser still computes as the host's x86-64 CPU does. */
	cpu?: Record<string, string>;
	/** Calculate longitude, latitude, timezone, country & locale from the IP
	 * address. Pass the target IP, or `true` to find it automatically. */
	geoip?: string | boolean;
	/** Name of the GeoIP database to use (e.g. "GeoIP AIO by daijro"). */
	geoip_db?: string;
	/** Driver-side humanization. Applied by DCodeBrowser()/NewBrowser(); only
	 * validated here. */
	humanize?: HumanizeSetting;
	/** Locale(s) to use. The first is the browser's UI and Intl locale; all of
	 * them are navigator.languages and the Accept-Language header. One locale
	 * claims Chrome's default list for it ("de-DE" is de-DE, de, en-US, en). A
	 * non-persistent context serves that default for the first of a longer
	 * list, as Chrome does off the record. */
	locale?: string | string[];
	/** Unpacked Chrome extensions (directories holding a manifest.json). */
	addons?: string[];
	/** Font families to report installed, in addition to the identity's own. */
	fonts?: string[];
	/** Report only `fonts` installed, without the identity's own. */
	custom_fonts_only?: boolean;
	/** Default addons to exclude. */
	exclude_addons?: DefaultAddon[];
	/** Constrains the screen dimensions of the generated fingerprint. */
	screen?: ScreenConstraint;
	/** Set a fixed outer window size instead of the fingerprint's. */
	window?: [number, number];
	/** An fpgen Chrome fingerprint to use instead of drawing one. */
	fingerprint?: Record<string, any>;
	/** A device recorded from real Chrome, in Camoufox's preset format
	 * ({navigator: {userAgent, hardwareConcurrency, maxTouchPoints}, screen:
	 * {width, height, colorDepth, availWidth, availHeight, devicePixelRatio},
	 * webgl: {unmaskedVendor, unmaskedRenderer}, timezone}). The rest is drawn
	 * from an fpgen record of a machine with that GPU, and the version is the
	 * binary's. `true` throws ValueError: no Chrome presets are bundled. */
	fingerprint_preset?: boolean | Record<string, any>;
	/** Chromium milestone to claim. Defaults to the browser's own; another one
	 * disagrees with what the binary can do, and warns. */
	chrome_version?: number;
	/** Camoufox's option; throws NotImplementedError naming chrome_version. */
	ff_version?: number;
	/** Whether to run Chromium's own headless mode. Defaults to true. */
	headless?: boolean | null;
	/** Accepted for Camoufox compatibility; nothing to switch on. */
	main_world_eval?: boolean;
	/** Let extensions open tabs and windows of their own (chrome.tabs.create,
	 * chrome.windows.create, an options page). Off by default, so automation
	 * sees only the pages it opened. */
	allow_addon_new_tab?: boolean;
	/** Custom DCodeBrowser browser executable path. DCODEBROWSER_EXECUTABLE_PATH in
	 * the environment does the same. */
	executable_path?: string;
	/** Chromium preferences, merged into the profile's Preferences file before
	 * launch. Needs a persistent context (`user_data_dir`). */
	chromium_prefs?: Record<string, any>;
	/** Camoufox's option; throws NotImplementedError. */
	firefox_user_prefs?: Record<string, any>;
	/** Proxy to use for the browser: http, https or socks5 (socks5h is read as
	 * socks5; names resolve at the proxy either way). host:port alone is http.
	 * Without one the browser connects directly, never through the system
	 * proxy; `false` connects directly even when the defaults file names a
	 * proxy. Hosts to reach directly go in `bypass`. The launcher hands
	 * Playwright a canonical `scheme://host:port` with an explicit port.
	 * Playwright can omit a default port when it normalizes the URL. The
	 * browser's effective port still matches the launcher credential key.
	 * Supply credentials in `username` and `password`. The launcher refuses
	 * credentials embedded in `server`. The browser uses the credentials to
	 * answer challenges from that proxy. They travel in the config's
	 * environment variables, never on the command line or to Playwright, so
	 * Playwright's own Node-side requests (page.request, context.request,
	 * route.fetch, the clientCertificates relay) do not authenticate to it;
	 * pass the proxy with its credentials to request.newContext() for those.
	 * A context's proxy may repeat the launch proxy's credentials, which it
	 * drops; other credentials on a context's proxy throw ValueError. */
	proxy?: ProxyConfig | false;
	/** Keep the HTTP cache. On by default: a page sees a missing cache in what it re-fetches. */
	enable_cache?: boolean;
	/** Arguments to pass to the browser. */
	args?: string[];
	/** Environment variables to set. */
	env?: EnvVars;
	/** Silence warnings, and drop conflicting switches instead of refusing them. */
	i_know_what_im_doing?: boolean;
	/** Prints the config being sent to DCodeBrowser, with proxy credentials
	 * masked, and has the browser log to stderr (--enable-logging=stderr). */
	debug?: boolean | null;
	/**
	 * Farble canvas readback as Brave does (canvas:farblingToken). Left
	 * unset, it is on, with a warning, only when the identity is on another
	 * OS than this host. On the host's OS the identity claims the host's GPU
	 * where fpgen recorded it, which the launcher reads by starting the
	 * browser once.
	 */
	canvas_noise?: boolean | null;
	/** Launch with this machine's own fingerprint: no identity is drawn and no
	 * identity config, font set, timezone, window size or language is sent.
	 * Behaviour options still apply. An identity option (os, locale, geoip,
	 * config, ...) alongside it throws. */
	passthrough?: boolean;
	/**
	 * A launch-entry option (DCodeBrowser, NewBrowser, launchServer);
	 * launchOptions() refuses it.
	 *
	 * A saved identity from createIdentity: the same device, languages,
	 * timezone and position on every launch. Each launch looks the exit up
	 * afresh through `proxy` (or direct) and checkExit's verdict decides: the
	 * same exit launches; a new IP in the same country and timezone launches
	 * with a warning; another country or timezone throws ExitMoved and starts
	 * nothing. WebRTC reports the current exit's address.
	 *
	 * The config is drawn again and compared with the identity's configDigest.
	 * A key that moved with the browser version warns; any other changed key
	 * (a host fact such as its fonts) throws IdentityDrift with the key names
	 * and the new digest: save `{...identity, configDigest: err.digest}` to
	 * accept it. Outside the digest, per launch: canvas:farblingToken,
	 * webrtc:*, network:ipv4Only (PER_LAUNCH_KEYS).
	 *
	 * Behaviour options and `proxy` combine with it. Given at all (false
	 * included), os, locale, geoip, fingerprint, fingerprint_preset, screen,
	 * window, webgl_config, cpu, fonts, custom_fonts_only, canvas_noise and
	 * chrome_version throw ValueError, as do passthrough, humanize.seed,
	 * identity keys in `config`, and NewBrowser's from_options (the exit is
	 * checked immediately before each launch, so there are no prepared
	 * options for an identity). The defaults file sets none
	 * of them beside an identity. A humanize setting that is on takes the
	 * identity's seed.
	 */
	identity?: SavedIdentity;
	/** Additional Playwright Chromium launch options. */
	[key: string]: any;
}

/**
 * The keys a context's identity takes from the launch's. The window is one
 * window and its pixel ratio the display's, whichever context draws in it.
 */
function isLaunchGeometry(key: string): boolean {
	return key.startsWith("screen.") || key.startsWith("window.");
}

/** What drawIdentity draws an identity from. */
export interface DrawIdentityOptions {
	os?: ListOrString | null;
	webgl_config?: [string, string] | null;
	geoip?: string | boolean | null;
	geoip_db?: string;
	proxy?: ParsedProxy;
	block_webrtc?: boolean | null;
	locale?: string | string[] | null;
	fingerprint?: Record<string, any> | null;
	screen?: Screen | null;
	window?: [number, number];
	fonts?: string[] | null;
	custom_fonts_only?: boolean | null;
	fullVersion: string;
	i_know_what_im_doing?: boolean;
	displayBound?: Screen | null;
	/** The browser's own config: given, this is a context's identity. */
	launch?: Config;
	cpu?: Record<string, string> | null;
	/** A preset's values: they stand as a caller's would. */
	recorded?: Config | null;
	/** Farble the canvas; null decides by whether the canvas is the host's. */
	canvas_noise?: boolean | null;
	hostCanvas?: HostCanvas | null;
	/** The exit, already looked up: it stands in for `geoip`. */
	exit?: Exit;
	/** A saved identity's timezone and geolocation:* keys. The exit then places
	 * nothing, and `fingerprint` is the launcher's own record. */
	savedPlace?: Config;
}

/** An IP address and where the GeoIP database places it, as config keys. */
export interface Exit {
	ip: string;
	geo: Config;
}

/** Reads the (vendor, renderer) this host's canvas renders on. */
export type HostCanvas = () => Promise<readonly [string, string] | null>;

/**
 * A whole identity, drawn into `config`: its language list and its OS.
 *
 * `config` holds the caller's keys, which win over drawn ones. With `launch`
 * (the browser's own config) it is a context's identity: the screen, window
 * and core count are the launch's, which one browser process cannot vary.
 *
 * The canvas is farbled when `canvas_noise` says so or, left null, when the
 * identity is on another OS than this host. `hostCanvas` reads the host's
 * GPU, which an identity on the host's OS claims where fpgen recorded it.
 */
export async function drawIdentity(
	config: Config,
	{
		os: osOption,
		webgl_config,
		geoip,
		geoip_db,
		proxy,
		block_webrtc,
		locale,
		fingerprint,
		screen,
		window,
		fonts,
		custom_fonts_only,
		fullVersion,
		i_know_what_im_doing,
		displayBound = null,
		launch,
		cpu,
		recorded,
		canvas_noise,
		hostCanvas,
		exit,
		savedPlace,
	}: DrawIdentityOptions,
): Promise<{
	languages: string[] | null;
	targetOs: clienthints.OsKey;
	fingerprint: Record<string, any> | null | undefined;
}> {
	const callerKeys = new Set(Object.keys(config));
	let userSetScreenWindow = isDomainSet(config, "screen.", "window.");
	const milestone = Number.parseInt(fullVersion.split(".", 1)[0], 10);

	// ---- place: geoip, locale ---------------------------------------------
	let localeConfig: Config = {};
	if (savedPlace) Object.assign(config, savedPlace);
	if (!exit && hasValue(geoip)) {
		utilsDeps.geoipAllowed(); // Assert that geoip is allowed
		const ip =
			geoip === true ? await utilsDeps.publicIp(proxy) : (geoip as string);
		exit = {
			ip,
			geo: (await utilsDeps.getGeolocation(ip, geoip_db)).asConfig(),
		};
	}
	if (exit) {
		const { ip, geo: geoConfig } = exit;
		for (const [key, value] of Object.entries(geoConfig)) {
			if (key.startsWith("locale:")) localeConfig[key] = value;
			else if (savedPlace) continue;
			else if (key === "timezone") setDefault(config, key, value);
			else config[key] = value;
		}
		// Without a proxy, a site that has an IPv6 address sees this host's,
		// not the IPv4 address the identity was drawn from. Keep IPv6 only when
		// it places the host where the identity does.
		if (
			!launch &&
			!proxy &&
			validIPv4(ip) &&
			!(await keepsIpv6(geoConfig, geoip_db, i_know_what_im_doing))
		)
			config["network:ipv4Only"] = true;
		// Behind a proxy, WebRTC sees the network of a machine at the exit
		// (patch 0031): its one adapter has the exit's address.
		if (hasValue(proxy) && !block_webrtc)
			setDefault(config, validIPv4(ip) ? "webrtc:ipv4" : "webrtc:ipv6", ip);
	} else if (
		proxy &&
		proxy.host !== "localhost" &&
		proxy.host !== "127.0.0.1" &&
		proxy.host !== "[::1]" &&
		!isDomainSet(config, "geolocation:")
	) {
		// This is a very bad idea; the warning cannot be silenced.
		LeakWarning.warn(loadWarnings().proxy_without_geoip);
	}

	if (hasValue(locale)) {
		localeConfig = {};
		await handleLocales(locale as string | string[], localeConfig);
	}
	// Chrome serves navigator.languages and Accept-Language from one pref, which
	// --accept-lang sets, so the config does not repeat it: an off-the-record
	// context swaps the pref's list, and a pinned copy would then disagree.
	const languages: string[] | null = hasValue(config["navigator.languages"])
		? config["navigator.languages"]
		: languagesFor(localeConfig);

	if (launch) {
		// The window, and so the screen it sits on, is the browser's: a
		// context's machine is drawn with the launch's screen where fpgen has
		// one. A screen rescaled from a zoomed ratio (repairDevicePixelRatio)
		// may be no record's, and any machine then stands under that geometry.
		const width = launch["screen.width"];
		const height = launch["screen.height"];
		screen = new Screen({
			minWidth: width,
			maxWidth: width,
			minHeight: height,
			maxHeight: height,
		});
		window = undefined;
	}
	// A caller who names the user agent themselves has pinned the identity.
	if (
		(fingerprint === undefined || fingerprint === null) &&
		!("navigator.userAgent" in config)
	) {
		const draw = (bound: Screen | null | undefined) =>
			drawFingerprint(
				osOption,
				bound,
				window,
				webgl_config,
				languages?.[0],
				cpu,
				hostCanvas,
				launch?.["navigator.hardwareConcurrency"],
			);
		try {
			fingerprint = await draw(screen ?? displayBound);
		} catch (err) {
			if (!launch || !noRecordedMachine(err)) throw err;
			fingerprint = await draw(null);
		}
		fingerprint = settleWindowPosition(fingerprint);
	} else if (fingerprint !== undefined && fingerprint !== null) {
		if (hasValue(webgl_config)) {
			throw new ValueError(
				"webgl_config draws the fingerprint; it cannot be combined with `fingerprint`",
			);
		}
		// A saved record is the launcher's own draw, its window already sized.
		if (!i_know_what_im_doing && !savedPlace)
			checkCustomFingerprint(fingerprint);
		if (hasValue(window) && !savedPlace) {
			fingerprint = {
				...fingerprint,
				screen: {
					...(hasValue(fingerprint.screen) ? fingerprint.screen : {}),
				},
				window: {
					...(hasValue(fingerprint.window) ? fingerprint.window : {}),
				},
			};
			const [width, height] = window as [number, number];
			handleWindowSize(fingerprint, width, height);
		}
	} else if (hasValue(webgl_config)) {
		throw new ValueError(
			"webgl_config draws the fingerprint; it cannot be combined with a user agent in `config`",
		);
	}

	if (fingerprint !== undefined && fingerprint !== null) {
		mergeInto(config, fromFpgen(fingerprint, milestone, false));
	}
	if (recorded) {
		const kept = Object.fromEntries(
			Object.entries(recorded).filter(([k]) => !callerKeys.has(k)),
		);
		Object.assign(config, kept);
		for (const key of Object.keys(kept)) callerKeys.add(key);
		userSetScreenWindow ||= isDomainSet(kept, "screen.", "window.");
	}
	// Patch 0012 shows the host's voices only when the key is absent, so it is
	// always sent: the recorded list, or none, never the host's.
	if (!("voices" in config)) config.voices = [];

	const targetOs = getTargetOs(config);
	checkOsPolicy([OS_NAMES[targetOs]]);

	setDefault(
		config,
		"navigator.userAgent",
		clienthints.buildUserAgent({ milestone, fullVersion, os: targetOs }),
	);
	setDefault(config, "navigator.platform", clienthints.NAV_PLATFORM[targetOs]);
	const cpuClaim =
		cpu !== undefined && cpu !== null
			? coherence.resolveCpu(cpu, targetOs)
			: null;
	if (cpuClaim) setDefault(config, "userAgentData.architecture", cpuClaim[0]);
	clienthints.fillClientHints(config, targetOs, fullVersion);

	// The drawn machine's cores, no more than the host's (drawFingerprint); the
	// host's stand in where nothing recorded a count.
	if (launch) {
		// Measurable parallelism is the process's.
		config["navigator.hardwareConcurrency"] =
			launch["navigator.hardwareConcurrency"];
	} else if (!hasValue(config["navigator.hardwareConcurrency"])) {
		fixHardwareConcurrency(config, utilsDeps.hostCpu());
	}
	if (cpuClaim) {
		const misfit = coherence.cpuMisfit(
			config["webGl:renderer"],
			config["navigator.hardwareConcurrency"],
			targetOs,
			...cpuClaim,
		);
		if (misfit) {
			throw new ValueError(`cpu=${inspect(cpu)}: no machine has ${misfit}`);
		}
	}

	// ---- fonts -------------------------------------------------------------
	if (custom_fonts_only) {
		if (!hasValue(fonts)) {
			throw new ValueError("custom_fonts_only=True needs `fonts`");
		}
		LeakWarning.warn(loadWarnings().custom_fonts_only, i_know_what_im_doing);
		config.fonts = filterInstalledFonts(fonts as string[]);
	} else if (hasValue(fonts)) {
		const base: string[] = hasValue(config.fonts)
			? config.fonts
			: ESSENTIAL_FONTS[targetOs];
		config.fonts = filterInstalledFonts([...base, ...(fonts as string[])]);
	} else if (callerKeys.has("fonts") && Array.isArray(config.fonts)) {
		config.fonts = filterInstalledFonts(config.fonts);
	}

	// ---- devices, keyboard, colours ---------------------------------------
	setDefault(config, "mediaDevices:enumerated", [
		...DEFAULT_MEDIA_DEVICES[targetOs],
	]);
	// A desktop on mains power, as Chrome reports one with no battery. A frozen
	// discharging level would be the tell; a caller can still claim one.
	setDefault(config, "battery:charging", true);
	setDefault(config, "battery:level", 1);
	const colors = SYSTEM_COLORS[OS_NAMES[targetOs]];
	if (hasValue(colors)) setDefault(config, "systemColors", { ...colors });

	// ---- canvas ------------------------------------------------------------
	// Canvas pixels are the host's rendering. On another OS Brave's farbling
	// (patch 0047) hides the host's hash; on the host's OS farbling is itself
	// the tell a page can see (ci/tribal-rules.yml: no-readback-noise).
	let farble = canvas_noise;
	if (farble === undefined || farble === null) {
		farble = targetOs !== utilsDeps.osName();
		if (farble)
			LeakWarning.warn(loadWarnings().canvas_noise, i_know_what_im_doing);
	}
	if (farble)
		setDefault(config, "canvas:farblingToken", utilsDeps.farblingToken());

	// ---- geometry ----------------------------------------------------------
	if (launch) {
		for (const key of Object.keys(config)) {
			if (isLaunchGeometry(key)) delete config[key];
		}
		for (const [key, value] of Object.entries(launch)) {
			if (isLaunchGeometry(key)) config[key] = value;
		}
	} else if (!userSetScreenWindow) {
		coherence.repairDevicePixelRatio(
			config,
			targetOs,
			window ? ["window.outerWidth", "window.outerHeight"] : [],
		);
		raiseScreenToModernFloor(config);
		coherence.repairScreenOrientation(config);
		if (displayBound !== null) {
			clampScreenToDisplay(
				config,
				Math.trunc(Number(displayBound.maxWidth)),
				Math.trunc(Number(displayBound.maxHeight)),
			);
		}
		fixScreenNoTaskbar(config, targetOs);
		clampWindowDimensions(config);
		clampWindowPosition(config);
		snapWindowToDevicePixels(config);
	}

	// ---- coherence ---------------------------------------------------------
	const kept = new Set(callerKeys);
	if (launch) {
		for (const key of Object.keys(config)) {
			if (isLaunchGeometry(key)) kept.add(key);
		}
		kept.add("navigator.hardwareConcurrency");
	}
	const violations = coherence.apply(config, targetOs, kept);
	warnKeptIncoherent(violations);
	const fatal = violations.filter((v) => coherence.FATAL_RULES.has(v.rule));
	if (fatal.length && !i_know_what_im_doing) {
		throw new IncoherentIdentity(
			"DCodeBrowser refuses to launch an identity that contradicts itself:\n  - " +
				fatal.map((v) => v.detail).join("\n  - ") +
				"\nFix `config`, or pass i_know_what_im_doing=True to launch anyway.",
		);
	}

	validateConfig(config);

	return { languages, targetOs, fingerprint };
}

/** The OS option a draw takes: `os`, narrowed to those that have `cpu`. */
function drawOs(
	os: ListOrString | null | undefined,
	cpu: Record<string, string> | null | undefined,
	webgl_config: [string, string] | null | undefined,
): ListOrString {
	if (cpu !== undefined && cpu !== null) {
		os = osesForCpu(cpu, hasValue(os) ? (os as ListOrString) : ["macos"]);
	}
	if (hasValue(os)) {
		checkValidOs(os as ListOrString);
		checkOsPolicy(typeof os === "string" ? [os] : [...(os as string[])]);
		return os as ListOrString;
	}
	if (hasValue(webgl_config)) {
		throw new ValueError("OS must be set when using webgl_config");
	}
	return ["macos"];
}

/**
 * Builds the Playwright launch options for a DCodeBrowser browser. Accepts all
 * Playwright Chromium launch options, along with those of LaunchOptions. An
 * option left unset takes its value from dcodebrowser.defaults.json and the
 * user's own defaults file (`dcodebrowser defaults`). `identity` is not one of
 * them: it is a launch-entry option (DCodeBrowser, NewBrowser, launchServer).
 */
export async function launchOptions(
	options: LaunchOptions = {},
): Promise<Record<string, any>> {
	// Prepared options are plain data that can be reused or copied, so they
	// never carry an identity past its exit check (ci/tribal-rules.yml:
	// identity-is-a-launch-entry-option).
	if (options.identity) {
		throw new ValueError(
			"A saved identity checks its exit immediately before each launch, so launchOptions() " +
				"does not take it: give `identity` to DCodeBrowser, NewBrowser or launchServer.",
		);
	}
	return (await buildLaunchOptions(launchDefaults(options))).options;
}

/**
 * launchOptions() for options launchDefaults() resolved, for the launch
 * entries, which start the browser at once, with what a saved `identity`'s
 * launch found. Internal: it takes `identity`.
 */
export function buildLaunchOptions(options: LaunchOptions): Promise<{
	options: Record<string, any>;
	identity?: IdentityLaunch;
}> {
	return oneLaunch(() => buildLaunch(options));
}

async function buildLaunch({
	config,
	os,
	block_images,
	block_webrtc,
	block_webgl,
	disable_coop,
	instant_animations,
	show_cursor,
	webgl_config,
	cpu,
	geoip,
	geoip_db,
	humanize,
	locale,
	addons,
	fonts,
	custom_fonts_only,
	exclude_addons,
	screen,
	window,
	fingerprint,
	fingerprint_preset,
	chrome_version,
	ff_version,
	headless,
	main_world_eval: _main_world_eval,
	allow_addon_new_tab,
	executable_path,
	chromium_prefs,
	firefox_user_prefs,
	proxy,
	enable_cache,
	args,
	env,
	i_know_what_im_doing,
	debug,
	canvas_noise,
	passthrough,
	identity,
	...playwrightOptions
}: LaunchOptions): Promise<{
	options: Record<string, any>;
	identity?: IdentityLaunch;
}> {
	if (passthrough) {
		checkPassthrough(PRODUCT, {
			config,
			os,
			fingerprint,
			fingerprint_preset,
			webgl_config,
			cpu,
			screen,
			window,
			fonts,
			custom_fonts_only,
			locale,
			geoip,
			canvas_noise,
			ff_version,
			chrome_version,
		});
	}

	// ---- options with no Chromium equivalent ------------------------------
	if (hasValue(firefox_user_prefs)) {
		throw new NotImplementedError(
			"firefox_user_prefs has no Chromium equivalent. Pass command-line switches in `args`, or " +
				"Chromium preferences in `chromium_prefs` together with persistent_context=True and a user_data_dir.",
		);
	}
	if (ff_version !== undefined && ff_version !== null) {
		throw new NotImplementedError(
			"ff_version is Camoufox's option. Use chrome_version (a Chromium milestone).",
		);
	}
	if (fingerprint_preset === true) {
		throw new ValueError(
			"fingerprint_preset=True picks a bundled preset, and DCodeBrowser bundles none: Camoufox's " +
				"presets are recorded from Firefox. Pass a preset recorded from Chrome as a dict, or leave " +
				"it unset to draw an fpgen fingerprint.",
		);
	}
	const preset = hasValue(fingerprint_preset)
		? presetIdentity(fingerprint_preset)
		: null;
	// main_world_eval: nothing to switch on. Playwright evaluates in the page's
	// main world on Chromium.

	// The launch fills these in, so it works on copies: a caller's object
	// reused for a second launch would otherwise carry the first identity's
	// values in, as if the caller had set them.
	config = { ...config };
	addons = [...(addons ?? [])];
	args = [...(args ?? [])];
	const parsedProxy = launchProxy(proxy);
	const browserProxy = parsedProxy && playwrightProxy(parsedProxy);
	const proxyCredentials = parsedProxy && browserProxyCredentials(parsedProxy);
	readCertificatePaths(config);

	headless ??= true;
	if (typeof headless !== "boolean")
		throw new ValueError("headless must be a boolean");
	i_know_what_im_doing ??= false;
	normalize(humanize);

	const environ = utilsDeps.environ();
	env = env == null ? rememberInheritedCrashpad({ ...environ }) : { ...env };
	const browserBinary = launchPath(
		executable_path ??
			playwrightOptions.executablePath ??
			environ.DCODEBROWSER_EXECUTABLE_PATH?.trim(),
	);
	delete playwrightOptions.executablePath;

	// ---- the identity ------------------------------------------------------
	let languages: string[] | null | undefined;
	let outcome: IdentityLaunch | undefined;
	if (passthrough) {
		// The host's own device: no identity, so nothing to place, size or name.
		warnPassthrough(PRODUCT, parsedProxy, i_know_what_im_doing);
	} else if (identity) {
		// Refused before anything is drawn or started: another region is
		// another environment (ci/tribal-rules.yml: an-identity-stays-put).
		const { exit, verdict } = await identityExit(
			identity,
			parsedProxy,
			geoip_db,
		);
		const replay = (fullVersion: string) =>
			replayIdentity(identity, {
				exit,
				proxy: parsedProxy,
				geoip_db,
				block_webrtc,
				fullVersion,
				i_know_what_im_doing,
			});
		const fullVersion = resolveVersion(browserBinary);
		const replayed = await replay(fullVersion);
		const digest = await checkDrift(
			identity,
			replayed.config,
			fullVersion,
			replay,
		);
		const { ip, country, timezone } = exit;
		outcome = { verdict, exit: { ip, country, timezone }, digest };
		config = { ...replayed.config, ...config };
		languages = replayed.languages;
	} else {
		if (!i_know_what_im_doing) warnManualConfig(config);

		let osOption: ListOrString | null | undefined = os;
		if (preset) {
			if (
				hasValue(os) ||
				hasValue(webgl_config) ||
				(fingerprint !== undefined && fingerprint !== null)
			) {
				throw new ValueError(
					"fingerprint_preset names the OS and GPU; it cannot be combined with os, " +
						"webgl_config or fingerprint",
				);
			}
			osOption = preset.os;
			webgl_config = preset.webglConfig;
		}
		osOption = drawOs(osOption, cpu, webgl_config);

		// The identity has to match the Chromium that actually runs.
		let fullVersion = resolveVersion(browserBinary);
		const ownMilestone = Number.parseInt(fullVersion.split(".", 1)[0], 10);
		if (
			chrome_version !== undefined &&
			chrome_version !== null &&
			Math.trunc(Number(chrome_version)) !== ownMilestone
		) {
			LeakWarning.warn(loadWarnings().chrome_version, i_know_what_im_doing);
			fullVersion = `${Math.trunc(Number(chrome_version))}.0.0.0`;
		}

		const display = headless ? null : utilsDeps.largestDisplay();
		const displayBound = display
			? new Screen({ maxWidth: display.width, maxHeight: display.height })
			: null;

		({ languages } = await drawIdentity(config, {
			os: osOption,
			webgl_config,
			geoip,
			geoip_db,
			proxy: parsedProxy,
			block_webrtc,
			locale,
			fingerprint,
			screen: screen ? toScreen(screen) : null,
			window,
			fonts,
			custom_fonts_only,
			fullVersion,
			i_know_what_im_doing,
			displayBound,
			cpu,
			recorded: preset?.config,
			canvas_noise,
			hostCanvas:
				canvas_noise !== undefined && canvas_noise !== null
					? null
					: () =>
							utilsDeps.hostGpu(browserBinary, headless === true, env, args),
		}));
	}

	// ---- browser behaviour ------------------------------------------------
	setDefault(config, "allowAddonNewtab", Boolean(allow_addon_new_tab));
	if (instant_animations) {
		LeakWarning.warn(loadWarnings().instant_animations, i_know_what_im_doing);
		config.instantAnimations = true;
	}
	if (show_cursor) config.showcursor = true;
	if (proxyCredentials) config["proxy:credentials"] = proxyCredentials;

	// ---- switches ----------------------------------------------------------
	if (block_images) {
		LeakWarning.warn(loadWarnings().block_images, i_know_what_im_doing);
		args.push("--blink-settings=imagesEnabled=false");
	}
	// A proxied context's WebRTC already leaves through the proxy (patch 0031);
	// this keeps it to TCP through the proxy, with no UDP at all.
	if (block_webrtc) {
		args.push(WEBRTC_BLOCK_SWITCH);
	}
	if (block_webgl) {
		LeakWarning.warn(loadWarnings().block_webgl, i_know_what_im_doing);
		args.push("--disable-webgl", "--disable-webgl2");
	}
	if (enable_cache === false) args.push("--disk-cache-size=1");

	utilsDeps.addDefaultAddons(addons, exclude_addons);
	if (addons.length) {
		utilsDeps.confirmPaths(addons);
		args.push(
			`--load-extension=${addons.map((p) => path.resolve(p)).join(",")}`,
		);
	}
	// A repeated --disable-features replaces Playwright's own list (Chromium
	// reads the last one), so that list is restated with the launcher's.
	const disabled = [
		...PLAYWRIGHT_DISABLED_FEATURES,
		...LAUNCHER_DISABLED_FEATURES,
	];
	if (disable_coop) {
		LeakWarning.warn(loadWarnings().disable_coop, i_know_what_im_doing);
		disabled.push("CrossOriginOpenerPolicy");
	}
	if (debug) args.push("--enable-logging=stderr");
	// Chrome 137+ ignores --load-extension unless this feature is off.
	if (addons.length) disabled.push("DisableLoadExtensionCommandLineSwitch");
	args.push(`--disable-features=${disabled.join(",")}`);

	const audit = auditSwitches(args, !i_know_what_im_doing);
	let launchArgs = audit.args;
	if (debug) {
		for (const [arg, reason] of audit.dropped) {
			utilsDeps.print(`[dcodebrowser] dropped ${arg}: ${reason}`);
		}
	}

	// Without a proxy Chromium would take the macOS system proxy, which the geoip
	// lookup does not: the identity would be placed at another exit than sites see.
	if (!hasValue(browserProxy)) launchArgs.push("--no-proxy-server");

	// The switches the audit refuses from a caller are the ones the launcher
	// derives itself, so the window, the UI language and the
	// Accept-Language header cannot disagree with it.
	// Chrome rounds the window through device pixels, so the switches carry the
	// input it reads back as the claimed window.
	const dpr = Number(config["window.devicePixelRatio"] || 1);
	const outerWidth = config["window.outerWidth"];
	const outerHeight = config["window.outerHeight"];
	const screenX = config["window.screenX"];
	const screenY = config["window.screenY"];
	const hasPosition =
		screenX !== null &&
		screenX !== undefined &&
		screenY !== null &&
		screenY !== undefined;
	if (hasValue(outerWidth) && hasValue(outerHeight)) {
		const [x, width] = windowSwitchBounds(
			Math.trunc(Number(screenX || 0)),
			Math.trunc(Number(outerWidth)),
			dpr,
		);
		const [y, height] = windowSwitchBounds(
			Math.trunc(Number(screenY || 0)),
			Math.trunc(Number(outerHeight)),
			dpr,
		);
		launchArgs.push(`--window-size=${width},${height}`);
		if (hasPosition) launchArgs.push(`--window-position=${x},${y}`);
	} else if (hasPosition) {
		launchArgs.push(
			`--window-position=${Math.trunc(Number(screenX))},${Math.trunc(Number(screenY))}`,
		);
	}
	if (languages && hasValue(languages)) {
		launchArgs.push(`--lang=${languages[0]}`);
		launchArgs.push(`--accept-lang=${languages.join(",")}`);
	}
	launchArgs = mergeListSwitches(launchArgs);

	// ---- chromium_prefs ----------------------------------------------------
	if (hasValue(chromium_prefs)) {
		const userDataDir =
			playwrightOptions.user_data_dir ?? playwrightOptions.userDataDir;
		if (!userDataDir) {
			throw new ValueError(
				"chromium_prefs are written to the profile, so they need a persistent context: pass " +
					"persistent_context=True and user_data_dir=. For a non-persistent launch, use `args` " +
					"(command-line switches) instead.",
			);
		}
		writeChromiumPrefs(String(userDataDir), chromium_prefs as Config);
	}

	// ---- environment -------------------------------------------------------
	if (debug) {
		// Python pretty-prints with pprint(); the layout differs, the content
		// does not.
		utilsDeps.print("[DEBUG] Config:");
		utilsDeps.print(
			inspect(maskedConfig(config), { depth: null, sorted: true }),
		);
	}
	validateConfig(config);
	// A passthrough launch keeps the host's fonts and timezone: only the
	// behaviour keys go to the browser.
	Object.assign(env, passthrough ? configEnvVars(config) : getEnvVars(config));

	const ignored =
		playwrightOptions.ignore_default_args ??
		playwrightOptions.ignoreDefaultArgs;
	delete playwrightOptions.ignore_default_args;
	delete playwrightOptions.ignoreDefaultArgs;
	// Playwright filters these out of the launcher's own arguments too.
	if (Array.isArray(ignored) && ignored.includes("--no-proxy-server")) {
		throw new ValueError(
			"ignoreDefaultArgs cannot remove --no-proxy-server: use the `proxy` option.",
		);
	}
	const ignoreDefaultArgs: true | string[] =
		ignored === true
			? true
			: [
					...new Set<string>([
						...IGNORED_DEFAULT_ARGS,
						...(headless === true ? [PLAYWRIGHT_HEADLESS_BLINK_SETTINGS] : []),
						...(ignored || []),
					]),
				];

	return {
		options: {
			executablePath: browserBinary,
			args: launchArgs,
			env,
			headless,
			ignoreDefaultArgs,
			...(hasValue(browserProxy) ? { proxy: browserProxy } : {}),
			...playwrightOptions,
		},
		identity: outcome,
	};
}

/*
 * Saved identities: one person on one machine, fixed at creation
 */

/**
 * An identity fixed at creation (createIdentity) and launched with the
 * `identity` option. Plain JSON, with no proxy data: store it as it is.
 */
export interface SavedIdentity {
	version: 1;
	os: OsName;
	/** The fpgen record drawn at creation, its window position settled. */
	fingerprint: Record<string, any>;
	/** The language list drawn at creation: a country's language is a random pick. */
	locale: string[];
	timezone: string;
	geolocation: GeolocationOption;
	/** humanize.seed, when a launch turns humanize on. */
	humanizeSeed: number;
	/** The exit at creation; every launch compares the current exit with it. */
	exit: { ip: string; checkedAt: string } & ExitPlace;
	/** The `window` size given at creation, or null: the geometry repairs keep it. */
	window: [number, number] | null;
	/** The host display the screen was fitted to at creation, or null. */
	display: { width: number; height: number } | null;
	/** Config key -> SHA-256 of its value, as the launch generates it. */
	configDigest: Record<string, string>;
}

/**
 * What a launch with a saved identity found, read with identityLaunchOf: the
 * exit now, and the digest to save when only version keys changed.
 */
export interface IdentityLaunch {
	verdict: "same" | "ip-changed";
	exit: { ip: string } & ExitPlace;
	/** The replay's digest at this browser's version; never a caller's. */
	digest?: Record<string, string>;
}

/** Where the exit is now, and how that compares with the identity's. */
export interface ExitCheck extends ExitPlace {
	ip: string;
	verdict: "same" | "ip-changed" | "moved";
}

/** What createIdentity draws an identity from; each is the launch option of the same name. */
export interface CreateIdentityOptions {
	proxy?: ProxyConfig | false | null;
	os?: string | string[];
	screen?: ScreenConstraint;
	window?: [number, number];
	webgl_config?: [string, string];
	cpu?: Record<string, string>;
	locale?: string | string[];
	geoip_db?: string;
	/** The browser the identity is drawn for: its version, and its GPU on this host. */
	executable_path?: string;
}

/**
 * Keys a saved identity's launch sets afresh each time, outside its digest:
 * Brave's farbling token is per launch, WebRTC's address is the current
 * exit's, and IPv4-only follows this host's network.
 */
export const PER_LAUNCH_KEYS: readonly string[] = [
	"canvas:farblingToken",
	"webrtc:ipv4",
	"webrtc:ipv6",
	"network:ipv4Only",
];

/**
 * The keys `config` may still set beside `identity`: the browser's, not the
 * machine's, and the canvas farbling token, which an environment that farbles
 * on the host's OS keeps as its own and gives every launch.
 */
const IDENTITY_FREE_KEYS: ReadonlySet<string> = new Set([
	...BROWSER_KEYS,
	"certificates",
	"certificatePaths",
	"canvas:farblingToken",
]);

function checkIdentityVersion(identity: SavedIdentity): void {
	if (identity.version !== 1) {
		throw new ValueError(
			`Unknown saved identity version ${inspect(identity.version)}`,
		);
	}
}

/** Throw naming every option given that would set what a saved identity fixes, `false` included. */
function refuseWithIdentity(options: LaunchOptions): void {
	const conflicts: string[] = IDENTITY_OPTIONS.filter(
		(name) => name !== "config" && options[name] != null,
	);
	if (options.passthrough) conflicts.push("passthrough");
	if (isPlainObject(options.humanize) && options.humanize.seed != null)
		conflicts.push("humanize.seed");
	const keys = Object.keys(options.config ?? {}).filter(
		(key) => !IDENTITY_FREE_KEYS.has(key),
	);
	if (keys.length) conflicts.push(`config keys ${keys.join(", ")}`);
	if (conflicts.length) {
		throw new ValueError(
			`A saved identity fixes the device, place and languages, so \`identity\` cannot be combined with ${conflicts.join(", ")}. ` +
				"Create another identity for another one.",
		);
	}
}

/**
 * The exit now, looked up afresh, in `family` when given. A failed lookup
 * throws: there is no fallback place.
 */
async function exitNow(
	proxy: ParsedProxy | undefined,
	geoip_db: string | undefined,
	family?: IpFamily,
): Promise<Exit & ExitPlace> {
	utilsDeps.geoipAllowed();
	const ip = await utilsDeps.freshPublicIp(proxy, family);
	const geolocation = await utilsDeps.getGeolocation(ip, geoip_db);
	const country = geolocation.locale.region;
	const { timezone } = geolocation;
	// The database reads a missing field as the string "None".
	if (!country || country === "NONE" || !timezone || timezone === "None") {
		throw new UnknownIPLocation(
			"The GeoIP database has no country or timezone for the exit",
		);
	}
	return { ip, geo: geolocation.asConfig(), country, timezone };
}

function exitVerdict(
	identity: SavedIdentity,
	now: { ip: string } & ExitPlace,
): ExitCheck["verdict"] {
	if (
		now.country !== identity.exit.country ||
		now.timezone !== identity.exit.timezone
	)
		return "moved";
	return canonicalIp(now.ip) === canonicalIp(identity.exit.ip)
		? "same"
		: "ip-changed";
}

/** One spelling per address: an IPv6 address compressed and lowercase. */
export function canonicalIp(ip: string): string {
	return validIPv6(ip) ? String(URL.parse(`http://[${ip}]/`)?.hostname) : ip;
}

/**
 * Where `identity`'s exit is now, through `proxy` (or direct), against where it
 * was at creation: `same`, `ip-changed` (same country and timezone), or
 * `moved`. Looks the exit up afresh, in the saved exit's address family; a
 * lookup or GeoIP failure throws. `proxy` and `geoip_db` left unset come from
 * the defaults file, as a launch's do; `proxy: false` is direct.
 */
export async function checkExit(
	identity: SavedIdentity,
	proxy?: ProxyConfig | false | null,
	geoip_db?: string,
): Promise<ExitCheck> {
	checkIdentityVersion(identity);
	const resolved = launchDefaults({ proxy, geoip_db });
	const { ip, country, timezone } = await exitNow(
		launchProxy(resolved.proxy),
		resolved.geoip_db ?? undefined,
		ipFamily(identity.exit.ip),
	);
	return {
		ip,
		country,
		timezone,
		verdict: exitVerdict(identity, { ip, country, timezone }),
	};
}

/**
 * The launch's exit, in the family of the identity's, since another family's
 * address can geolocate elsewhere: ExitMoved when it left the identity's
 * region, a warning for a new IP.
 */
async function identityExit(
	identity: SavedIdentity,
	proxy: ParsedProxy | undefined,
	geoip_db: string | undefined,
): Promise<{ exit: Exit & ExitPlace; verdict: IdentityLaunch["verdict"] }> {
	const exit = await exitNow(proxy, geoip_db, ipFamily(identity.exit.ip));
	const verdict = exitVerdict(identity, exit);
	if (verdict === "moved") {
		const { country, timezone } = identity.exit;
		throw new ExitMoved(
			{ country, timezone },
			{ country: exit.country, timezone: exit.timezone },
		);
	}
	if (verdict === "ip-changed") warn(loadWarnings().identity_exit_ip_changed);
	return { exit, verdict };
}

/**
 * The config a saved identity launches with: its record, place and languages,
 * drawn through drawIdentity as any launch is. `exit` gives only the network
 * keys; without it there are none.
 */
async function replayIdentity(
	identity: SavedIdentity,
	{
		exit,
		proxy,
		geoip_db,
		block_webrtc,
		fullVersion,
		i_know_what_im_doing,
	}: {
		exit?: Exit;
		proxy?: ParsedProxy;
		geoip_db?: string;
		block_webrtc?: boolean | null;
		fullVersion: string;
		i_know_what_im_doing?: boolean;
	},
): Promise<{ config: Config; languages: string[] | null }> {
	const { timezone, geolocation, display } = identity;
	const config: Config = {};
	const { languages } = await drawIdentity(config, {
		os: identity.os,
		fingerprint: identity.fingerprint,
		locale: identity.locale,
		window: identity.window ?? undefined,
		savedPlace: {
			timezone,
			"geolocation:latitude": geolocation.latitude,
			"geolocation:longitude": geolocation.longitude,
			...(hasValue(geolocation.accuracy)
				? { "geolocation:accuracy": geolocation.accuracy }
				: {}),
		},
		exit,
		proxy,
		geoip_db,
		block_webrtc,
		fullVersion,
		i_know_what_im_doing,
		displayBound: display
			? new Screen({ maxWidth: display.width, maxHeight: display.height })
			: null,
	});
	return { config, languages };
}

/** `value` with object keys sorted at every depth; arrays keep their order. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (!isPlainObject(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, canonical(value[key])]),
	);
}

/**
 * A replayed config's digest: key -> SHA-256 of its canonical value, for every
 * key but the per-launch ones. Only replayIdentity's output is digested.
 */
function replayDigest(config: Config): Record<string, string> {
	return Object.fromEntries(
		Object.keys(config)
			.filter((key) => !PER_LAUNCH_KEYS.includes(key))
			.sort()
			.map((key) => [
				key,
				createHash("sha256")
					.update(configJson(canonical(config[key])))
					.digest("hex"),
			]),
	);
}

/**
 * Throw IdentityDrift when a key of `config` differs from the identity's
 * digest. A key that moves with the browser version only warns, and the
 * replay's digest is returned to save: the version keys are the ones a replay
 * at another version changes.
 */
async function checkDrift(
	identity: SavedIdentity,
	config: Config,
	fullVersion: string,
	replay: (fullVersion: string) => Promise<{ config: Config }>,
): Promise<Record<string, string> | undefined> {
	const digest = replayDigest(config);
	const saved = identity.configDigest ?? {};
	const changed = [...new Set([...Object.keys(digest), ...Object.keys(saved)])]
		.filter((key) => digest[key] !== saved[key])
		.sort();
	if (!changed.length) return undefined;
	const otherVersion = fullVersion
		.split(".")
		.map((part) => Number(part) + 1)
		.join(".");
	const { config: other } = await replay(otherVersion);
	const isVersionKey = (key: string) =>
		configJson(canonical(other[key])) !== configJson(canonical(config[key]));
	const drifted = changed.filter((key) => !isVersionKey(key));
	if (drifted.length) throw new IdentityDrift(drifted, digest);
	const keys = changed.join(", ");
	warn(
		loadWarnings().identity_version_changed.replaceAll("{keys}", () => keys),
	);
	return digest;
}

/**
 * Draw an identity to save and launch again and again with `identity`. The exit
 * is looked up through `proxy` (or direct), and the identity is placed there
 * as `geoip: true` places a launch: its timezone, position and languages.
 * The fingerprint is drawn as a launch draws it, for the browser at
 * `executable_path` (or DCODEBROWSER_EXECUTABLE_PATH), on this host's display and
 * GPU. Options left unset come from the defaults file, as a launch's do
 * (`proxy: false` is direct). A failed exit or GeoIP lookup throws before
 * anything is drawn.
 */
export function createIdentity(
	options: CreateIdentityOptions = {},
): Promise<SavedIdentity> {
	return oneLaunch(() => drawSavedIdentity(options));
}

async function drawSavedIdentity(
	options: CreateIdentityOptions,
): Promise<SavedIdentity> {
	const {
		proxy,
		os,
		screen,
		window,
		webgl_config,
		cpu,
		locale,
		geoip_db: db,
		executable_path,
	} = launchDefaults(options);
	const geoip_db = db ?? undefined;
	const parsedProxy = launchProxy(proxy);
	const osOption = drawOs(os, cpu, webgl_config);
	const environ = utilsDeps.environ();
	const browserBinary = browserExecutable(executable_path);
	const fullVersion = resolveVersion(browserBinary);
	const exit = await exitNow(parsedProxy, geoip_db);
	const display = utilsDeps.largestDisplay();
	const { languages, targetOs, fingerprint } = await drawIdentity(
		{},
		{
			os: osOption,
			webgl_config,
			cpu,
			exit,
			proxy: parsedProxy,
			geoip_db,
			locale,
			screen: screen ? toScreen(screen) : null,
			window,
			fullVersion,
			displayBound: display
				? new Screen({ maxWidth: display.width, maxHeight: display.height })
				: null,
			hostCanvas: () =>
				utilsDeps.hostGpu(
					browserBinary,
					true,
					rememberInheritedCrashpad({ ...environ }),
				),
		},
	);
	const geolocation = geolocationOf(exit.geo);
	if (!fingerprint || !languages?.length || !geolocation) {
		throw new ValueError(
			"The identity was drawn without a fingerprint, languages or position",
		);
	}
	// Everything the replay needs is saved, the display bound included, so
	// creation's own config is the replay's.
	const identity: SavedIdentity = {
		version: 1,
		os: OS_NAMES[targetOs] as OsName,
		fingerprint,
		locale: languages,
		timezone: exit.timezone,
		geolocation,
		humanizeSeed: randomBytes(4).readUInt32BE(),
		exit: {
			ip: exit.ip,
			country: exit.country,
			timezone: exit.timezone,
			checkedAt: new Date().toISOString(),
		},
		window: window ?? null,
		display: display && { width: display.width, height: display.height },
		configDigest: {},
	};
	const { config } = await replayIdentity(identity, {
		exit,
		proxy: parsedProxy,
		geoip_db,
		fullVersion,
	});
	identity.configDigest = replayDigest(config);
	return identity;
}

/** The browser binary `executable_path` (or DCODEBROWSER_EXECUTABLE_PATH) names. */
export function browserExecutable(executable_path?: string | null): string {
	return launchPath(
		executable_path ?? utilsDeps.environ().DCODEBROWSER_EXECUTABLE_PATH?.trim(),
	);
}

/** `humanize` with a saved identity's seed, when it turns humanize on. */
export function identityHumanize(
	humanize: HumanizeSetting,
	identity?: SavedIdentity | null,
): HumanizeSetting {
	if (!identity || !humanize) return humanize;
	return {
		...(humanize === true ? {} : humanize),
		seed: identity.humanizeSeed,
	};
}
