/** Twin of python/tests/test_settings.py. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHROMIUM, Product } from "../src/product.js";
import {
	applyDefaults,
	loadDefaults,
	userDefaultsPath,
	writeUserDefaults,
} from "../src/settings.js";

const WOLF = new Product("dcodebrowser", "DCodeBrowser", CHROMIUM);
const PACKAGED = {
	$schema: "ignored",
	_readme: "ignored",
	block_webrtc: {
		default: true,
		about: "Block WebRTC.",
		examples: [false],
	},
	humanize: { default: false, about: "Human-like input." },
	locale: { default: null, about: "Locale." },
};

let dir: string;
let packaged: string;
let user: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-settings-"));
	packaged = path.join(dir, "dcodebrowser.defaults.json");
	fs.writeFileSync(packaged, JSON.stringify(PACKAGED));
	user = path.join(dir, "user", "defaults.json");
	process.env.DCODEBROWSER_DEFAULTS = user;
});
afterEach(() => {
	delete process.env.DCODEBROWSER_DEFAULTS;
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

const writeUser = (data: unknown) => {
	fs.mkdirSync(path.dirname(user), { recursive: true });
	fs.writeFileSync(user, JSON.stringify(data));
};

it("reads the packaged defaults alone", () => {
	expect(loadDefaults(WOLF, packaged)).toEqual({
		block_webrtc: true,
		humanize: false,
		locale: null,
	});
});

it.each([
	false,
	{ default: false, about: "x" },
])("overrides from the user's file (%j)", (entry) => {
	writeUser({ block_webrtc: entry, locale: "de-DE" });
	expect(loadDefaults(WOLF, packaged)).toEqual({
		block_webrtc: false,
		humanize: false,
		locale: "de-DE",
	});
});

it("refuses a typo and a wrong type in the user's file", () => {
	writeUser({ block_webrtcc: false });
	expect(() => loadDefaults(WOLF, packaged)).toThrow("block_webrtcc");
	writeUser({ block_webrtc: "no" });
	expect(() => loadDefaults(WOLF, packaged)).toThrow("block_webrtc");
});

it("refuses an undocumented packaged option", () => {
	fs.writeFileSync(
		packaged,
		JSON.stringify({ block_webrtc: { default: true } }),
	);
	expect(() => loadDefaults(WOLF, packaged)).toThrow("about");
});

it("lets the caller's options win", () => {
	expect(
		applyDefaults(
			{ block_webrtc: true, humanize: false },
			{ block_webrtc: false, humanize: undefined },
		),
	).toEqual({ block_webrtc: false, humanize: false });
});

it("copies the packaged file to the user's path once", () => {
	expect(userDefaultsPath(WOLF)).toBe(user);
	expect(writeUserDefaults(WOLF, packaged)).toBe(user);
	fs.writeFileSync(user, '{"block_webrtc": false}');
	writeUserDefaults(WOLF, packaged);
	expect(fs.readFileSync(user, "utf-8")).toBe('{"block_webrtc": false}');
});

it("leaves the upstream defaults file alone", () => {
	delete process.env.DCODEBROWSER_DEFAULTS;
	vi.spyOn(os, "homedir").mockReturnValue(dir);
	const configDir = path.join(
		dir,
		"Library",
		"Application Support",
		"dcodebrowser",
	);
	const upstream = path.join(configDir, "defaults.json");
	const retired = '{"pin_cpu_cores": true}';
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(upstream, retired);

	expect(loadDefaults(WOLF, packaged).block_webrtc).toBe(true);
	expect(writeUserDefaults(WOLF, packaged)).toBe(
		path.join(configDir, "local-defaults.json"),
	);
	expect(fs.readFileSync(upstream, "utf8")).toBe(retired);
});
