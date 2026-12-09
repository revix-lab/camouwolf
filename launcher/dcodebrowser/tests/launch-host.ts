import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.join(HERE, "fixtures", "launch");
export const BUNDLE = path.join(FIXTURES, "bundle");
export const BUNDLE_EXE = path.join(BUNDLE, "dcodebrowser");
export const BUNDLE_VERSION = "158.0.8127.36";

export { MACOS_RECORD } from "./macOS-record.mjs";

const SCRATCH = fs.mkdtempSync(
	path.join(os.tmpdir(), "dcodebrowser-launch-test-"),
);
export const CACHE = path.join(SCRATCH, "cache");
export const HOME = path.join(SCRATCH, "home");

export const utils = await import("../src/utils.js");
export const fingerprints = await import("../src/fingerprints.js");
export const warnings = await import("../src/warnings.js");
export const addons = await import("../src/addons.js");
const { Geolocation, Locale } = await import("../../core/src/locales.js");

/** Reassemble the chunked DCODEBROWSER_CONFIG_<n> env vars into the config. */
export function configOf(options: Record<string, any>): Record<string, any> {
	return JSON.parse(utils.dcodebrowserConfigBlob(options));
}

const deps = utils.utilsDeps;
const ORIGINAL = { ...deps };
const ORIGINAL_ADDONS = { ...addons.addonsDeps };

/** Put every injection point back. */
export function restoreDeps(): void {
	Object.assign(deps, ORIGINAL);
	Object.assign(addons.addonsDeps, ORIGINAL_ADDONS);
}

export interface TestHost {
	cpuCount: number;
	display: [number, number];
	publicIp: string;
	geolocation: {
		language: string;
		region: string;
		script: string;
		longitude: number;
		latitude: number;
		timezone: string;
		accuracy: number;
	};
	hostGpu: [string, string] | null;
	farblingToken: string;
}

export const DEFAULT_HOST: TestHost = {
	cpuCount: 16,
	display: [1920, 1080],
	publicIp: "203.0.113.7",
	geolocation: {
		language: "de",
		region: "DE",
		script: "Latn",
		longitude: 13.4105,
		latitude: 52.5244,
		timezone: "Europe/Berlin",
		accuracy: 25.5,
	},
	hostGpu: null,
	farblingToken: "00112233445566778899aabbccddeeff",
};

/**
 * The host every launch test runs against: what launchOptions() would read
 * from this machine, fixed. Browser probes and network calls use stubs.
 */
export function stubHost(): void {
	const host = DEFAULT_HOST;
	deps.hostCpu = () => ({ cpuCount: host.cpuCount });
	deps.environ = () => ({});
	addons.addonsDeps.addonsDir = path.join(CACHE, "addons");
	deps.largestDisplay = () => ({
		width: host.display[0],
		height: host.display[1],
	});
	deps.publicIp = async () => host.publicIp;
	deps.freshPublicIp = async () => host.publicIp;
	deps.publicIpv6 = async () => null;
	deps.geoipAllowed = () => undefined;
	const geo = host.geolocation;
	deps.getGeolocation = async () =>
		new Geolocation(
			new Locale(geo.language, geo.region, geo.script),
			geo.longitude,
			geo.latitude,
			geo.timezone,
			geo.accuracy,
		);
	deps.hostGpu = async () => host.hostGpu;
	deps.farblingToken = () => host.farblingToken;
}

/** Run `fn` with warnings captured instead of printed. */
export async function quietly<T>(fn: () => Promise<T>): Promise<T> {
	const { result, error } = await warnings.recordWarnings(fn);
	if (error) throw error;
	return result as T;
}
