/**
 * DCodeBrowser()/NewBrowser()/NewContext() against a fake Playwright browser
 * type: what is launched, and the defaults every context gets. Twin of
 * python/camouwolf/tests/test_contexts.py and the launch-path tests of
 * test_launch_options.py that the goldens cannot hold.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedProxy } from "../../core/src/ip.js";
import * as ip from "../../core/src/ip.js";
import { browserPidOf } from "../src/browser-process.js";
import { appleSiliconChip } from "../src/coherence.js";
import {
	IncoherentIdentity,
	InvalidIP,
	InvalidProxy,
	NonChromeFingerprint,
	NotImplementedError,
	UnknownIPLocation,
	ValueError,
} from "../src/exceptions.js";
import { fontDeps } from "../src/host-fonts.js";
import * as localBrowser from "../src/local-browser.js";
import { launchServer } from "../src/server.js";
import "./fpgen-setup.js";
import {
	fakePersistentBrowser,
	sleepingProcess,
} from "./browser-process-fixture.js";
import {
	BUNDLE_EXE,
	BUNDLE_VERSION,
	configOf,
	HOME,
	quietly,
	restoreDeps,
	stubHost,
	utils,
	warnings,
} from "./launch-host.js";

const { NewBrowser, NewContext } = await import("../src/sync_api.js");

const fakeBrowsers = new Set<FakeBrowser>();

class FakeBrowser extends EventEmitter {
	constructor() {
		super();
		fakeBrowsers.add(this);
	}
	closed = false;
	afterDisconnect?: () => void;
	calls: Array<[string, any]> = [];
	identities: any[] = [];
	/** What Target.setBrowserContextIdentity answers, when it fails. */
	identityError: Error | null = null;
	closedContexts = 0;
	contexts() {
		return [];
	}
	async newContext(options?: any) {
		this.calls.push(["newContext", options]);
		return {
			pages: () => [],
			on() {},
			close: async () => {
				this.closedContexts++;
			},
		};
	}
	/** Lists a context per newContext() and records the identities set. */
	async newBrowserCDPSession() {
		return {
			send: async (method: string, params?: any) => {
				if (method === "Target.getBrowserContexts") {
					return {
						browserContextIds: this.calls
							.filter(([name]) => name === "newContext")
							.map((_, i) => `ctx${i}`),
					};
				}
				expect(method).toBe("Target.setBrowserContextIdentity");
				if (this.identityError) throw this.identityError;
				this.identities.push(params);
				return {};
			},
			detach: async () => undefined,
		};
	}
	async newPage(options?: any) {
		this.calls.push(["newPage", options]);
		return {};
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		fakeBrowsers.delete(this);
		this.emit("disconnected");
		this.afterDisconnect?.();
	}
}

class FakeBrowserType {
	launches: any[] = [];
	persistent: Array<[string, any]> = [];
	browser = new FakeBrowser();
	fail: Error | null = null;
	async launch(options: any) {
		if (this.fail) throw this.fail;
		this.launches.push(options);
		return this.browser;
	}
	async launchPersistentContext(userDataDir: string, options: any) {
		this.persistent.push([userDataDir, options]);
		return fakePersistentBrowser(userDataDir);
	}
}

it("attaches the PID of the persistent launch's process group leader", async () => {
	const profile = fs.mkdtempSync(
		path.join(os.tmpdir(), "dcodebrowser-ownership-"),
	);
	const fake = await fakePersistentBrowser(profile);
	const launcher = { launchPersistentContext: vi.fn().mockResolvedValue(fake) };
	try {
		const context = await NewBrowser(launcher as any, {
			...base(),
			persistent_context: true,
			user_data_dir: profile,
		});
		expect(browserPidOf(context)).toBe(fake.process.pid);
	} finally {
		await fake.close();
		fs.rmSync(profile, { recursive: true, force: true });
	}
});

it.each([
	"missing",
	"not a group leader",
] as const)("closes a persistent context when its browser lock is %s", async (reason) => {
	const profile = fs.mkdtempSync(
		path.join(os.tmpdir(), "dcodebrowser-ownership-"),
	);
	const child =
		reason === "not a group leader"
			? await sleepingProcess({ detached: false })
			: undefined;
	const close = vi.fn(async () => {});
	try {
		if (child)
			fs.symlinkSync(
				`${os.hostname()}-${child.pid}`,
				path.join(profile, "SingletonLock"),
			);
		const launcher = {
			launchPersistentContext: vi.fn().mockResolvedValue({ close, on() {} }),
		};
		await expect(
			NewBrowser(launcher as any, {
				...base(),
				persistent_context: true,
				user_data_dir: profile,
			}),
		).rejects.toThrow("not one this process launched");
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		await child?.close();
		fs.rmSync(profile, { recursive: true, force: true });
	}
});

const base = () => ({
	os: "macos",
	headless: true,
	executable_path: BUNDLE_EXE,
	exclude_addons: ["UBO" as const],
	env: { HOME },
});

beforeEach(() => {
	stubHost();
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	vi.spyOn(fontDeps, "readFamilies").mockReturnValue(
		'["Arial", "Helvetica Neue"]',
	);
});

afterEach(async () => {
	await Promise.all([...fakeBrowsers].map((browser) => browser.close()));
	restoreDeps();
	vi.restoreAllMocks();
});

