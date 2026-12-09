import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type BrowserServer,
	type BrowserType,
	chromium,
} from "playwright-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Geolocation, Locale } from "../../core/src/locales.js";
import { DefaultAddons } from "../src/addons.js";
import {
	ExitMoved,
	IdentityDrift,
	InvalidIP,
	InvalidPropertyType,
	UnknownIPLocation,
	ValueError,
} from "../src/exceptions.js";
import { fontDeps } from "../src/host-fonts.js";
import { raw } from "../src/humanize.js";
import * as localBrowser from "../src/local-browser.js";
import { launchServer } from "../src/server.js";
import { NewBrowser } from "../src/sync_api.js";
import type {
	CreateIdentityOptions,
	LaunchOptions,
	SavedIdentity,
} from "../src/utils.js";
import {
	BUNDLE_EXE,
	DEFAULT_HOST,
	FIXTURES,
	fingerprints,
	quietly,
	MACOS_RECORD as record,
	restoreDeps,
	stubHost,
	utils,
	warnings,
} from "./launch-host.js";

const { launchConfig, utilsDeps: deps } = utils;
const M1 = record.gpu.renderer;
const proxyHost = "fixture-proxy.invalid";
const proxy = {
	server: `http://${proxyHost}:8080`,
	username: "fixture-user",
	password: "fixture-password",
};
const newIp = "203.0.113.8";
const paris = new Geolocation(
	new Locale("fr", "FR", "Latn"),
	2.35,
	48.85,
	"Europe/Paris",
);
const lyon = new Geolocation(paris.locale, 4.83, 45.76, paris.timezone, 20);
const base = {
	executable_path: BUNDLE_EXE,
	exclude_addons: [DefaultAddons.UBO],
};

function create(options: CreateIdentityOptions = {}) {
	return quietly(() =>
		utils.createIdentity({ executable_path: BUNDLE_EXE, ...options }),
	);
}

async function launch(identity: SavedIdentity, options: LaunchOptions = {}) {
	const browserType = stubBrowserType();
	await NewBrowser(browserType.type, {
		...base,
		env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
		identity,
		...options,
	});
	const recorded = browserType.launch.mock.lastCall?.[0];
	if (!recorded) throw new Error("Expected NewBrowser to pass launch options");
	return recorded;
}

function stubBrowserType() {
	const browser = { contexts: () => [], newContext: vi.fn(), newPage: vi.fn() };
	const launch = vi
		.fn<
			(
				options: NonNullable<Parameters<BrowserType["launch"]>[0]>,
			) => Promise<typeof browser>
		>()
		.mockResolvedValue(browser);
	const context = {};
	const launchPersistentContext = vi.fn().mockResolvedValue(context);
	return {
		browser,
		launch,
		launchPersistentContext,
		type: { launch, launchPersistentContext } as unknown as BrowserType,
	};
}

