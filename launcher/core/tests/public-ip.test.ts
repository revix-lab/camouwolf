/**
 * The public IP lookup through a proxy must leave through the proxy: Node
 * ignored the tunnelled socket and connected to the IP service itself, so
 * the lookup "through" a proxy answered with the host's own address.
 */
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { InvalidIP } from "../src/exceptions.js";
import { freshPublicIP, parseProxy, publicIP, publicIPv6 } from "../src/ip.js";
import { expectCredentialFree } from "./proxy-errors.js";

vi.mock("node:https", { spy: true });

it("fails with the proxy's tunnel rather than going around it", async () => {
	const targets: string[] = [];
	const server = net.createServer((socket) => {
		socket.once("data", (chunk) => {
			targets.push(chunk.toString().split(" ")[1]);
			// Grant the tunnel, then drop it before TLS can complete.
			socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
			socket.once("data", () => socket.destroy());
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as net.AddressInfo;
	try {
		await expect(
			publicIP(parseProxy({ server: `127.0.0.1:${port}` })),
		).rejects.toThrow(InvalidIP);
	} finally {
		server.close();
	}
	expect(targets[0]).toBe("api.ipify.org:443");
});

it("shares a pending IP lookup only for the same proxy account and bypasses it for a fresh lookup", async () => {
	const seen: (string | undefined)[] = [];
	const server = http.createServer();
	server.on("connect", (request, socket) => {
		const auth = request.headers["proxy-authorization"];
		seen.push(auth);
		socket.end(`HTTP/1.1 407 ${auth}\r\nConnection: close\r\n\r\n`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as net.AddressInfo;
	const username = "fixture-first-user";
	const other = "fixture-second-user";
	const password = "fixture-password";
	const config = { server: `127.0.0.1:${port}`, username, password };
	try {
		const first = publicIP(parseProxy(config));
		const repeated = publicIP(
			parseProxy({ ...config, server: `http://${config.server}/` }),
		);
		const second = publicIP(parseProxy({ ...config, username: other }));
		const fresh = freshPublicIP(parseProxy(config));
		const errors = await Promise.all(
			[first, repeated, second, fresh].map((lookup) =>
				lookup.catch((error) => error),
			),
		);
		expect(repeated).toBe(first);
		expect(second).not.toBe(first);
		const tokens = [username, other].map((user) =>
			Buffer.from(`${user}:${password}`).toString("base64"),
		);
		const [cachedAuth, otherAuth] = tokens.map((token) => `Basic ${token}`);
		expect(new Set(seen)).toEqual(new Set([cachedAuth, otherAuth]));
		expect(seen.filter((auth) => auth === cachedAuth)).toHaveLength(
			2 * seen.filter((auth) => auth === otherAuth).length,
		);
		for (const error of errors) {
			expect(error).toBeInstanceOf(InvalidIP);
			expect(error.message).toContain("407");
			expectCredentialFree(error, username, other, password, ...tokens);
		}
	} finally {
		server.close();
	}
});

type GetIp = (
	url: URL,
	options: https.RequestOptions,
	callback: (response: http.IncomingMessage) => void,
) => http.ClientRequest;

function stubIpResponse(answer: () => string) {
	return vi
		.mocked<GetIp>(https.get)
		.mockImplementation((_url, _options, callback) => {
			const response = Object.assign(Readable.from([Buffer.from(answer())]), {
				statusCode: 200,
			});
			queueMicrotask(() =>
				callback(response as unknown as http.IncomingMessage),
			);
			return new EventEmitter() as http.ClientRequest;
		});
}

it.each([
	[4, "2001:db8::1", "203.0.113.7"],
	[6, "203.0.113.7", "2001:db8::1"],
] as const)("ignores answers in the opposite family during IPv%s exit checks", async (family, wrong, right) => {
	const answer = vi.fn<() => string>().mockReturnValue(wrong);
	const get = stubIpResponse(answer);
	try {
		await expect(freshPublicIP(undefined, family)).rejects.toThrow(InvalidIP);
		expect(get.mock.calls.length).toBeGreaterThan(1);
		answer.mockReturnValueOnce(wrong).mockReturnValue(right);
		await expect(freshPublicIP(undefined, family)).resolves.toBe(right);
	} finally {
		get.mockRestore();
	}
});

it("reads public IPv6 again when the host's address changes", async () => {
	const answer = vi
		.fn<() => string>()
		.mockReturnValueOnce("2001:db8::1")
		.mockReturnValue("2001:db8::2");
	const get = stubIpResponse(answer);
	try {
		await expect(publicIPv6()).resolves.toBe("2001:db8::1");
		await expect(publicIPv6()).resolves.toBe("2001:db8::2");
		expect(get).toHaveBeenCalledTimes(2);
	} finally {
		get.mockRestore();
	}
});