describe("NewBrowser", () => {
	it("launches Chromium with the launch options", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, base());
		expect(browser).toBe(type.browser);
		const [launched] = type.launches;
		expect(launched.executablePath).toBe(BUNDLE_EXE);
		expect(launched.headless).toBe(true);
		expect(Object.keys(launched.env)).toContain("DCODEBROWSER_CONFIG_1");
		expect(launched).not.toHaveProperty("firefoxUserPrefs");
	});

	it("keeps an ephemeral launch's crash database private and removes it on close", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, base());
		try {
			const dir = type.launches[0].env.BREAKPAD_DUMP_LOCATION;
			expect(typeof dir).toBe("string");
			expect(fs.statSync(dir).mode & 0o077).toBe(0);
			fs.writeFileSync(path.join(dir, "test.dmp"), "");
			// Chromium can recreate the path after Playwright signals disconnected.
			type.browser.afterDisconnect = () =>
				fs.mkdirSync(dir, { recursive: true });
			await browser.close();
			expect(fs.existsSync(dir)).toBe(false);
		} finally {
			await browser.close();
		}
	});

	it("stores crash reports inside an explicit persistent profile", async () => {
		const type = new FakeBrowserType();
		const profile = fs.mkdtempSync(path.join(os.tmpdir(), "crashpad-test-"));
		try {
			const context = await NewBrowser(type as any, {
				...base(),
				persistent_context: true,
				user_data_dir: profile,
			});
			try {
				const [[, options]] = type.persistent;
				expect(options.env.BREAKPAD_DUMP_LOCATION).toBe(
					path.join(profile, "Crashpad"),
				);
			} finally {
				await context.close();
			}
		} finally {
			fs.rmSync(profile, { recursive: true, force: true });
		}
	});

	it("keeps inherited Crashpad env for callers of launchOptions only", async () => {
		const ambient = fs.mkdtempSync(path.join(os.tmpdir(), "ambient-crashpad-"));
		const type = new FakeBrowserType();
		vi.stubEnv("BREAKPAD_DUMP_LOCATION", ambient);
		vi.spyOn(utils.utilsDeps, "environ").mockImplementation(() => process.env);
		try {
			const options = {
				...base(),
				env: undefined,
				os: undefined,
				passthrough: true,
			};
			const prepared = await utils.launchOptions(options);
			expect(prepared.env.BREAKPAD_DUMP_LOCATION).toBe(ambient);
			const browser = await NewBrowser(type as any, { from_options: prepared });
			expect(type.launches[0].env.BREAKPAD_DUMP_LOCATION).not.toBe(ambient);
			await browser.close();
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(ambient, { recursive: true, force: true });
		}
	});

	it("uses a private Crashpad directory for launchServer and cleans it when the server closes", async () => {
		const server = Object.assign(new EventEmitter(), {
			async close() {
				this.emit("close");
			},
		});
		const launch = vi
			.spyOn(chromium, "launchServer")
			.mockResolvedValue(server as any);
		const launched = await launchServer(base());
		try {
			const dir = launch.mock.calls[0][0]?.env?.BREAKPAD_DUMP_LOCATION;
			expect(typeof dir).toBe("string");
			expect(fs.statSync(dir as string).mode & 0o077).toBe(0);
			server.emit("close");
			expect(fs.existsSync(dir as string)).toBe(false);
		} finally {
			await launched.close();
		}
	});

	it("rejects a symlinked Crashpad directory in a persistent profile", async () => {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "dcodebrowser-crashpad-links-"),
		);
		const profile = path.join(root, "profile");
		fs.mkdirSync(profile);
		const outside = path.join(root, "outside");
		fs.mkdirSync(outside);
		fs.symlinkSync(outside, path.join(profile, "Crashpad"));
		const type = new FakeBrowserType();
		try {
			await expect(
				NewBrowser(type as any, {
					...base(),
					persistent_context: true,
					user_data_dir: profile,
				}),
			).rejects.toThrow(/Crashpad.*symbolic link/);
			expect(type.persistent).toEqual([]);
			expect(fs.readdirSync(outside)).toEqual([]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("accepts the Playwright object as Python does", async () => {
		const type = new FakeBrowserType();
		await NewBrowser({ chromium: type } as any, base());
		expect(type.launches).toHaveLength(1);
	});

	it("keeps the caller's explicit crash directory in from_options", async () => {
		const type = new FakeBrowserType();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caller-crashpad-"));
		try {
			const options = await utils.launchOptions({
				...base(),
				env: { HOME, BREAKPAD_DUMP_LOCATION: dir },
			});
			const browser = await NewBrowser(type as any, { from_options: options });
			expect(type.launches).toEqual([options]);
			await browser.close();
			expect(fs.existsSync(dir)).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("gives every context the real window and the host's media features", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, base());
		await browser.newContext();
		await browser.newPage({ viewport: { width: 800, height: 600 } });
		await browser.newContext({ colorScheme: "dark" });
		const [[, first], [, second], [, third]] = type.browser.calls;
		expect(first).toEqual({ viewport: null, ...utils.STOCK_MEDIA_DEFAULTS });
		// A caller's viewport wins.
		expect(second.viewport).toEqual({ width: 800, height: 600 });
		expect(third.colorScheme).toBe("dark");
		expect(third.reducedMotion).toBeNull();
	});

	it("keeps proxy credentials off every context's proxy", async () => {
		const type = new FakeBrowserType();
		const proxy = {
			server: "http://proxy.example:8080",
			username: "user",
			password: "pass",
		};
		const browser = await NewBrowser(type as any, {
			...base(),
			proxy,
			i_know_what_im_doing: true,
		});
		await browser.newContext({
			proxy: { ...proxy, server: "Proxy.Example:08080/" },
		});
		await browser.newPage({ proxy: { server: "SOCKS5://Other.Example" } });
		await expect(
			browser.newContext({ proxy: { ...proxy, username: "other" } }),
		).rejects.toThrow("one account per proxy per launch");
		await expect(
			browser.newPage({
				proxy: { server: "http://other.example:3128", username: "u" },
			}),
		).rejects.toThrow("only for the launch's proxy");
		// The launch's address over TLS is another proxy, with no account here.
		await expect(
			browser.newContext({
				proxy: { ...proxy, server: "https://proxy.example:8080" },
			}),
		).rejects.toThrow("only for the launch's proxy");
		await expect(
			browser.newContext({
				proxy: { server: "http://proxy.example:8080", password: "other" },
			}),
		).rejects.toThrow("one account per proxy per launch");
		expect(type.browser.calls.map(([, options]) => options.proxy)).toEqual([
			{ server: "http://proxy.example:8080" },
			{ server: "socks5://other.example:1080" },
		]);
	});

	it("parses a page proxy once when Playwright delegates to newContext", async () => {
		const type = new FakeBrowserType();
		type.browser.newPage = (options) => type.browser.newContext(options);
		const browser = await NewBrowser(type as any, base());
		const parse = vi.spyOn(ip, "parseProxy");

		await browser.newPage({ proxy: { server: "Proxy.Example" } });

		expect(parse).toHaveBeenCalledTimes(1);
		expect(type.browser.calls[0][1].proxy).toEqual({
			server: "http://proxy.example:80",
		});
	});

	it("refuses an unsupported proxy scheme in Playwright context options", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, base());
		await expect(
			browser.newContext({ proxy: { server: "socks4://proxy.example:1080" } }),
		).rejects.toThrow(InvalidProxy);
		expect(type.browser.calls).toEqual([]);
	});

	it("gives every context the launch's geolocation without granting the permission", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, {
			...base(),
			geoip: "198.51.100.4",
		});
		await browser.newContext({ permissions: ["notifications"] });
		const [[, options]] = type.browser.calls;
		expect(options.geolocation).toEqual({
			latitude: 52.5244,
			longitude: 13.4105,
			accuracy: 25.5,
		});
		expect(options.permissions).toEqual(["notifications"]);
	});

	it("puts the defaults in a persistent context's launch", async () => {
		const type = new FakeBrowserType();
		const profile = fs.mkdtempSync(
			path.join(os.tmpdir(), "dcodebrowser-test-"),
		);
		try {
			const context = await NewBrowser(type as any, {
				...base(),
				persistent_context: true,
				user_data_dir: profile,
			});
			try {
				expect(type.launches).toEqual([]);
				const [[userDataDir, options]] = type.persistent;
				expect(userDataDir).toBe(profile);
				expect(options.viewport).toBeNull();
				expect(options.colorScheme).toBeNull();
				expect(options).not.toHaveProperty("user_data_dir");
			} finally {
				await context.close();
			}
		} finally {
			fs.rmSync(profile, { recursive: true, force: true });
		}
	});

	it("refuses user_data_dir without persistent_context, as Playwright-Python does", async () => {
		const type = new FakeBrowserType();
		await expect(
			NewBrowser(type as any, { ...base(), user_data_dir: "/profile" }),
		).rejects.toThrow(/unexpected keyword argument 'user_data_dir'/);
	});

	it("warns for a context option that changes the identity", async () => {
		const type = new FakeBrowserType();
		const browser = await NewBrowser(type as any, base());
		const { warnings: caught } = await warnings.recordWarnings(() =>
			browser.newContext({ userAgent: "x" }),
		);
		expect(caught.map((w) => w.category)).toEqual(["LeakWarning"]);
		expect(caught[0].message).toContain("userAgent= cannot be set per context");
	});

	it("warns that addons on a non-persistent launch will not run", async () => {
		const type = new FakeBrowserType();
		const addon = fs.mkdtempSync(path.join(os.tmpdir(), "dcodebrowser-addon-"));
		fs.writeFileSync(path.join(addon, "manifest.json"), "{}");
		const { warnings: caught } = await warnings.recordWarnings(() =>
			NewBrowser(type as any, { ...base(), addons: [addon] }),
		);
		expect(
			caught.some(
				(w) =>
					w.category === "RuntimeWarning" &&
					w.message.includes("persistent_context=True"),
			),
		).toBe(true);
		expect(
			type.launches[0].args.some((arg: string) =>
				arg.startsWith(`--load-extension=${addon}`),
			),
		).toBe(true);
	});
});

