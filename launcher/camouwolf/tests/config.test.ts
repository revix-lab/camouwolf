/**
 * The config contract: the schema, validation, and how it reaches the
 * browser. Twin of python/camouwolf/tests/test_config.py.
 */
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	InvalidPropertyType,
	KeyError,
	UnknownProperty,
} from "../src/exceptions.js";
import { LAUNCHER_ROOT } from "../../core/src/data.js";
import * as utils from "../src/utils.js";

const SCHEMA = path.join(LAUNCHER_ROOT, "../browser/settings/properties.json");
const TYPES = ["str", "int", "uint", "double", "bool", "array", "dict"];

function join(env: Record<string, string>): [string, string[]] {
	const keys = Object.keys(env)
		.filter((k) => k.startsWith("CAMOU_CONFIG_"))
		.sort((a, b) => Number(a.split("_")[2]) - Number(b.split("_")[2]));
	return [keys.map((k) => env[k]).join(""), keys];
}

describe("the schema", () => {
	it("is a list of typed properties without repeats", () => {
		const entries: Array<Record<string, string>> = JSON.parse(
			fs.readFileSync(SCHEMA, "utf-8"),
		);
		const names = entries.map((entry) => entry.property);
		expect(new Set(names).size).toBe(names.length);
		for (const entry of entries) {
			expect(TYPES).toContain(entry.type);
			for (const key of Object.keys(entry))
				expect(["property", "type", "carriedBy", "items"]).toContain(key);
		}
		// What the launcher carries itself is marked, so the browser's copy can
		// drop it.
		expect(
			entries
				.filter((entry) => entry.carriedBy === "launcher")
				.map((entry) => entry.property)
				.sort(),
		).toEqual(
			[
				"window.outerWidth",
				"window.outerHeight",
				"window.screenX",
				"window.screenY",
				"geolocation:latitude",
				"geolocation:longitude",
				"geolocation:accuracy",
			].sort(),
		);
	});
});

describe("validateConfig", () => {
	it("throws UnknownProperty for an unknown key", () => {
		expect(() =>
			utils.validateConfig({ "navigator.oscpu": "Linux x86_64" }),
		).toThrow(/navigator\.oscpu/);
		expect(() =>
			utils.validateConfig({ "navigator.oscpu": "Linux x86_64" }),
		).toThrow(UnknownProperty);
		expect(new UnknownProperty("x")).toBeInstanceOf(KeyError);
	});

	it.each([
		["navigator.userAgent", 5],
		["navigator.hardwareConcurrency", -1],
		["navigator.hardwareConcurrency", "8"],
		["navigator.hardwareConcurrency", true],
		["navigator.deviceMemory", "8"],
		["screen.width", 1920.5],
		["userAgentData.mobile", 0],
		["navigator.languages", "en-US"],
		["navigator.languages", ["en-US", 5]],
		["fonts", { Arial: true }],
		["systemColors", ["canvas"]],
		["systemColors", { canvas: "#ffffff" }],
		["webGl:parameters", { MAX_TEXTURE_SIZE: 16384 }],
		["webGl:parameters", { "3379": [16384] }],
		["webGl2:parameters", { "3386": [1, 2, 3, 4, 5] }],
		["webGl2:parameters", { "3386": [true, false] }],
	])("refuses %s = %j", (key, value) => {
		expect(() => utils.validateConfig({ [key]: value })).toThrow(
			InvalidPropertyType,
		);
	});

	it("passes values of the right type", () => {
		utils.validateConfig({
			"navigator.userAgent": "x",
			"navigator.hardwareConcurrency": 8,
			"navigator.deviceMemory": 0.5,
			"screen.availLeft": -1920,
			"userAgentData.mobile": false,
			"navigator.languages": ["en-US"],
			systemColors: { canvas: 0xffffff },
			"webGl:parameters": { "3379": 16384, "7936": "WebKit" },
			"webGl2:parameters": { "3386": [32767, 32767], "33902": [1, 1] },
			"connection.downlink": 1.5,
			timezone: "Europe/Berlin",
		});
	});
});

