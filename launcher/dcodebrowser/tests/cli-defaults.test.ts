/**
 * Port of the CLI test in python/dcodebrowser/tests/test_defaults.py: `dcodebrowser defaults`
 * writes the user's copy of the defaults file and prints its path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let tmp: string;
let saved: string | undefined;
let savedArgv: string[];
let savedExitCode: typeof process.exitCode;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dcodebrowser-cli-"));
	saved = process.env.DCODEBROWSER_DEFAULTS;
	savedArgv = process.argv;
	savedExitCode = process.exitCode;
	vi.resetModules();
});

afterEach(() => {
	process.env.DCODEBROWSER_DEFAULTS = saved;
	process.argv = savedArgv;
	process.exitCode = savedExitCode;
	vi.doUnmock("../../core/src/host.js");
	vi.restoreAllMocks();
	fs.rmSync(tmp, { recursive: true, force: true });
});

it("defaults copies the packaged file and prints the copy's path", async () => {
	const mine = path.join(tmp, "mine.json");
	process.env.DCODEBROWSER_DEFAULTS = mine;
	let output = "";
	vi.spyOn(console, "log").mockImplementation((message) => {
		output += String(message);
	});
	process.argv = ["node", "dcodebrowser", "defaults"];
	await import("../src/__main__.js");

	const { DEFAULTS_FILE } = await import("../src/paths.js");
	expect(process.exitCode ?? 0).toBe(0);
	expect(output.trim()).toBe(mine);
	expect(fs.readFileSync(mine, "utf8")).toBe(
		fs.readFileSync(DEFAULTS_FILE, "utf8"),
	);
});

it("replaces a GeoIP source removed from the catalog", async () => {
	vi.doMock("../../core/src/host.js", async (original) => ({
		...(await original<typeof import("../../core/src/host.js")>()),
		userCacheDir: () => tmp,
	}));
	const geoip = await import("../../core/src/geolocation.js");
	fs.mkdirSync(geoip.GEOIP_DIR, { recursive: true });
	fs.writeFileSync(geoip.GEOIP_CONFIG, "name: Retired\nexplicit: true\n");
	process.argv = [
		"node",
		"dcodebrowser",
		"set",
		"--geoip",
		"GeoIP AIO by daijro",
	];

	await import("../src/__main__.js");

	expect(geoip.loadGeoipConfig().name).toBe("GeoIP AIO by daijro");
	expect(process.exitCode).toBe(savedExitCode);
});
