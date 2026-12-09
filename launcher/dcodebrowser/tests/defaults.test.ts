/**
 * dcodebrowser.defaults.json: the defaults every launch starts from, and the
 * user's own. Twin of python/dcodebrowser/tests/test_defaults.py.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./fpgen-setup.js";
import {
	BUNDLE_EXE,
	configOf,
	HOME,
	restoreDeps,
	stubHost,
	utils,
} from "./launch-host.js";

let tmp: string;
let saved: string | undefined;

const base = () => ({
	headless: true,
	executable_path: BUNDLE_EXE,
	exclude_addons: ["UBO" as const],
	env: { HOME },
});

/** Use `values` as the user's defaults file. */
function userDefaults(values: object): void {
	const file = path.join(tmp, "mine.json");
	fs.writeFileSync(file, JSON.stringify(values));
	process.env.DCODEBROWSER_DEFAULTS = file;
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dcodebrowser-defaults-"));
	saved = process.env.DCODEBROWSER_DEFAULTS;
	stubHost();
});

afterEach(() => {
	process.env.DCODEBROWSER_DEFAULTS = saved;
	restoreDeps();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("launchOptions", () => {
	it("takes an unset option from the user's file", async () => {
		userDefaults({ block_webrtc: true });
		const launch = await utils.launchOptions({ ...base(), os: "macos" });
		expect(launch.args).toContain(utils.WEBRTC_BLOCK_SWITCH);
	});

	it("lets an explicit option win over the user's file", async () => {
		userDefaults({ block_webrtc: true, os: "macos" });
		const launch = await utils.launchOptions({
			...base(),
			os: "macos",
			block_webrtc: false,
		});
		expect(launch.args).not.toContain(utils.WEBRTC_BLOCK_SWITCH);
		expect(configOf(launch)["navigator.userAgent"]).toContain("Macintosh");
	});

	it("documents only macOS identity examples", () => {
		const data = JSON.parse(
			fs.readFileSync(
				new URL("../data/dcodebrowser.defaults.json", import.meta.url),
				"utf8",
			),
		);
		expect(data.os.examples.flat()).toEqual(["macos"]);
	});

	it("rejects the retired telemetry setting in a defaults file", () => {
		userDefaults({ telemetry: true });
		expect(() => utils.launchDefaults({})).toThrow(/is not an option/);
	});

	it("preserves malformed or unreadable Chromium Preferences", () => {
		const dir = path.join(tmp, "Default");
		const file = path.join(dir, "Preferences");
		fs.mkdirSync(dir);
		for (const invalid of ["{incomplete", "[]", "null"]) {
			fs.writeFileSync(file, invalid);
			expect(() =>
				utils.writeChromiumPrefs(tmp, { "profile.example": true }),
			).toThrow();
			expect(fs.readFileSync(file, "utf8")).toBe(invalid);
		}
		fs.chmodSync(file, 0o200);
		try {
			expect(() =>
				utils.writeChromiumPrefs(tmp, { "profile.example": true }),
			).toThrow();
		} finally {
			fs.chmodSync(file, 0o600);
		}
		expect(fs.readFileSync(file, "utf8")).toBe("null");
	});

	it("refuses a typo in the user's file", async () => {
		userDefaults({ block_webrtcc: true });
		await expect(
			utils.launchOptions({ ...base(), os: "macos" }),
		).rejects.toThrow(/block_webrtcc/);
	});
});
