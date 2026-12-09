/**
 * The launcher owns the network exit: no proxy means a direct browser, as the
 * geoip lookup is, and a proxy's scheme is checked before anything uses it.
 */
import { chromium } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidProxy } from "../src/exceptions.js";
import { fontDeps } from "../src/host-fonts.js";
import "./fpgen-setup.js";
import {
	BUNDLE_EXE,
	configOf,
	HOME,
	quietly,
	restoreDeps,
	stubHost,
	utils,
} from "./launch-host.js";

const { NewBrowser } = await import("../src/sync_api.js");
const { launchServer } = await import("../src/server.js");

const DIRECT = "--no-proxy-server";
const PROXY = { server: "http://proxy.example:8080" };
const base = () => ({
	headless: true,
	executable_path: BUNDLE_EXE,
	exclude_addons: ["UBO" as const],
	env: { HOME },
	i_know_what_im_doing: true,
});

beforeEach(() => {
	stubHost();
	vi.spyOn(fontDeps, "readFamilies").mockReturnValue(
		'["Arial", "Helvetica Neue"]',
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	restoreDeps();
});

const handle = () => ({ on() {}, pages: () => [], async close() {} });

/** The options each launch path hands Playwright. */
const PATHS: Record<string, (extra: object) => Promise<any>> = {
	async launch(extra) {
		let seen: any;
		await NewBrowser(
			{
				launch: async (options: any) => {
					seen = options;
					return handle();
				},
			} as any,
			{ ...base(), ...extra },
		);
		return seen;
	},
	async "persistent context"(extra) {
		let seen: any;
		await NewBrowser(
			{
				launchPersistentContext: async (_: string, options: any) => {
					seen = options;
					return handle();
				},
			} as any,
			{ ...base(), ...extra, persistent_context: true },
		);
		return seen;
	},
	async launchServer(extra) {
		const spy = vi
			.spyOn(chromium, "launchServer")
			.mockResolvedValue(handle() as any);
		await launchServer({ ...base(), ...extra });
		return spy.mock.calls[0][0];
	},
};

describe.each(Object.keys(PATHS))("%s", (name) => {
	it("is direct without a proxy", async () => {
		const options = await quietly(() => PATHS[name]({}));
		expect(options.args).toContain(DIRECT);
		expect(options.proxy).toBeUndefined();
	});

	it("leaves a proxied launch to its proxy", async () => {
		const options = await quietly(() => PATHS[name]({ proxy: PROXY }));
		expect(options.args).not.toContain(DIRECT);
		expect(options.proxy).toEqual(PROXY);
	});
});

it("is direct in passthrough without a proxy", async () => {
	const launch = await quietly(() =>
		utils.launchOptions({ ...base(), passthrough: true }),
	);
	expect(launch.args).toContain(DIRECT);
});

// base() sets i_know_what_im_doing, which drops other conflicting switches:
// dropping this one would turn a caller's proxy into a direct connection.
it("refuses a proxy switch even when told it is known", async () => {
	const error = await quietly(() =>
		utils.launchOptions({
			...base(),
			args: ["--proxy-pac-url=https://x.example/p?token=hunter2"],
		}),
	).catch((e) => e);
	expect(error.message).toContain("refuses '--proxy-pac-url'");
	expect(error.message).not.toContain("hunter2");
});

it("refuses to have Playwright strip the direct switch", async () => {
	await expect(
		quietly(() =>
			utils.launchOptions({ ...base(), ignoreDefaultArgs: [DIRECT] }),
		),
	).rejects.toThrow(DIRECT);
});

describe("proxy schemes", () => {
	const launch = (server: string, extra: object = {}) =>
		quietly(() =>
			utils.launchOptions({ ...base(), proxy: { server, ...extra } }),
		);

	it.each([
		["http://proxy.example:8080", "http://proxy.example:8080"],
		["https://proxy.example", "https://proxy.example:443"],
		["socks5://proxy.example:1080", "socks5://proxy.example:1080"],
		["socks5h://proxy.example:1080", "socks5://proxy.example:1080"],
		["SOCKS5H://proxy.example:1080", "socks5://proxy.example:1080"],
		["proxy.example:8080", "http://proxy.example:8080"],
		["[2001:db8::1]:8080", "http://[2001:db8::1]:8080"],
	])("hands Playwright %s as %s", async (server, expected) => {
		expect((await launch(server)).proxy.server).toBe(expected);
	});

	it("keeps socks5h credentials from Playwright, as socks5's", async () => {
		const options = await launch("socks5h://proxy.example:1080", {
			username: "u",
			password: "p",
		});
		expect(options.proxy).toEqual({ server: "socks5://proxy.example:1080" });
		expect(configOf(options)["proxy:credentials"]).toEqual({
			"socks5://proxy.example:1080": { username: "u", password: "p" },
		});
	});

	it("uses the canonical endpoint and retains a password-only account", async () => {
		const publicIp = vi.spyOn(utils.utilsDeps, "publicIp");
		const options = await quietly(() =>
			utils.launchOptions({
				...base(),
				geoip: true,
				proxy: {
					server: "Proxy.Example",
					password: "fixture-password",
					bypass: ".example.test",
				},
			}),
		);
		expect(publicIp).toHaveBeenCalledExactlyOnceWith({
			scheme: "http",
			host: "proxy.example",
			port: 80,
			username: "",
			password: "fixture-password",
			bypass: ".example.test",
		});
		expect(options.proxy).toEqual({
			server: "http://proxy.example:80",
			bypass: ".example.test",
		});
		const config = configOf(options);
		expect(config["proxy:credentials"]).toEqual({
			"http://proxy.example:80": { username: "", password: "fixture-password" },
		});
		expect(utils.maskedConfig(config)["proxy:credentials"]).toEqual({
			"proxy 1": { username: "***", password: "***" },
		});
	});

	it.each([
		"socks4://proxy.example:1080",
		"socks://proxy.example:1080",
		"ftp://proxy.example:21",
		"socks5:proxy.example:1080",
		"socks5:/proxy.example:1080",
		"socks5:///proxy.example:1080",
		"http://proxy.example:99999",
		"",
	])("refuses '%s'", async (server) => {
		await expect(launch(server)).rejects.toThrow(InvalidProxy);
	});

	it("does not repeat a refused proxy's password", async () => {
		const error = await launch("socks4://user:hunter2@proxy.example:1").catch(
			(e) => e,
		);
		expect(error).toBeInstanceOf(InvalidProxy);
		expect(error.message).not.toContain("hunter2");
	});
});

it("masks the proxy endpoint and account in printed launch debug output", async () => {
	const output = vi
		.spyOn(utils.utilsDeps, "print")
		.mockImplementation(() => {});
	await utils.launchOptions({
		...base(),
		debug: true,
		proxy: {
			server: "https://Proxy.MyCorp.Invalid:8443",
			username: "proxy-fixture-username",
			password: "proxy-fixture-password",
		},
	});
	const debug = output.mock.calls.flat().join("\n");
	expect.soft(debug).not.toMatch(/proxy\.mycorp\.invalid/i);
	expect(debug).not.toContain("proxy-fixture-username");
	expect(debug).not.toContain("proxy-fixture-password");
	expect(debug).toContain("proxy 1");
});