describe("the environment", () => {
	it("carries a small config in one variable", () => {
		const env = utils.configEnvVars({ "navigator.userAgent": "x" });
		expect(Object.keys(env)).toEqual(["CAMOU_CONFIG_1"]);
		expect(JSON.parse(env.CAMOU_CONFIG_1)).toEqual({
			"navigator.userAgent": "x",
		});
	});

	it.each([
		2047, 32767,
	])("splits a large config at %d and joins back", (chunkSize) => {
		const config = {
			fonts: Array.from({ length: 6000 }, (_, i) => `Font Family ${i}`),
			"navigator.userAgent": "é".repeat(50),
		};
		const env = utils.configEnvVars(config, chunkSize);
		const [blob, keys] = join(env);
		expect(keys.length).toBeGreaterThan(1);
		expect(keys).toEqual(keys.map((_, i) => `CAMOU_CONFIG_${i + 1}`));
		for (const key of keys)
			expect(Array.from(env[key]).length).toBeLessThanOrEqual(chunkSize);
		expect(JSON.parse(blob)).toEqual(config);
	});

	it("never splits a character outside the BMP", () => {
		// Python slices code points; a UTF-16 slice would cut a surrogate pair.
		const env = utils.configEnvVars({ fonts: ["\u{1F600}".repeat(40)] }, 7);
		for (const chunk of Object.values(env)) {
			expect(Array.from(chunk).length).toBeLessThanOrEqual(7);
			expect(chunk.isWellFormed()).toBe(true);
		}
		expect(JSON.parse(join(env)[0]).fonts[0]).toBe("\u{1F600}".repeat(40));
	});

	it("refuses a config JSON cannot carry", () => {
		expect(() => utils.configEnvVars({ fonts: [() => 1] })).toThrow(
			InvalidPropertyType,
		);
	});

	it("makes the timezone the process zone too", () => {
		expect(utils.getEnvVars({ timezone: "Europe/Berlin" }).TZ).toBe(
			"Europe/Berlin",
		);
		expect(utils.getEnvVars({})).not.toHaveProperty("TZ");
	});

	it("reads back the config a launch carries", () => {
		const env = utils.configEnvVars(
			{
				"navigator.userAgent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
			},
			10,
		);
		expect(utils.launchConfig({ env })["navigator.userAgent"]).toContain(
			"Macintosh",
		);
		expect(utils.launchOs({ env })).toBe("macos");
		expect(utils.launchConfig({ env: {} })).toEqual({});
	});
});

describe("launcher-only keys", () => {
	it("keys proxy credentials by the proxy's scheme and canonical host and port", () => {
		const key = utils.proxyCredentialsKey;
		expect(key("socks5://Proxy.Example:1081")).toBe("socks5://proxy.example:1081");
		expect(key("socks5://127.0.0.1")).toBe("socks5://127.0.0.1:1080");
		expect(key("socks5://[0:0::1]:9050")).toBe("socks5://[::1]:9050");
		expect(key("http://127.1")).toBe("http://127.0.0.1:80");
		expect(key("HTTPS://proxy.example")).toBe("https://proxy.example:443");
		expect(key("proxy.example")).toBe("http://proxy.example:80");
		// Playwright accepts these and hands Chromium the normalized endpoint.
		expect(key("http://proxy.example:8080/")).toBe("http://proxy.example:8080");
		expect(key("http://proxy.example:08080")).toBe("http://proxy.example:8080");
		expect(key("http://[::1]:8888/")).toBe("http://[::1]:8888");
		expect(key("http://proxy.example:8080/path")).toBe("http://proxy.example:8080");
		expect(key("http://u:p@proxy.example:8080")).toBe("http://proxy.example:8080");
		// One address spoken to over TLS and in plaintext is two proxies.
		expect(
			new Set(["https", "http", "socks5"].map((s) => key(`${s}://proxy.example:8443`)))
				.size,
		).toBe(3);
	});

	it.each([
		["http://proxy.example:8080", "http://proxy.example:8080"],
		["https://proxy.example", "https://proxy.example:443"],
		["proxy.example", "http://proxy.example:80"],
		["socks5://proxy.example:1081", "socks5://proxy.example:1081"],
	])("takes %s's credentials off the proxy Playwright sees", (server, key) => {
		const [proxy, credentials] = utils.splitProxyCredentials({
			server,
			username: "user",
			password: "pass",
		});
		expect(proxy).toEqual({ server });
		expect(credentials).toEqual({
			[key]: { username: "user", password: "pass" },
		});
		expect(
			utils.maskedConfig({ "proxy:credentials": credentials })[
				"proxy:credentials"
			],
		).toEqual({ [key]: { username: "***", password: "***" } });
	});

	it("keeps a password given without a username", () => {
		expect(
			utils.splitProxyCredentials({
				server: "http://proxy.example",
				username: "",
				password: "token",
			}),
		).toEqual([
			{ server: "http://proxy.example" },
			{ "http://proxy.example:80": { username: "", password: "token" } },
		]);
		expect(() =>
			utils.splitProxyCredentials({
				server: "socks5://proxy.example",
				password: "token",
			}),
		).toThrow("A SOCKS5 username is 1 to 255 bytes (RFC 1929)");
	});

	it("checks only a SOCKS5 credential's RFC 1929 length", () => {
		expect(() =>
			utils.splitProxyCredentials({
				server: "socks5://proxy.example",
				username: "u",
				password: "x".repeat(256),
			}),
		).toThrow("A SOCKS5 password is 1 to 255 bytes (RFC 1929)");
		expect(
			utils.splitProxyCredentials({
				server: "http://proxy.example",
				username: "u",
				password: "x".repeat(256),
			})[1],
		).toEqual({
			"http://proxy.example:80": { username: "u", password: "x".repeat(256) },
		});
	});

	it("reads certificatePaths into base64 DER certificates", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camouwolf-certs-"));
		const der = Buffer.from([0x30, 0x82, 0x01, 0x0a]);
		const body = der.toString("base64");
		fs.writeFileSync(path.join(dir, "a.der"), der);
		fs.writeFileSync(
			path.join(dir, "b.pem"),
			`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`,
		);
		const config: Record<string, any> = {
			certificatePaths: [path.join(dir, "a.der"), path.join(dir, "b.pem")],
		};
		utils.readCertificatePaths(config);
		expect(config).toEqual({ certificates: [body, body] });
	});
});