/** A browser launched with a Berlin identity. */
async function berlin(): Promise<FakeBrowser> {
	const type = new FakeBrowserType();
	vi.spyOn(warnings.LeakWarning, "warn").mockImplementation(() => {});
	await NewBrowser(type as any, {
		...base(),
		locale: "de-DE",
		config: { timezone: "Europe/Berlin" },
	});
	vi.restoreAllMocks();
	return type.browser;
}

const identityOf = (params: any) => JSON.parse(params.identity);

/** NewContext runs only where the browser takes a context identity. */
const onLinux = () => {
	utils.utilsDeps.osName = () => "lin";
};

describe("NewContext", () => {
	beforeEach(onLinux);

	it("is refused off Linux before a context is created", async () => {
		// A created context would start its HAR before the refusal, and closing
		// it would overwrite the caller's file with an empty one.
		const browser = await berlin();
		utils.utilsDeps.osName = () => "mac";
		await expect(
			NewContext(browser as any, { recordHar: { path: "run.har" } }),
		).rejects.toThrow("A context identity is supported only on Linux");
		expect(browser.calls).toEqual([]);
	});

	it.each([
		["userAgent", "x"],
		["screen", { width: 1, height: 1 }],
		["deviceScaleFactor", 2],
		["isMobile", true],
		["hasTouch", true],
	])("refuses %s, which its pages would contradict", async (option, value) => {
		const browser = await berlin();
		await expect(
			NewContext(browser as any, { [option]: value }),
		).rejects.toThrow(IncoherentIdentity);
		await expect(
			NewContext(browser as any, { [option]: value }),
		).rejects.toThrow(`${option}= cannot be set per context`);
		expect(browser.calls).toEqual([]);
	});

	it.each([
		"preset",
		"ff_version",
		"chrome_version",
	])("runs the browser's own build, so refuses %s", async (option) => {
		const error = await NewContext((await berlin()) as any, {
			[option]: "x",
		}).catch((e) => e);
		expect(error).toBeInstanceOf(NotImplementedError);
		expect(error.message).toContain(`NewContext(${option}=)`);
	});

	it("draws a machine of its own on the browser's screen", async () => {
		const browser = await berlin();
		const launch = utils.launchConfig(utils.launchOptionsOf(browser));
		// Each context's draws carry a voice of its own, so an identity copied
		// from the launch or another context shows. Comparing two draws would
		// not: pinned to the browser's screen, cores and GPU, fpgen may have one
		// machine to draw.
		const generate = utils.utilsDeps.generateFingerprint;
		const voices: string[] = [];
		utils.utilsDeps.generateFingerprint = ((options: any) => {
			const fingerprint = structuredClone(generate(options));
			const name = voices.at(-1);
			fingerprint.voices = [{ name, lang: "en-US", localService: true }];
			return fingerprint;
		}) as any;
		for (const each of ["Alex", "Samantha"]) {
			voices.push(each);
			await NewContext(browser as any);
		}

		const [first, second] = browser.identities;
		expect([first.browserContextId, second.browserContextId]).toEqual([
			"ctx0",
			"ctx1",
		]);
		const identities = [identityOf(first), identityOf(second)];
		expect(identities.map((i) => i.voices)).toEqual(
			voices.map((name) => [`${name}|en-US|${name}|1|0`]),
		);
		for (const identity of identities) {
			// One browser process has one window, screen and core count.
			for (const [key, value] of Object.entries(launch)) {
				if (
					key.startsWith("screen.") ||
					key.startsWith("window.") ||
					key === "navigator.hardwareConcurrency"
				)
					expect(identity[key]).toEqual(value);
			}
			// Unproxied, it leaves from the browser's address: the browser's place.
			expect(identity.timezone).toBe("Europe/Berlin");
			expect(identity).not.toHaveProperty("navigator.languages");
		}
		const languages = utils.launchLanguages(utils.launchOptionsOf(browser));
		expect(first.languages).toEqual(languages);
		expect(second.languages).toEqual(languages);
		expect(browser.calls[0][1].viewport).toBeNull();
	});

	it("takes a locale and timezone into its identity", async () => {
		const browser = await berlin();
		await NewContext(browser as any, {
			locale: "fr-FR",
			timezoneId: "Europe/Paris",
		});
		const [params] = browser.identities;
		expect(identityOf(params).timezone).toBe("Europe/Paris");
		expect(params.languages[0]).toBe("fr-FR");
		// Playwright's own emulation would answer in the page only, not its workers.
		expect(browser.calls[0][1]).not.toHaveProperty("locale");
		expect(browser.calls[0][1]).not.toHaveProperty("timezoneId");
	});

	it("keeps the browser's OS", async () => {
		const browser = await berlin();
		await expect(NewContext(browser as any, { os: "windows" })).rejects.toThrow(
			"launched as 'macos'",
		);
		expect(browser.calls).toEqual([]);
	});

	it("refuses localStorage it would write from a page", async () => {
		const browser = await berlin();
		const storageState = {
			cookies: [],
			origins: [{ origin: "https://example.com", localStorage: [] }],
		};
		await expect(NewContext(browser as any, { storageState })).rejects.toThrow(
			"localStorage",
		);
		expect(browser.calls).toEqual([]);
	});

	it("closes the context the browser refuses an identity", async () => {
		const browser = await berlin();
		browser.identityError = new Error(
			"Protocol error (Target.setBrowserContextIdentity): Not allowed",
		);
		await expect(NewContext(browser as any)).rejects.toThrow(
			browser.identityError.message,
		);
		expect(browser.closedContexts).toBe(1);
	});

	it("refuses to guess between two new contexts", () => {
		expect(() =>
			utils.createdContextId(
				{ browserContextIds: ["a"] },
				{ browserContextIds: ["a", "b", "c"] },
			),
		).toThrow("found 2");
	});

	it("needs a DCodeBrowser browser", async () => {
		await expect(NewContext(new FakeBrowser() as any)).rejects.toThrow(
			"NewBrowser",
		);
	});
});

