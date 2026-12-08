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

const WOLF = new Product("camouwolf", "Camouwolf", CHROMIUM);
const PACKAGED = {
	$schema: "ignored",
	_readme: "ignored",
	telemetry: {
		default: true,
		about: "Anti-bot outcome counts.",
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
	packaged = path.join(dir, "camouwolf.defaults.json");
	fs.writeFileSync(packaged, JSON.stringify(PACKAGED));
	user = path.join(dir, "user", "defaults.json");
	process.env.CAMOUWOLF_DEFAULTS = user;
});
afterEach(() => {
	delete process.env.CAMOUWOLF_DEFAULTS;
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

const writeUser = (data: unknown) => {
	fs.mkdirSync(path.dirname(user), { recursive: true });
	fs.writeFileSync(user, JSON.stringify(data));
};

it("reads the packaged defaults alone", () => {
	expect(loadDefaults(WOLF, packaged)).toEqual({
		telemetry: true,
		humanize: false,
		locale: null,
	});
});

it.each([
	false,
	{ default: false, about: "x" },
])("overrides from the user's file (%j)", (entry) => {
	writeUser({ telemetry: entry, locale: "de-DE" });
	expect(loadDefaults(WOLF, packaged)).toEqual({
		telemetry: false,
		humanize: false,
		locale: "de-DE",
	});
});

it("refuses a typo and a wrong type in the user's file", () => {
	writeUser({ telemetri: false });
	expect(() => loadDefaults(WOLF, packaged)).toThrow("telemetri");
	writeUser({ telemetry: "no" });
	expect(() => loadDefaults(WOLF, packaged)).toThrow("telemetry");
});

it("refuses an undocumented packaged option", () => {
	fs.writeFileSync(packaged, JSON.stringify({ telemetry: { default: true } }));
	expect(() => loadDefaults(WOLF, packaged)).toThrow("about");
});

it("lets the caller's options win", () => {
	expect(
		applyDefaults(
			{ telemetry: true, humanize: false },
			{ telemetry: false, humanize: undefined },
		),
	).toEqual({ telemetry: false, humanize: false });
});

it("copies the packaged file to the user's path once", () => {
	expect(userDefaultsPath(WOLF)).toBe(user);
	expect(writeUserDefaults(WOLF, packaged)).toBe(user);
	fs.writeFileSync(user, '{"telemetry": false}');
	writeUserDefaults(WOLF, packaged);
	expect(fs.readFileSync(user, "utf-8")).toBe('{"telemetry": false}');
});

it("leaves the upstream defaults file alone", () => {
	delete process.env.CAMOUWOLF_DEFAULTS;
	vi.spyOn(os, "homedir").mockReturnValue(dir);
	const configDir = path.join(
		dir,
		"Library",
		"Application Support",
		"camouwolf",
	);
	const upstream = path.join(configDir, "defaults.json");
	const retired = '{"pin_cpu_cores": true}';
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(upstream, retired);

	expect(loadDefaults(WOLF, packaged).telemetry).toBe(true);
	expect(writeUserDefaults(WOLF, packaged)).toBe(
		path.join(configDir, "local-defaults.json"),
	);
	expect(fs.readFileSync(upstream, "utf8")).toBe(retired);
});