async function withUserDefaults(values: object, run: () => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "dcodebrowser-identity-defaults-"));
	try {
		const file = join(dir, "defaults.json");
		writeFileSync(file, JSON.stringify(values));
		vi.stubEnv("DCODEBROWSER_DEFAULTS", file);
		await run();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

beforeEach(() => {
	stubHost();
	vi.spyOn(deps, "osName").mockReturnValue("mac");
	vi.spyOn(deps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(deps, "generateFingerprint").mockImplementation(() =>
		structuredClone(record),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	restoreDeps();
});

it("looks up the fresh exit exactly once per identity operation", async () => {
	const cachedIp = vi
		.spyOn(deps, "publicIp")
		.mockResolvedValue("198.51.100.12");
	const freshIp = vi
		.spyOn(deps, "freshPublicIp")
		.mockResolvedValueOnce(DEFAULT_HOST.publicIp)
		.mockResolvedValueOnce(newIp)
		.mockResolvedValueOnce(newIp);

	const identity = await create({ proxy });
	expect(identity.exit.ip).toBe(DEFAULT_HOST.publicIp);
	expect(freshIp).toHaveBeenCalledTimes(1);

	await expect(utils.checkExit(identity, proxy)).resolves.toMatchObject({
		ip: newIp,
		verdict: "ip-changed",
	});
	expect(freshIp).toHaveBeenCalledTimes(2);

	const options = await quietly(() => launch(identity, { proxy }));
	expect(launchConfig(options)["webrtc:ipv4"]).toBe(newIp);
	expect(freshIp).toHaveBeenCalledTimes(3);
	expect(cachedIp).not.toHaveBeenCalled();
});

it("saves the creation exit and keeps its place when only the IP changes", async () => {
	const lookup = vi.spyOn(deps, "getGeolocation").mockResolvedValue(paris);
	const identity = await create({ proxy });
	expect(identity.exit).toEqual({
		ip: DEFAULT_HOST.publicIp,
		country: "FR",
		timezone: paris.timezone,
		checkedAt: expect.any(String),
	});
	expect(identity.locale[0]).toBe("fr-FR");
	expect(identity.timezone).toBe(paris.timezone);
	expect(identity.geolocation).toEqual({ latitude: 48.85, longitude: 2.35 });
	expect(identity.configDigest).toHaveProperty(
		["timezone"],
		expect.stringMatching(/^[a-f0-9]{64}$/),
	);

	lookup.mockResolvedValue(lyon);
	vi.spyOn(deps, "freshPublicIp").mockResolvedValue(newIp);
	const observed = await warnings.recordWarnings(() =>
		launch(identity, { proxy }),
	);
	expect(observed.error).toBeUndefined();
	const config = launchConfig(observed.result!);
	expect(config).toMatchObject({
		timezone: paris.timezone,
		"geolocation:latitude": 48.85,
		"geolocation:longitude": 2.35,
		"webrtc:ipv4": newIp,
	});
	expect(config).not.toHaveProperty("geolocation:accuracy");
	expect(observed.warnings).toContainEqual({
		category: "RuntimeWarning",
		message: warnings.loadWarnings().identity_exit_ip_changed,
	});
});

it("replays the same config and switches after a JSON round trip", async () => {
	vi.spyOn(deps, "osName").mockReturnValue("lin");
	const identity: SavedIdentity = JSON.parse(JSON.stringify(await create()));
	expect(identity.fingerprint.window.screenY).toEqual(expect.any(Number));

	const firstToken = "11223344556677889900aabbccddeeff";
	const secondToken = "ffeeddccbbaa00998877665544332211";
	vi.spyOn(deps, "farblingToken")
		.mockReturnValueOnce(firstToken)
		.mockReturnValueOnce(secondToken);
	const first = await quietly(() => launch(identity));
	const second = await quietly(() => launch(identity));
	const firstConfig = launchConfig(first);
	const secondConfig = launchConfig(second);
	for (const key of utils.PER_LAUNCH_KEYS)
		expect(identity.configDigest).not.toHaveProperty([key]);
	expect(firstConfig["canvas:farblingToken"]).toBe(firstToken);
	expect(secondConfig["canvas:farblingToken"]).toBe(secondToken);

	const keys = new Set([
		...Object.keys(firstConfig),
		...Object.keys(secondConfig),
	]);
	const fixed = [...keys].filter((key) => !utils.PER_LAUNCH_KEYS.includes(key));
	for (const key of fixed)
		expect(secondConfig[key], key).toEqual(firstConfig[key]);
	expect(first.args).toEqual(second.args);
	expect(first.args).toEqual(
		expect.arrayContaining([
			`--lang=${identity.locale[0]}`,
			`--accept-lang=${identity.locale.join(",")}`,
			expect.stringMatching(/^--window-size=\d+,\d+$/),
			expect.stringMatching(/^--window-position=-?\d+,-?\d+$/),
		]),
	);
});

it("settles a windowed fpgen record's screenY once", () => {
	expect(record.window.screenX).toBeGreaterThan(50);
	const placed = fingerprints.settleWindowPosition(record);
	expect(placed.window.screenY).toEqual(expect.any(Number));
	expect(fingerprints.fromFpgen(placed)["window.screenY"]).toBe(
		placed.window.screenY,
	);
	expect(fingerprints.fromFpgen(placed)["window.screenY"]).toBe(
		placed.window.screenY,
	);
});

it("keeps proxy data out of the saved identity and accepts a new password", async () => {
	const identity = await create({ proxy });
	const serialized = JSON.stringify(identity);
	for (const field of ["proxy", "username", "password", "host", "server"]) {
		expect(identity).not.toHaveProperty(field);
		expect(identity.exit).not.toHaveProperty(field);
	}
	for (const value of [proxyHost, proxy.username, proxy.password]) {
		expect(serialized).not.toContain(value);
	}
	expect(identity.configDigest).not.toHaveProperty("proxy:credentials");
	expect(
		Object.keys(identity.configDigest).some((key) => key.startsWith("webrtc:")),
	).toBe(false);

	const first = launchConfig(await quietly(() => launch(identity, { proxy })));
	const next = { ...proxy, password: "fixture-rotated-password" };
	const second = launchConfig(
		await quietly(() => launch(identity, { proxy: next })),
	);
	expect(Object.values(first["proxy:credentials"])).toEqual([
		{ username: proxy.username, password: proxy.password },
	]);
	expect(Object.values(second["proxy:credentials"])).toEqual([
		{ username: next.username, password: next.password },
	]);
});

it("allows changing browser behaviour on an existing identity", async () => {
	const identity = await create({ proxy });
	const baseline = await quietly(() => launch(identity, { proxy }));
	const addons = vi
		.spyOn(deps, "addDefaultAddons")
		.mockImplementation(() => {});
	vi.spyOn(deps, "print").mockImplementation(() => {});
	const addon = join(FIXTURES, "addon");
	const changed = await quietly(() =>
		launch(identity, {
			proxy,
			block_images: true,
			block_webrtc: true,
			block_webgl: true,
			disable_coop: true,
			instant_animations: true,
			show_cursor: true,
			enable_cache: false,
			allow_addon_new_tab: true,
			debug: true,
			headless: false,
			i_know_what_im_doing: true,
			exclude_addons: [],
			addons: [addon],
		}),
	);
	expect(baseline.headless).toBe(true);
	expect(changed.headless).toBe(false);
	expect(addons).toHaveBeenCalledWith([addon], []);
	expect(changed.args).toEqual(
		expect.arrayContaining([
			utils.WEBRTC_BLOCK_SWITCH,
			"--disable-webgl",
			"--disk-cache-size=1",
			"--enable-logging=stderr",
			`--load-extension=${addon}`,
		]),
	);
	expect(launchConfig(changed)).toMatchObject({
		allowAddonNewtab: true,
		instantAnimations: true,
		showcursor: true,
	});
});

it("warns when only the saved user-agent digest is stale", async () => {
	const identity = await create();
	identity.configDigest["navigator.userAgent"] = "0".repeat(64);
	const observed = await warnings.recordWarnings(() => launch(identity));
	expect(observed.error).toBeUndefined();
	expect(observed.warnings).toContainEqual({
		category: "RuntimeWarning",
		message: warnings
			.loadWarnings()
			.identity_version_changed.replace("{keys}", "navigator.userAgent"),
	});
});

it("warns for the config keys changed by a new browser version", async () => {
	const identity = await create();
	const before = launchConfig(await quietly(() => launch(identity)));
	const newerVersion = localBrowser
		.resolveVersion(BUNDLE_EXE)
		.split(".")
		.map((part) => String(Number(part) + 1))
		.join(".");
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(newerVersion);
	const observed = await warnings.recordWarnings(() => launch(identity));
	expect(observed.error).toBeUndefined();
	const after = launchConfig(observed.result!);
	const changes = Object.keys(identity.configDigest).filter(
		(key) => !isDeepStrictEqual(before[key], after[key]),
	);
	expect(before["navigator.userAgent"]).not.toBe(after["navigator.userAgent"]);
	expect(observed.warnings).toContainEqual({
		category: "RuntimeWarning",
		message: warnings
			.loadWarnings()
			.identity_version_changed.replace("{keys}", changes.sort().join(", ")),
	});
});

it("proceeds without an exit warning when the IP is unchanged", async () => {
	const identity = await create();
	await expect(utils.checkExit(identity)).resolves.toEqual({
		ip: DEFAULT_HOST.publicIp,
		country: DEFAULT_HOST.geolocation.region,
		timezone: DEFAULT_HOST.geolocation.timezone,
		verdict: "same",
	});
	const observed = await warnings.recordWarnings(() => launch(identity));
	expect(observed.error).toBeUndefined();
	expect(observed.warnings.map(({ message }) => message)).not.toContain(
		warnings.loadWarnings().identity_exit_ip_changed,
	);
});

it.each([
	[
		"country",
		new Locale("fr", "FR", "Latn"),
		DEFAULT_HOST.geolocation.timezone,
	],
	["timezone", new Locale("de", "DE", "Latn"), "Europe/Paris"],
] as const)("rejects a launch when just the exit's %s changes", async (_, locale, timezone) => {
	const identity = await create();
	const probe = vi.spyOn(deps, "hostGpu");
	const draw = vi.spyOn(deps, "generateFingerprint").mockClear();
	const readCpu = vi.spyOn(deps, "hostCpu");
	const addons = vi.spyOn(deps, "addDefaultAddons");
	vi.spyOn(deps, "getGeolocation").mockResolvedValue(
		new Geolocation(locale, 2.35, 48.85, timezone),
	);
	const to = { country: locale.region, timezone };
	await expect(utils.checkExit(identity)).resolves.toEqual({
		ip: identity.exit.ip,
		...to,
		verdict: "moved",
	});
	const { error } = await warnings.recordWarnings(() => launch(identity));
	expect(error).toBeInstanceOf(ExitMoved);
	expect(error).toMatchObject({
		from: { country: identity.exit.country, timezone: identity.exit.timezone },
		to,
	});
	expect(probe).not.toHaveBeenCalled();
	expect(draw).not.toHaveBeenCalled();
	expect(readCpu).not.toHaveBeenCalled();
	expect(addons).not.toHaveBeenCalled();
});

it.each([
	{ name: "IP lookup fails", ipError: new InvalidIP("fixture lookup failed") },
	{
		name: "GeoIP lookup fails",
		geoError: new Error("fixture database unavailable"),
	},
	{
		name: "IP absent from the database",
		geoError: new UnknownIPLocation("fixture IP missing"),
	},
	{
		name: "timezone absent from the database",
		geolocation: new Geolocation(paris.locale, 2.35, 48.85, "None"),
	},
	{
		name: "region absent from the database",
		geolocation: new Geolocation(new Locale("fr"), 2.35, 48.85, paris.timezone),
	},
])("fails every identity operation before drawing when $name", async ({
	ipError,
	geoError,
	geolocation,
}) => {
	const identity = await create();
	const probe = vi.spyOn(deps, "hostGpu");
	const draw = vi.spyOn(deps, "generateFingerprint").mockClear();
	const readCpu = vi.spyOn(deps, "hostCpu");
	const cachedIp = vi.spyOn(deps, "publicIp");
	const lookup = vi.spyOn(deps, "getGeolocation");
	if (ipError) vi.spyOn(deps, "freshPublicIp").mockRejectedValue(ipError);
	if (geoError) lookup.mockRejectedValue(geoError);
	if (geolocation) lookup.mockResolvedValue(geolocation);
	for (const operation of [
		() => create(),
		() => utils.checkExit(identity),
		() => launch(identity),
	]) {
		const { error } = await warnings.recordWarnings<unknown>(operation);
		if (ipError || geoError) expect(error).toBe(ipError ?? geoError);
		else expect(error).toBeInstanceOf(UnknownIPLocation);
	}
	expect(probe).not.toHaveBeenCalled();
	expect(draw).not.toHaveBeenCalled();
	expect(readCpu).not.toHaveBeenCalled();
	expect(cachedIp).not.toHaveBeenCalled();
	if (ipError) expect(lookup).not.toHaveBeenCalled();
});

it("reports only the changed host key and accepts its replacement digest", async () => {
	vi.spyOn(deps, "generateFingerprint").mockReturnValue({
		...record,
		allFonts: ["Arial", "Menlo"],
	});
	const readFonts = vi
		.spyOn(fontDeps, "readFamilies")
		.mockReturnValue('["Arial", "Menlo"]');
	const identity = await create();
	const key = "fonts";
	readFonts.mockReturnValue('["Arial"]');
	const { error } = await warnings.recordWarnings(() => launch(identity));
	expect(error).toBeInstanceOf(IdentityDrift);
	if (!(error instanceof IdentityDrift)) throw error;
	expect(error.keys).toEqual([key]);
	expect(error.message).toContain(key);
	expect(error.message).not.toMatch(/Arial|Menlo/);
	expect(error.digest[key]).toMatch(/^[a-f0-9]{64}$/);
	expect(error.digest[key]).not.toBe(identity.configDigest[key]);
	const options = await quietly(() =>
		launch({ ...identity, configDigest: error.digest }),
	);
	expect(launchConfig(options)[key]).toEqual(["Arial"]);
});

it("claims the drawn Mac's own cores and memory, whatever the host's", async () => {
	// fpgen's records mostly predate Chrome lifting deviceMemory's cap of 8.
	const pro =
		"ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)";
	vi.spyOn(deps, "generateFingerprint").mockReturnValue({
		...record,
		gpu: { ...record.gpu, renderer: pro },
		webgl: { ...record.webgl, renderer: pro },
		webgl2: { ...record.webgl2, renderer: pro },
		navigator: { ...record.navigator, hardwareConcurrency: 12 },
	});
	vi.spyOn(deps, "hostCpu").mockReturnValue({ cpuCount: 16 });
	const config = launchConfig(await launch(await create()));
	expect(config["navigator.hardwareConcurrency"]).toBe(12);
	expect(config["navigator.deviceMemory"]).toBe(16);
});

it.each<[string, LaunchOptions]>([
	["os", { os: "macos" }],
	["locale", { locale: "fr-FR" }],
	["geoip", { geoip: true }],
	["fingerprint", { fingerprint: record }],
	["fingerprint_preset", { fingerprint_preset: true }],
	["screen", { screen: { maxWidth: 1920 } }],
	["window", { window: [1100, 700] }],
	["webgl_config", { webgl_config: [record.gpu.vendor, M1] }],
	["cpu", { cpu: { arch: "arm" } }],
	["chrome_version", { chrome_version: 158 }],
	["passthrough", { passthrough: true }],
	["fonts", { fonts: ["Arial"] }],
	["custom_fonts_only", { custom_fonts_only: true }],
	["canvas_noise", { canvas_noise: true }],
	["humanize.seed", { humanize: { seed: 0 } }],
	["timezone", { config: { timezone: "Europe/Paris" } }],
	[
		"navigator.userAgent",
		{ config: { "navigator.userAgent": record.navigator.userAgent } },
	],
])("refuses the conflicting option %s before checking the exit", async (name, conflict) => {
	const identity = await create();
	const lookup = vi.spyOn(deps, "freshPublicIp");
	const { error } = await warnings.recordWarnings(() =>
		launch(identity, conflict),
	);
	expect(error).toBeInstanceOf(ValueError);
	expect(error).toHaveProperty("message", expect.stringContaining(name));
	expect(lookup).not.toHaveBeenCalled();
});

it("allows unseeded humanize and browser config without a custom fingerprint warning", async () => {
	const identity = await create();
	for (const humanize of [true, { mouse: raw() }] as const) {
		const observed = await warnings.recordWarnings(() =>
			launch(identity, {
				humanize,
				config: { certificates: ["AQID"], allowAddonNewtab: true },
			}),
		);
		expect(observed.error).toBeUndefined();
		expect(launchConfig(observed.result!)).toMatchObject({
			certificates: ["AQID"],
			allowAddonNewtab: true,
		});
		expect(observed.warnings).not.toContainEqual({
			category: "LeakWarning",
			message: expect.stringContaining(
				warnings.loadWarnings().custom_fingerprint,
			),
		});
	}
});

it("ignores identity options in the user's defaults file", async () => {
	const identity = await create();
	await withUserDefaults({ geoip: true, locale: "fr-FR" }, async () => {
		const options = await quietly(() => launch(identity));
		expect(options.args).toContain(`--lang=${identity.locale[0]}`);
		expect(launchConfig(options).timezone).toBe(identity.timezone);
	});
});

it("uses the saved humanize seed only when humanize is enabled", async () => {
	const identity = await create();
	const setting = { mouse: raw() };
	expect(utils.identityHumanize(true, identity)).toEqual({
		seed: identity.humanizeSeed,
	});
	expect(utils.identityHumanize(setting, identity)).toEqual({
		...setting,
		seed: identity.humanizeSeed,
	});
	expect(setting).not.toHaveProperty("seed");
	for (const disabled of [false, null, undefined] as const)
		expect(utils.identityHumanize(disabled, identity)).toBe(disabled);
	expect(utils.identityHumanize(setting)).toBe(setting);
	expect(utils.identityHumanize(true)).toBe(true);
});

it("passes the saved seed to humanize when launching a browser", async () => {
	const humanize = await import("../src/_humanize_playwright.js");
	const attach = vi.spyOn(humanize, "attach");
	const identity = await create();
	const { browser, launch: launchStub, type } = stubBrowserType();
	await quietly(() =>
		NewBrowser(type, {
			...base,
			identity,
			humanize: true,
			env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
		}),
	);
	expect(launchStub).toHaveBeenCalledTimes(1);
	expect(attach).toHaveBeenCalledWith(
		browser,
		{ seed: identity.humanizeSeed },
		identity.os,
		false,
	);
});

it.each([
	["direct", {}],
	["proxied", { proxy }],
] as const)("launchOptions refuses a %s saved identity before checking its exit", async (_, options) => {
	const identity = await create();
	const freshIp = vi.spyOn(deps, "freshPublicIp");
	const lookup = vi.spyOn(deps, "getGeolocation");
	const probe = vi.spyOn(deps, "hostGpu");
	const launchStub = vi
		.spyOn(chromium, "launch")
		.mockRejectedValue(new Error("unexpected browser launch"));
	const { error } = await warnings.recordWarnings(() =>
		utils.launchOptions({ ...base, identity, ...options }),
	);
	expect.soft(error).toBeInstanceOf(ValueError);
	if (error instanceof ValueError) {
		for (const entry of ["DCodeBrowser", "NewBrowser", "launchServer"])
			expect.soft(error.message).toContain(entry);
	}
	expect.soft(freshIp.mock.calls.length, "fresh IP lookups").toBe(0);
	expect.soft(lookup.mock.calls.length, "GeoIP lookups").toBe(0);
	expect.soft(probe).not.toHaveBeenCalled();
	expect(launchStub).not.toHaveBeenCalled();
});

it("requires callers to pass an identity directly to NewBrowser", async () => {
	const identity = await create();
	const { launch: launchStub, type } = stubBrowserType();
	const prepared = await warnings.recordWarnings(() =>
		utils.launchOptions({ ...base, identity }),
	);
	expect.soft(prepared.error).toBeInstanceOf(ValueError);
	const { error } = await warnings.recordWarnings(() =>
		NewBrowser(type, {
			from_options: { executablePath: BUNDLE_EXE },
			identity,
		}),
	);
	expect(error).toBeInstanceOf(ValueError);
	expect(launchStub).not.toHaveBeenCalled();
});

it("launchServer checks the saved identity's fresh exit before launching", async () => {
	const identity = await create({ proxy });
	const freshIp = vi.spyOn(deps, "freshPublicIp").mockResolvedValue(newIp);
	const server = {} as BrowserServer;
	const launchStub = vi
		.spyOn(chromium, "launchServer")
		.mockImplementation(async () => {
			expect(freshIp).toHaveBeenCalledTimes(1);
			return server;
		});
	await expect(
		quietly(() =>
			launchServer({
				...base,
				identity,
				proxy,
				env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
			}),
		),
	).resolves.toBe(server);
	expect(launchStub).toHaveBeenCalledTimes(1);
	expect(launchConfig(launchStub.mock.calls[0][0]!)["webrtc:ipv4"]).toBe(newIp);
});

it("checkExit refuses an unknown saved identity version before lookup", async () => {
	const identity = await create();
	const freshIp = vi.spyOn(deps, "freshPublicIp");
	const lookup = vi.spyOn(deps, "getGeolocation");
	const { error } = await warnings.recordWarnings(() =>
		utils.checkExit({ ...identity, version: 2 as SavedIdentity["version"] }),
	);
	expect.soft(error).toBeInstanceOf(ValueError);
	expect.soft(freshIp).not.toHaveBeenCalled();
	expect(lookup).not.toHaveBeenCalled();
});

it("uses the user's proxy and GeoIP defaults to create and check an identity", async () => {
	const geoip_db = "fixture-default.mmdb";
	vi.spyOn(deps, "environ").mockReturnValue({
		DCODEBROWSER_EXECUTABLE_PATH: BUNDLE_EXE,
	});
	const freshIp = vi.spyOn(deps, "freshPublicIp");
	const lookup = vi.spyOn(deps, "getGeolocation");
	await withUserDefaults(
		{ proxy: { server: proxy.server }, geoip_db },
		async () => {
			const identity = await quietly(() => utils.createIdentity());
			await utils.checkExit(identity);
		},
	);
	const parsedProxy = expect.objectContaining({ host: proxyHost, port: 8080 });
	expect.soft(freshIp.mock.calls).toEqual([
		[parsedProxy, undefined],
		[parsedProxy, 4],
	]);
	expect(lookup.mock.calls).toEqual([
		[DEFAULT_HOST.publicIp, geoip_db],
		[DEFAULT_HOST.publicIp, geoip_db],
	]);
});

it("uses the explicit GeoIP database for IPv4 and IPv6 at creation and replay", async () => {
	const geoip_db = "fixture-explicit.mmdb";
	const ipv6 = "2001:db8::2";
	vi.spyOn(deps, "publicIpv6").mockResolvedValue(ipv6);
	const lookup = vi.spyOn(deps, "getGeolocation");

	const expectLookups = (operation: string) => {
		expect
			.soft(
				new Set(lookup.mock.calls.map(([ip]) => ip)),
				`${operation} addresses looked up`,
			)
			.toEqual(new Set([DEFAULT_HOST.publicIp, ipv6]));
		expect
			.soft(
				lookup.mock.calls.filter(([, db]) => db !== geoip_db),
				`${operation} lookups with the wrong database`,
			)
			.toEqual([]);
	};

	const identity = await create({ geoip_db });
	expectLookups("creation");
	lookup.mockClear();
	await quietly(() => launch(identity, { geoip_db }));
	expectLookups("replay");
});

it("masks a farbling token in saved identity debug output", async () => {
	const identity = await create();
	const token = "0123456789abcdeffedcba9876543210";
	const print = vi.spyOn(deps, "print").mockImplementation(() => {});
	const options = await quietly(() =>
		launch(identity, {
			debug: true,
			config: { "canvas:farblingToken": token },
		}),
	);

	const output = print.mock.calls.flat().join("\n");
	expect(launchConfig(options)["canvas:farblingToken"]).toBe(token);
	expect(output).toContain("[DEBUG] Config:");
	expect
		.soft(output.includes(token), "debug output exposes the token")
		.toBe(false);
	expect(
		output.includes("'canvas:farblingToken': '***'"),
		"debug output masks the token",
	).toBe(true);
});

it("copies and masks config containing a farbling token", () => {
	const token = "0123456789abcdeffedcba9876543210";
	const config = { "canvas:farblingToken": token };
	const masked = utils.maskedConfig(config);

	expect.soft(masked).not.toBe(config);
	expect(masked).toEqual({ "canvas:farblingToken": "***" });
	expect(config["canvas:farblingToken"]).toBe(token);
});

it.each([
	["short", "bad"],
	["non-hex", "g".repeat(32)],
	["uppercase", "A".repeat(32)],
])("rejects a farbling token with %s input before launching a saved identity", async (_kind, token) => {
	const identity = await create();
	const { launch: launchStub, type } = stubBrowserType();
	const { error } = await warnings.recordWarnings(() =>
		NewBrowser(type, {
			...base,
			env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
			identity,
			config: { "canvas:farblingToken": token },
		}),
	);

	expect.soft(launchStub.mock.calls.length, "browser launch calls").toBe(0);
	expect(error).toBeInstanceOf(InvalidPropertyType);
	expect(error).toHaveProperty(
		"message",
		"Invalid canvas:farblingToken: it is 32 lowercase hex digits.",
	);
	expect((error as Error).message).not.toContain(token);
});

it("rejects invalid types in browser config alongside a saved identity", async () => {
	const identity = await create();
	const { error } = await warnings.recordWarnings(() =>
		launch(identity, { config: { allowAddonNewtab: "false" } }),
	);
	expect(error).toBeInstanceOf(InvalidPropertyType);
});

it("rejects an invalid saved humanize seed before launching", async () => {
	const identity = { ...(await create()), humanizeSeed: -1 };
	const { launch: launchStub, type } = stubBrowserType();
	const { error } = await warnings.recordWarnings(() =>
		NewBrowser(type, {
			...base,
			identity,
			humanize: true,
			env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
		}),
	);
	expect.soft(error).toBeInstanceOf(ValueError);
	expect(launchStub.mock.calls.length, "browser launch calls").toBe(0);
});

it("replays the saved display bounds in both launch modes", async () => {
	const display = { width: 1280, height: 800 };
	vi.spyOn(deps, "largestDisplay").mockReturnValue(display);
	const identity = await create();
	expect.soft(identity).toHaveProperty("display", display);
	for (const headless of [true, false]) {
		const options = await quietly(() => launch(identity, { headless }));
		expect
			.soft(
				launchConfig(options)["screen.width"],
				headless ? "headless" : "headed",
			)
			.toBeLessThanOrEqual(display.width);
	}
});

it("replays an identity after sorting its JSON object keys at every depth", async () => {
	const limits = { maxTextureDimension2D: 16384, maxBindGroups: 4 };
	vi.spyOn(deps, "generateFingerprint").mockImplementation(() => ({
		...structuredClone(record),
		gpuInfo: {
			unmaskedRenderer: M1,
			adapter: { default: { info: {}, limits: { ...limits } } },
		},
	}));
	const identity = await create();
	const sorted: SavedIdentity = JSON.parse(
		JSON.stringify(identity, (_, value) =>
			value && typeof value === "object" && !Array.isArray(value)
				? Object.fromEntries(
						Object.keys(value)
							.sort()
							.map((key) => [key, value[key]]),
					)
				: value,
		),
	);
	expect(
		Object.keys(sorted.fingerprint.gpuInfo.adapter.default.limits),
	).toEqual(Object.keys(limits).sort());
	expect(
		Object.keys(identity.fingerprint.gpuInfo.adapter.default.limits),
	).not.toEqual(Object.keys(limits).sort());
	const original = launchConfig(await quietly(() => launch(identity)));
	expect(original["webGpu:limits"]).toEqual(limits);
	const reordered = launchConfig(await quietly(() => launch(sorted)));
	expect(reordered).toEqual(original);
});

it("keeps the digest function internal to the launcher", () => {
	expect(utils).not.toHaveProperty("configDigest");
});

it("treats equivalent IPv6 spellings as the same exit without warning", async () => {
	const savedIp = "2001:DB8:0:0::1";
	const currentIp = "2001:db8::1";
	vi.spyOn(deps, "freshPublicIp")
		.mockResolvedValueOnce(savedIp)
		.mockResolvedValue(currentIp);
	const identity = await create();
	identity.exit.ip = savedIp;

	const current = await utils.checkExit(identity);
	expect.soft(current.verdict).toBe("same");
	const observed = await warnings.recordWarnings(() => launch(identity));
	expect(observed.error).toBeUndefined();
	expect(observed.warnings.map(({ message }) => message)).not.toContain(
		warnings.loadWarnings().identity_exit_ip_changed,
	);
});

it.each([
	"canvas_noise",
	"custom_fonts_only",
	"geoip",
] as const)("refuses an explicit false for %s alongside a saved identity", async (name) => {
	const identity = await create();
	const { error } = await warnings.recordWarnings(() =>
		launch(identity, { [name]: false }),
	);
	expect(error).toBeInstanceOf(ValueError);
	expect(error).toHaveProperty("message", expect.stringContaining(name));
});

it("attaches the fresh outcome to a browser and a persistent context", async () => {
	const identity = await create({ proxy });
	const freshIp = vi
		.spyOn(deps, "freshPublicIp")
		.mockResolvedValueOnce(identity.exit.ip)
		.mockResolvedValue(newIp);
	const options = {
		...base,
		identity,
		proxy,
		env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
	};
	const type = stubBrowserType();
	const browser = await quietly(() => NewBrowser(type.type, options));
	const persistent = await quietly(() =>
		NewBrowser(type.type, {
			...options,
			persistent_context: true,
		}),
	);
	const { country, timezone, ip } = identity.exit;
	const plainOutcome = utils.identityLaunchOf(browser);
	const persistentOutcome = utils.identityLaunchOf(persistent);
	expect(plainOutcome).toMatchObject({
		verdict: "same",
		exit: { ip, country, timezone },
	});
	expect(persistentOutcome).toMatchObject({
		verdict: "ip-changed",
		exit: { ip: newIp, country, timezone },
	});
	expect(plainOutcome?.digest).toBeUndefined();
	expect(persistentOutcome?.digest).toBeUndefined();
	expect(freshIp).toHaveBeenCalledTimes(2);
	expect(type.launch).toHaveBeenCalledTimes(1);
	expect(type.launchPersistentContext).toHaveBeenCalledTimes(1);
});

it("attaches the digest for the replayed browser version and reads each host fact once", async () => {
	vi.spyOn(deps, "generateFingerprint").mockReturnValue({
		...record,
		window: { ...record.window, screenY: 44 },
		allFonts: ["Arial"],
	});
	const readFonts = vi
		.spyOn(fontDeps, "readFamilies")
		.mockReturnValue('["Arial"]');
	const readIpv6 = vi.spyOn(deps, "publicIpv6");
	const identity = await create({ proxy: false });
	const browserVersion = localBrowser.resolveVersion(BUNDLE_EXE);
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(
		browserVersion
			.split(".")
			.map((part) => String(Number(part) + 1))
			.join("."),
	);
	const expected = await create({ proxy: false });
	expect(expected.configDigest).not.toEqual(identity.configDigest);
	readFonts.mockClear();
	readIpv6.mockClear();
	const freshIp = vi.spyOn(deps, "freshPublicIp");

	for (let count = 1; count <= 2; count++) {
		const { type } = stubBrowserType();
		const browser = await quietly(() =>
			NewBrowser(type, {
				...base,
				identity,
				proxy: false,
				env: { BREAKPAD_DUMP_LOCATION: tmpdir() },
			}),
		);
		expect(utils.identityLaunchOf(browser)?.digest).toEqual(
			expected.configDigest,
		);
		expect(readFonts).toHaveBeenCalledTimes(count);
		expect(readIpv6).toHaveBeenCalledTimes(count);
		expect(freshIp).toHaveBeenCalledTimes(count);
	}
});

it.each([
	["203.0.113.7", 4],
	["2001:db8::1", 6],
] as const)("checks and launches %s in its saved address family", async (ip, family) => {
	const fresh = vi.spyOn(deps, "freshPublicIp").mockResolvedValue(ip);
	const identity = await create({ proxy: false });
	expect(fresh).toHaveBeenLastCalledWith(undefined, undefined);
	await expect(utils.checkExit(identity, false)).resolves.toMatchObject({
		verdict: "same",
		ip,
	});
	await quietly(() => launch(identity, { proxy: false }));
	expect(fresh.mock.calls.slice(1)).toEqual([
		[undefined, family],
		[undefined, family],
	]);
});

it("uses direct connections for false and the configured default proxy for null", async () => {
	const fresh = vi.spyOn(deps, "freshPublicIp");
	const parsed = expect.objectContaining({ host: proxyHost, port: 8080 });
	await withUserDefaults({ proxy }, async () => {
		const direct = await create({ proxy: false });
		expect(fresh).toHaveBeenLastCalledWith(undefined, undefined);
		await utils.checkExit(direct, false);
		expect(fresh).toHaveBeenLastCalledWith(undefined, 4);
		const directOptions = await quietly(() => launch(direct, { proxy: false }));
		expect(fresh).toHaveBeenLastCalledWith(undefined, 4);
		expect(directOptions.proxy).toBeUndefined();
		expect(directOptions.args).toContain("--no-proxy-server");

		const proxied = await create({ proxy: null });
		expect(fresh).toHaveBeenLastCalledWith(parsed, undefined);
		await utils.checkExit(proxied, null);
		expect(fresh).toHaveBeenLastCalledWith(parsed, 4);
		const proxiedOptions = await quietly(() =>
			launch(proxied, { proxy: null as unknown as undefined }),
		);
		expect(fresh).toHaveBeenLastCalledWith(parsed, 4);
		expect(proxiedOptions.proxy).toEqual({ server: proxy.server });
		expect(proxiedOptions.args).not.toContain("--no-proxy-server");
	});
});