describe("NewContext behind a proxy", () => {
	const proxy = { server: "http://203.0.113.5:1" };
	let lookedUp: Array<ParsedProxy | undefined>;
	beforeEach(() => {
		onLinux();
		lookedUp = [];
		utils.utilsDeps.geoipAllowed = () => undefined;
		utils.utilsDeps.publicIp = async (proxy) => {
			lookedUp.push(proxy);
			return "198.51.100.7";
		};
		utils.utilsDeps.getGeolocation = (async () => ({
			longitude: 139.7,
			latitude: 35.7,
			timezone: "Asia/Tokyo",
			asConfig: () => ({
				"geolocation:latitude": 35.7,
				"geolocation:longitude": 139.7,
				timezone: "Asia/Tokyo",
				"locale:language": "ja",
				"locale:region": "JP",
			}),
		})) as any;
	});

	it("is placed where the proxy exits", async () => {
		// Otherwise the context keeps the launch's place beside the proxy's IP.
		const browser = await berlin();
		await NewContext(browser as any, { proxy: { server: "203.0.113.5:01/" } });
		await NewContext(browser as any, { proxy, timezoneId: "Asia/Osaka" });
		expect(lookedUp).toEqual(
			Array(2).fill({
				scheme: "http",
				host: "203.0.113.5",
				port: 1,
				username: "",
				password: "",
			}),
		);
		const [tokyo, osaka] = browser.identities;
		for (const [params, timezone] of [
			[tokyo, "Asia/Tokyo"],
			[osaka, "Asia/Osaka"],
		]) {
			const identity = identityOf(params);
			expect(identity.timezone).toBe(timezone);
			expect(identity["webrtc:ipv4"]).toBe("198.51.100.7");
			expect(params.languages[0]).toBe("ja-JP");
		}
		for (const [, options] of browser.calls) {
			expect(options.proxy).toEqual(proxy);
			expect(options.geolocation).toEqual({ latitude: 35.7, longitude: 139.7 });
			expect(options.permissions).toBeUndefined();
		}
	});

	it("refuses credentials the browser cannot answer the context's proxy with", async () => {
		const browser = await berlin();
		await expect(
			NewContext(browser as any, {
				proxy: { ...proxy, username: "u", password: "p" },
			}),
		).rejects.toThrow("only for the launch's proxy");
		expect(browser.calls).toEqual([]);
	});

	it("refuses a password-only context account before the exit lookup", async () => {
		const browser = await berlin();
		const lookup = vi.fn(async (_proxy?: ParsedProxy) => {
			throw new InvalidIP("Failed to get IP address");
		});
		utils.utilsDeps.publicIp = lookup;
		const error = await NewContext(browser as any, {
			proxy: { ...proxy, password: "fixture-password" },
		}).catch((error) => error);

		expect([
			lookup.mock.calls.length,
			error.name,
			browser.calls.length,
		]).toEqual([0, "ValueError", 0]);
	});

	it("reads the context's proxy scheme as a launch's", async () => {
		const browser = await berlin();
		await NewContext(browser as any, {
			proxy: { server: "socks5h://203.0.113.5:1" },
		});
		expect(lookedUp).toEqual([
			{
				scheme: "socks5",
				host: "203.0.113.5",
				port: 1,
				username: "",
				password: "",
			},
		]);
		expect(browser.calls[0][1].proxy.server).toBe("socks5://203.0.113.5:1");
		await expect(
			NewContext(browser as any, {
				proxy: { server: "socks4://203.0.113.5:1" },
			}),
		).rejects.toThrow(InvalidProxy);
		expect(browser.calls).toHaveLength(1);
		expect(lookedUp).toHaveLength(1);
	});

	it("throws when the exit lookup fails", async () => {
		utils.utilsDeps.publicIp = (async () => {
			throw new InvalidIP("Failed to get IP address");
		}) as any;
		const browser = await berlin();
		await expect(NewContext(browser as any, { proxy })).rejects.toThrow(
			InvalidIP,
		);
		expect(browser.calls).toEqual([]);
	});
});

