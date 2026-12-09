import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { expect, it, vi } from "vitest";
import { InvalidIP } from "../src/exceptions.js";
import { freshPublicIP, parseProxy, PROXIED_IP_TIMEOUT_MS } from "../src/ip.js";
import { expectCredentialFree } from "./proxy-errors.js";

vi.mock("node:https", { spy: true });
vi.mock("node:tls", { spy: true });

type RequestByOptions = (
	options: https.RequestOptions,
	callback?: (response: IncomingMessage) => void,
) => ClientRequest;

function localCertificate(directory: string, host: string) {
	const configPath = join(directory, "cert.cnf");
	const keyPath = join(directory, "key.pem");
	const certPath = join(directory, "cert.pem");
	writeFileSync(
		configPath,
		`[req]\ndistinguished_name = dn\n[dn]\n[leaf]\nsubjectAltName = DNS:${host}\n`,
	);
	execFileSync(
		"/usr/bin/openssl",
		[
			"req",
			"-new",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-x509",
			"-days",
			"1",
			"-subj",
			`/CN=${host}`,
			"-config",
			configPath,
			"-extensions",
			"leaf",
			"-keyout",
			keyPath,
			"-out",
			certPath,
		],
		{ stdio: "pipe", timeout: 10_000 },
	);
	return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

it("uses the HTTPS proxy's certificate and SNI for CONNECT", async () => {
	const directory = mkdtempSync(join(tmpdir(), "dcodebrowser-proxy-tls-"));
	try {
		const { key, cert } = localCertificate(directory, "localhost");
		const actual = await vi.importActual<typeof https>("node:https");
		const request = vi
			.mocked<RequestByOptions>(https.request)
			.mockImplementation((options, callback) =>
				actual.request({ ...options, ca: cert }, callback),
			);
		const seen = new Set<string>();
		const server = actual.createServer({ key, cert });
		server.on("connect", (request, socket) => {
			seen.add(
				`CONNECT ${request.headers.host} via ${(socket as tls.TLSSocket).servername}`,
			);
			socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
		});
		try {
			await once(server.listen(0, "localhost"), "listening");
			const { address, family, port } = server.address() as net.AddressInfo;
			const proxy = parseProxy({ server: `https://localhost:${port}` });
			await expect(freshPublicIP(proxy)).rejects.toThrow("407");
			expect(seen).toContain("CONNECT api.ipify.org:443 via localhost");
			const ipHost = family === "IPv6" ? `[${address}]` : address;
			await expect(
				freshPublicIP(parseProxy({ server: `https://${ipHost}:${port}` })),
			).rejects.toBeInstanceOf(InvalidIP);
		} finally {
			server.closeAllConnections();
			server.close();
			request.mockRestore();
		}
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

it.each([
	["HTTP CONNECT", "http"],
	["SOCKS5", "socks5"],
])("closes a stalled %s proxy transport on timeout", async (_, scheme) => {
	const sockets: net.Socket[] = [];
	const server = net.createServer((socket) => {
		sockets.push(socket);
		socket.once("data", () => vi.advanceTimersByTime(PROXIED_IP_TIMEOUT_MS));
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const { port } = server.address() as net.AddressInfo;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const proxy = parseProxy({ server: `${scheme}://127.0.0.1:${port}` });
		await expect(freshPublicIP(proxy)).rejects.toBeInstanceOf(InvalidIP);
		expect(sockets.length).toBeGreaterThan(0);
		vi.useRealTimers();
		await expect
			.poll(() => sockets.filter((socket) => !socket.destroyed).length)
			.toBe(0);
	} finally {
		vi.useRealTimers();
		for (const socket of sockets) socket.destroy();
		server.close();
	}
});

it("gets the public IP through authenticated SOCKS5 with a domain CONNECT", async () => {
	const host = "api.ipify.org";
	const exit = "203.0.113.7";
	const username = "socks-fixture-user";
	const password = "socks-fixture-password";
	const directory = mkdtempSync(join(tmpdir(), "dcodebrowser-socks-tls-"));
	const sockets = new Set<net.Socket>();
	try {
		const { key, cert } = localCertificate(directory, host);
		const actual = await vi.importActual<typeof tls>("node:tls");
		const tlsConnect = vi
			.mocked<(options: tls.ConnectionOptions) => tls.TLSSocket>(tls.connect)
			.mockImplementation((options) =>
				actual.connect({ ...options, ca: cert }),
			);
		const requests: string[] = [];
		const origin = https.createServer({ key, cert }, (request, response) => {
			requests.push(`${request.method} ${request.url}`);
			response.end(exit);
		});
		let tunnels = 0;
		const exchanges = [
			{ request: Buffer.from([5, 2, 0, 2]), reply: Buffer.from([5, 2]) },
			{
				request: Buffer.concat([
					Buffer.from([1, Buffer.byteLength(username)]),
					Buffer.from(username),
					Buffer.from([Buffer.byteLength(password)]),
					Buffer.from(password),
				]),
				reply: Buffer.from([1, 0]),
			},
			{
				request: Buffer.concat([
					Buffer.from([5, 1, 0, 3, Buffer.byteLength(host)]),
					Buffer.from(host),
					Buffer.from([0x01, 0xbb]),
				]),
				reply: Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]),
			},
		];
		const proxy = net.createServer((socket) => {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			let step = 0;
			let received = 0;
			const onData = (chunk: Buffer) => {
				const { request, reply } = exchanges[step];
				if (
					!chunk.equals(request.subarray(received, received + chunk.length))
				) {
					socket.resetAndDestroy();
					return;
				}
				received += chunk.length;
				if (received < request.length) return;
				step++;
				received = 0;
				if (step === exchanges.length) {
					tunnels++;
					socket.off("data", onData);
					const upstream = net.connect(
						(origin.address() as net.AddressInfo).port,
						"127.0.0.1",
					);
					socket.once("close", () => upstream.destroy());
					socket.on("error", () => upstream.destroy());
					upstream.on("error", () => socket.destroy());
					socket.pipe(upstream).pipe(socket);
				}
				socket.write(reply);
			};
			socket.on("data", onData);
		});
		try {
			await once(origin.listen(0, "127.0.0.1"), "listening");
			await once(proxy.listen(0, "127.0.0.1"), "listening");
			const { port } = proxy.address() as net.AddressInfo;
			const account = parseProxy({
				server: `socks5://127.0.0.1:${port}`,
				username,
				password,
			});
			await expect(freshPublicIP(account)).resolves.toBe(exit);
			expect(tunnels).toBe(1);
			expect(requests).toEqual(["GET /"]);
		} finally {
			for (const socket of sockets) socket.destroy();
			proxy.close();
			origin.closeAllConnections();
			origin.close();
			tlsConnect.mockRestore();
		}
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

it("omits the unreachable proxy's endpoint and credentials from InvalidIP", async () => {
	const closed = net.createServer();
	await once(closed.listen(0, "127.0.0.1"), "listening");
	const { port } = closed.address() as net.AddressInfo;
	await new Promise<void>((resolve, reject) =>
		closed.close((error) => (error ? reject(error) : resolve())),
	);
	const server = `127.0.0.1:${port}`;
	const username = "unreachable-fixture-user";
	const password = "unreachable-fixture-password";
	const error = await freshPublicIP(
		parseProxy({ server, username, password }),
	).catch((error) => error);
	expect(error).toBeInstanceOf(InvalidIP);
	expectCredentialFree(error, server, username, password);
});
