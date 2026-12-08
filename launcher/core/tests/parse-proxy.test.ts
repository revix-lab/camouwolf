import { expect, it } from "vitest";
import { InvalidProxy, ValueError } from "../src/exceptions.js";
import {
	type ProxyConfig,
	parseProxy,
	proxyServer,
	shownProxy,
} from "../src/ip.js";
import { expectCredentialFree } from "./proxy-errors.js";

it.each([
	["proxy.example", "http", "proxy.example", 80],
	["bücher.example", "http", "xn--bcher-kva.example", 80],
	["proxy.example.", "http", "proxy.example.", 80],
	["proxy_name.example", "http", "proxy_name.example", 80],
	["[::ffff:127.0.0.1]", "http", "[::ffff:7f00:1]", 80],
	["HTTPS://Proxy.Example", "https", "proxy.example", 443],
	["SOCKS5H://Proxy.Example:1081", "socks5", "proxy.example", 1081],
	["socks5://127.0.0.1", "socks5", "127.0.0.1", 1080],
	["socks5://[0:0::1]:9050", "socks5", "[::1]", 9050],
	["http://127.1", "http", "127.0.0.1", 80],
	["http://proxy.example:8080/", "http", "proxy.example", 8080],
	["http://proxy.example:08080", "http", "proxy.example", 8080],
	["http://[::1]:8888/", "http", "[::1]", 8888],
	["proxy.example:65535", "http", "proxy.example", 65535],
])("canonicalizes %s", (server, scheme, host, port) => {
	const proxy = parseProxy({ server });
	expect(proxy).toEqual({ scheme, host, port, username: "", password: "" });
	expect(proxyServer(proxy)).toBe(`${scheme}://${host}:${port}`);
});

it("preserves separate credentials and bypass without putting them in the server", () => {
	const username = "fixture@user";
	const password = "fixture%23#pw";
	const bypass = ".example.test";
	const proxy = parseProxy({
		server: "proxy.example",
		username,
		password,
		bypass,
	});
	expect(proxy).toMatchObject({ username, password, bypass });
	expect(proxyServer(proxy)).toBe("http://proxy.example:80");
});

it.each([
	["path", { server: "http://proxy.example:8080/path" }],
	["query", { server: "http://proxy.example:8080?x=1" }],
	["empty query", { server: "http://proxy.example?" }],
	["fragment", { server: "http://proxy.example:8080#section" }],
	["empty fragment", { server: "http://proxy.example#" }],
	["SOCKS4", { server: "socks4://proxy.example:1080" }],
	["malformed SOCKS5 scheme", { server: "socks5:/x" }],
	["empty server", { server: "" }],
	["missing server", {}],
	["non-string server", { server: 123 }],
	["port zero", { server: "http://proxy.example:0" }],
	["out-of-range port", { server: "http://proxy.example:99999" }],
	["an HTTP rule", { server: "http=localhost:8080" }],
	["an HTTPS rule", { server: "https=localhost:8080" }],
	["a SOCKS rule", { server: "socks=localhost:8080" }],
	["multiple rules", { server: "http=a;https=b" }],
	["a direct fallback", { server: "http://127.0.0.1;direct" }],
	["a second endpoint", { server: "http://127.0.0.1,localhost:8080" }],
	["an encoded HTTP rule", { server: "http%3dlocalhost:8080" }],
	["an encoded HTTPS rule", { server: "https%3dlocalhost:8080" }],
	["an encoded SOCKS rule", { server: "socks%3dlocalhost:8080" }],
	["encoded multiple rules", { server: "http%3da%3bhttps%3db" }],
	["an encoded direct fallback", { server: "http://127.0.0.1%3bdirect" }],
	[
		"an encoded second endpoint",
		{ server: "http://127.0.0.1%2clocalhost:8080" },
	],
])("rejects a proxy with %s", (_, proxy) => {
	const username = "fixture-separate-user";
	const password = "fixture-separate-password";
	try {
		parseProxy({ ...proxy, username, password } as ProxyConfig);
	} catch (error) {
		expect(error).toBeInstanceOf(InvalidProxy);
		const server =
			"server" in proxy && typeof proxy.server === "string" ? proxy.server : "";
		expectCredentialFree(
			error as Error,
			username,
			password,
			...(server ? [server] : []),
		);
		return;
	}
	expect.unreachable("Invalid proxy was accepted");
});

it.each([
	[
		"a supported scheme",
		(userinfo: string) => `http://${userinfo}@proxy.example:8080`,
	],
	[
		"an invalid port",
		(userinfo: string) => `http://${userinfo}@proxy.example:99999`,
	],
	[
		"an unsupported scheme",
		(userinfo: string) => `socks4://${userinfo}@proxy.example:1080`,
	],
])("rejects inline credentials with %s without echoing them", (variant, server) => {
	const username = "fixture-inline-user";
	const password = "fixture-inline-password";
	try {
		parseProxy({ server: server(`${username}:${password}`) });
	} catch (error) {
		expect(error).toBeInstanceOf(InvalidProxy);
		if (variant === "a supported scheme") {
			expect((error as Error).message).toMatch(/username.*password/i);
		}
		expectCredentialFree(error as Error, username, password);
		return;
	}
	expect.unreachable("Inline credentials were accepted");
});

it("allows HTTP credentials longer than the SOCKS5 byte limit", () => {
	const password = "é".repeat(128);
	expect(parseProxy({ server: "proxy.example", password })).toMatchObject({
		username: "",
		password,
	});
});

it("accepts SOCKS5 credentials at the UTF-8 byte limit", () => {
	const value = `${"é".repeat(127)}x`;
	expect(
		parseProxy({
			server: "socks5://proxy.example",
			username: value,
			password: value,
		}),
	).toMatchObject({ username: value, password: value });
});

it.each([
	["missing username", { password: "p" }],
	["missing password", { username: "u" }],
	["oversized username", { username: "é".repeat(128), password: "p" }],
	["oversized password", { username: "u", password: "é".repeat(128) }],
])("rejects SOCKS5 credentials with %s", (_, credentials) => {
	expect(() =>
		parseProxy({
			server: "socks5://proxy.example",
			...credentials,
		}),
	).toThrow(ValueError);
});

it("shows only the supported proxy fields that do not hold passwords", () => {
	const proxy = {
		server: "http://fixture.invalid",
		username: "fixture-user",
		password: "fixture-password",
		bypass: "localhost",
		extra: "ignored fixture value",
	};
	expect(shownProxy(proxy)).toEqual({
		server: proxy.server,
		username: proxy.username,
		bypass: proxy.bypass,
	});
	expect(shownProxy(false)).toBe(false);
});