describe("launchOptions", () => {
	it("takes WebRTC off UDP only with block_webrtc", async () => {
		// A proxied context's UDP goes through the proxy already (0031); the
		// policy would leave a page no UDP at all, which a machine at the exit has.
		const policy = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
		const proxy = { server: "http://127.0.0.1:8080" };
		expect(
			(await utils.launchOptions({ ...base(), proxy })).args,
		).not.toContain(policy);
		expect((await utils.launchOptions(base())).args).not.toContain(policy);
		expect(
			(await utils.launchOptions({ ...base(), proxy, block_webrtc: true }))
				.args,
		).toContain(policy);
	});

	it("does not write to the caller's objects", async () => {
		const config = { timezone: "Europe/Berlin" };
		const args = ["--foo"];
		const env = { HOME: "/tmp" };
		await utils.launchOptions({
			...base(),
			config,
			args,
			env,
			i_know_what_im_doing: true,
		});
		expect([config, args, env]).toEqual([
			{ timezone: "Europe/Berlin" },
			["--foo"],
			{ HOME: "/tmp" },
		]);
	});

	it("takes the binary from DCODEBROWSER_EXECUTABLE_PATH", async () => {
		utils.utilsDeps.environ = () => ({
			DCODEBROWSER_EXECUTABLE_PATH: ` ${BUNDLE_EXE} `,
		});
		const { executable_path: _path, ...options } = base();
		const launch = await utils.launchOptions(options);
		expect(launch.executablePath).toBe(BUNDLE_EXE);
	});

	it("always sends the voices, so the host's never show", async () => {
		// Patch 0012 shows the host's voices when the key is absent: a record
		// without voices, and a caller's user agent (no draw), must still send it.
		const fingerprint = {
			...(await utils.drawFingerprint("macos", null, null, null)),
			voices: [],
		};
		const drawn = await quietly(() =>
			utils.launchOptions({ ...base(), os: undefined, fingerprint }),
		);
		expect(configOf(drawn).voices).toEqual([]);
		const ua =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
		const caller = await quietly(() =>
			utils.launchOptions({
				...base(),
				os: undefined,
				config: { "navigator.userAgent": ua },
			}),
		);
		expect(configOf(caller).voices).toEqual([]);
	});

	it("uses a passed fingerprint, and refuses one from another browser", async () => {
		// The launcher's own draw: a raw fpgen record may have a software GPU,
		// which a passed fingerprint is refused for.
		const fingerprint = await utils.drawFingerprint("macos", null, null, null);
		const launch = await quietly(() =>
			utils.launchOptions({ ...base(), os: undefined, fingerprint }),
		);
		const config = configOf(launch);
		expect(config["screen.width"]).toBeGreaterThan(0);
		expect(config["webGl:renderer"]).toBe(fingerprint.gpu.renderer);
		expect(utils.launchOs(launch)).toBe("macos");

		const firefox = {
			navigator: {
				userAgent:
					"Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
			},
		};
		const error = await utils
			.launchOptions({ ...base(), fingerprint: firefox })
			.catch((e) => e);
		expect(error).toBeInstanceOf(NonChromeFingerprint);
		expect(error.message).toContain("Firefox/140.0");
		await expect(
			utils.launchOptions({
				...base(),
				fingerprint,
				webgl_config: ["a", "b"],
			}),
		).rejects.toThrow(/cannot be combined with `fingerprint`/);
	});

	it("claims the host's GPU on the host's OS and does not farble", async () => {
		const gpu = utils.utilsDeps.chromeGpus("macos")[0];
		utils.utilsDeps.hostGpu = async () => gpu;
		const { result, warnings: caught } = await warnings.recordWarnings(() =>
			utils.launchOptions(base()),
		);
		const config = configOf(result as any);
		expect([config["webGl:vendor"], config["webGl:renderer"]]).toEqual(gpu);
		expect(config).not.toHaveProperty("canvas:farblingToken");
		expect(caught.filter((w) => w.message.includes("farbled"))).toEqual([]);

		const { identity } = await utils.contextIdentity(result as any, {
			locale: "en-US",
		});
		expect([identity["webGl:vendor"], identity["webGl:renderer"]]).toEqual(gpu);
		expect(identity).not.toHaveProperty("canvas:farblingToken");
		// Another Mac whose chip ships the browser's cores.
		const other = utils.utilsDeps
			.chromeGpus("macos")
			.find(
				([v, r]) =>
					(v !== gpu[0] || r !== gpu[1]) &&
					appleSiliconChip(r)?.cores.includes(
						config["navigator.hardwareConcurrency"],
					),
			) as [string, string];
		const claimed = (
			await utils.contextIdentity(result as any, {
				locale: "en-US",
				webgl_config: other,
			})
		).identity;
		expect([claimed["webGl:vendor"], claimed["webGl:renderer"]]).toEqual(other);
		expect(claimed).not.toHaveProperty("canvas:farblingToken");
	});

	it("draws a context on a launch screen no recorded machine has", async () => {
		// A launch screen rescaled from a zoomed ratio is no record's.
		const launch = await quietly(() => utils.launchOptions(base()));
		const draw = utils.utilsDeps.generateFingerprint;
		utils.utilsDeps.generateFingerprint = (options: any) => {
			if (options.screen) throw new ValueError("impossible with constraint");
			return draw(options);
		};
		const { identity } = await utils.contextIdentity(launch as any, {
			locale: "en-US",
		});
		const launched = configOf(launch);
		for (const [key, value] of Object.entries(launched)) {
			if (key.startsWith("screen.") || key.startsWith("window."))
				expect(identity[key]).toEqual(value);
		}
	});

	it("draws an unfarbled browser's context when no machine has its GPU beside its screen", async () => {
		// Each core count a 10-core host allows ships in several chips.
		utils.utilsDeps.hostCpu = () => ({ cpuCount: 10 });
		const launch = await quietly(() => utils.launchOptions(base()));
		const config = configOf(launch);
		const other = utils.utilsDeps
			.chromeGpus("macos")
			.find(
				([v, r]) =>
					(v !== config["webGl:vendor"] || r !== config["webGl:renderer"]) &&
					appleSiliconChip(r)?.cores.includes(
						config["navigator.hardwareConcurrency"],
					),
			) as [string, string];
		const draw = utils.utilsDeps.generateFingerprint;
		utils.utilsDeps.generateFingerprint = (options: any) => {
			if (!options.gpu({ vendor: other[0], renderer: other[1] }))
				throw new ValueError("impossible with constraint");
			return draw(options);
		};
		const { identity } = await utils.contextIdentity(launch as any, {
			locale: "en-US",
		});
		expect(identity).not.toHaveProperty("canvas:farblingToken");
	});

	it("canvas_noise forces farbling either way without a probe", async () => {
		utils.utilsDeps.hostGpu = async () => {
			throw new Error("probed the host GPU");
		};
		for (const canvas_noise of [true, false]) {
			const config = configOf(
				await quietly(() => utils.launchOptions({ ...base(), canvas_noise })),
			);
			expect("canvas:farblingToken" in config).toBe(canvas_noise);
		}
	});

	it("gives each context of a farbled browser its own token", async () => {
		let drawn = 0;
		utils.utilsDeps.farblingToken = () => String(drawn++).padStart(32, "0");
		const launch = await quietly(() =>
			utils.launchOptions({ ...base(), canvas_noise: true }),
		);
		const tokens = new Set<string>();
		for (let i = 0; i < 2; i++) {
			const { identity } = await quietly(() =>
				utils.contextIdentity(launch, { locale: "en-US" }),
			);
			tokens.add(identity["canvas:farblingToken"]);
		}
		expect(tokens.size).toBe(2);
		expect(tokens.has(configOf(launch)["canvas:farblingToken"])).toBe(false);
	});

	it("writes chromium_prefs into the profile", async () => {
		const profile = fs.mkdtempSync(
			path.join(os.tmpdir(), "dcodebrowser-prefs-"),
		);
		fs.mkdirSync(path.join(profile, "Default"));
		fs.writeFileSync(
			path.join(profile, "Default", "Preferences"),
			JSON.stringify({ profile: { name: "kept" }, other: 1 }),
		);
		const launch = await utils.launchOptions({
			...base(),
			user_data_dir: profile,
			chromium_prefs: {
				credentials_enable_service: false,
				"profile.default_content_setting_values.notifications": 2,
			},
		});
		expect(launch.user_data_dir).toBe(profile);
		expect(
			JSON.parse(
				fs.readFileSync(path.join(profile, "Default", "Preferences"), "utf-8"),
			),
		).toEqual({
			profile: {
				name: "kept",
				default_content_setting_values: { notifications: 2 },
			},
			other: 1,
			credentials_enable_service: false,
		});
	});
});

describe("geoip without a proxy", () => {
	const BERLIN = { timezone: "Europe/Berlin", "locale:region": "DE" };
	const AMSTERDAM = { timezone: "Europe/Amsterdam", "locale:region": "NL" };
	let places: Record<string, Record<string, string>>;
	let ipv6: string | null;
	beforeEach(() => {
		places = { "203.0.113.5": BERLIN };
		ipv6 = null;
		utils.utilsDeps.geoipAllowed = () => undefined;
		utils.utilsDeps.publicIpv6 = async () => ipv6;
		utils.utilsDeps.getGeolocation = (async (ip: string) => {
			if (!(ip in places)) throw new UnknownIPLocation(ip);
			return {
				latitude: 52.5,
				longitude: 13.4,
				asConfig: () => ({ ...places[ip] }),
			};
		}) as any;
	});
	const launch = async (extra: Record<string, unknown> = {}) =>
		configOf(
			await utils.launchOptions({ ...base(), geoip: "203.0.113.5", ...extra }),
		);

	it("is an IPv4-only network on a host without IPv6", async () => {
		expect((await launch())["network:ipv4Only"]).toBe(true);
	});

	it("keeps IPv6 that geolocates with the identity", async () => {
		ipv6 = "2001:db8::5";
		places[ipv6] = BERLIN;
		expect(await launch()).not.toHaveProperty("network:ipv4Only");
	});

	it("turns off IPv6 that geolocates elsewhere, and warns", async () => {
		// An IPv4-only VPN: sites with an IPv6 address would see the host's own.
		ipv6 = "2001:db8::5";
		places[ipv6] = AMSTERDAM;
		const warn = vi.spyOn(warnings.LeakWarning, "warn");
		expect((await launch())["network:ipv4Only"]).toBe(true);
		expect(warn).toHaveBeenCalledWith(
			warnings.loadWarnings().ipv6_elsewhere,
			false,
		);
	});

	it("leaves IPv6 alone behind a proxy", async () => {
		utils.utilsDeps.publicIpv6 = async () => {
			throw new Error("looked up the host IPv6 behind a proxy");
		};
		vi.spyOn(warnings.LeakWarning, "warn").mockImplementation(() => {});
		const config = await launch({ proxy: { server: "http://203.0.113.9:1" } });
		expect(config).not.toHaveProperty("network:ipv4Only");
	});

	it("gives WebRTC the exit's address behind a proxy", async () => {
		// A machine at the exit: its one adapter has the exit's address (0031).
		const proxy = { server: "socks5://203.0.113.9:1" };
		vi.spyOn(warnings.LeakWarning, "warn").mockImplementation(() => {});
		expect((await launch({ proxy }))["webrtc:ipv4"]).toBe("203.0.113.5");
		expect(await launch()).not.toHaveProperty("webrtc:ipv4");
		expect(await launch({ proxy, block_webrtc: true })).not.toHaveProperty(
			"webrtc:ipv4",
		);
	});
});

describe("drawFingerprint", () => {
	/** fpgen's draws, in turn: a Mac with `chip` and `cores`. */
	async function drawsOf(...macs: [string, number][]): Promise<void> {
		const real = await utils.drawFingerprint("macos", null, null, null);
		const draws = macs.map(([chip, cores]) => {
			const renderer = `ANGLE (Apple, ANGLE Metal Renderer: ${chip}, Unspecified Version)`;
			return {
				...real,
				gpu: { ...real.gpu, renderer },
				webgl: { ...real.webgl, renderer },
				webgl2: { ...real.webgl2, renderer },
				navigator: { ...real.navigator, hardwareConcurrency: cores },
			};
		});
		utils.utilsDeps.generateFingerprint = (() => draws.shift()) as any;
	}
	const drawnMac = (fingerprint: Record<string, any>) => [
		appleSiliconChip(fingerprint.gpu.renderer)?.name,
		fingerprint.navigator.hardwareConcurrency,
	];

	it("draws a Mac that Apple made", async () => {
		await drawsOf(["Apple M2", 5], ["Apple M2", 10], ["Apple M2", 8]);
		const drawn = await utils.drawFingerprint("macos", null, null, null);
		expect(drawnMac(drawn)).toEqual(["Apple M2", 8]);
	});

	it("draws a Mac with no more cores than the host", async () => {
		// A page can time the host's parallelism.
		utils.utilsDeps.hostCpu = () => ({ cpuCount: 12 });
		await drawsOf(["Apple M4 Max", 16], ["Apple M4 Pro", 14], ["Apple M4", 10]);
		const drawn = await utils.drawFingerprint("macos", null, null, null);
		expect(drawnMac(drawn)).toEqual(["Apple M4", 10]);
	});

	it("draws a context a chip that ships its browser's cores", async () => {
		// The context reports the browser's 8, which an M4 Pro never ships and
		// an M4 does, whatever core count its record has.
		await drawsOf(["Apple M4 Pro", 12], ["Apple M4", 10]);
		const drawn = await utils.drawFingerprint(
			"macos",
			null,
			null,
			null,
			undefined,
			null,
			null,
			8,
		);
		expect(drawnMac(drawn)).toEqual(["Apple M4", 10]);
	});

	it("draws a GPU with its own WebGL readout", async () => {
		// Without one the identity has no device limits for its renderer, and
		// the page reads the host's.
		const real = await utils.drawFingerprint("macos", null, null, null);
		const draws = [{ ...real, webgl2: "unsupported" }, real];
		utils.utilsDeps.generateFingerprint = (() => draws.shift()) as any;
		expect(await utils.drawFingerprint("macos", null, null, null)).toBe(real);
	});

	it("draws no machine whose WebGL was not recorded", async () => {
		// fpgen keeps devices whose WebGL collection failed; an identity drawn
		// from one would claim a GPU with no limits behind it.
		const real = await utils.drawFingerprint("macos", null, null, null);
		const failed = {
			...real,
			webgl: "Failed Collecting: TypeError",
			webgl2: "Failed Collecting: TypeError",
		};
		const draws = [failed, real];
		utils.utilsDeps.generateFingerprint = (() => draws.shift()) as any;
		expect(await utils.drawFingerprint("macos", null, null, null)).toBe(real);
	});

	it("draws a machine in the identity's language", async () => {
		// A machine's voices and fonts follow the language its OS was installed in.
		const real = await utils.drawFingerprint("macos", null, null, null);
		const asked: unknown[] = [];
		utils.utilsDeps.generateFingerprint = ((conditions: any) => {
			asked.push(conditions.languages);
			return real;
		}) as any;
		await utils.launchOptions({ ...base(), os: "macos", locale: "de-DE" });
		const speaks = asked[0] as (value: unknown) => boolean;
		expect(speaks(["de-de", "de"])).toBe(true);
		expect(speaks(["en-us", "de"])).toBe(false);
	});

	it("draws another machine for a language fpgen never recorded", async () => {
		const real = await utils.drawFingerprint("macos", null, null, null);
		utils.utilsDeps.generateFingerprint = ((conditions: any) => {
			// fpgen's sampler, on a pairing it never recorded
			if ("languages" in conditions) throw new TypeError("length");
			return real;
		}) as any;
		expect(
			await utils.drawFingerprint("macos", null, null, null, "ja-JP"),
		).toBe(real);
	});
});

it.each([
	"TypeError",
	"fixture-secret-error-name",
])("preserves the attachment error and uses a fixed warning when close rejects with %s", async (name) => {
	const profile = fs.mkdtempSync(
		path.join(os.tmpdir(), "dcodebrowser-ownership-"),
	);
	const password = "fixture-secret-error-name";
	const close = vi
		.fn()
		.mockRejectedValue(
			Object.assign(new Error("fixture close failed"), { name }),
		);
	const launcher = {
		launchPersistentContext: vi.fn().mockResolvedValue({ close, on() {} }),
	};
	const warn = vi
		.spyOn(process, "emitWarning")
		.mockImplementation(() => undefined);
	try {
		await expect
			.soft(
				NewBrowser(launcher as any, {
					...base(),
					proxy: { server: "http://fixture.invalid", password },
					persistent_context: true,
					user_data_dir: profile,
				}),
			)
			.rejects.toThrow("not one this process launched");
		expect(close).toHaveBeenCalledTimes(1);
		expect
			.soft(warn)
			.toHaveBeenCalledWith(
				"Closing the browser after a failed launch failed.",
			);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(password);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(
			"fixture close failed",
		);
	} finally {
		fs.rmSync(profile, { recursive: true, force: true });
	}
});
