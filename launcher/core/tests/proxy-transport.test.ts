import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { expect, it, vi } from "vitest";
import { InvalidIP } from "../src/exceptions.js";
import {
	parseProxy,
	PROXIED_IP_TIMEOUT_MS,
	proxyExitGeo,
	publicIP,
} from "../src/ip.js";

vi.mock("node:https", { spy: true });

type RequestByOptions = (
	options: https.RequestOptions,
	callback?: (response: IncomingMessage) => void,
) => ClientRequest;

it("uses the HTTPS proxy's certificate and SNI for GET and CONNECT", async () => {
	const directory = mkdtempSync(join(tmpdir(), "camouwolf-proxy-tls-"));
	try {
		const configPath = join(directory, "cert.cnf");
		const keyPath = join(directory, "key.pem");
		const certPath = join(directory, "cert.pem");
		writeFileSync(
			configPath,
			"[req]\ndistinguished_name = dn\n[dn]\n[leaf]\nsubjectAltName = DNS:localhost\n",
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
				"/CN=localhost",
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
		const cert = readFileSync(certPath);
		const actual = await vi.importActual<typeof https>("node:https");
		const get = vi
			.mocked<RequestByOptions>(https.get)
			.mockImplementation((options, callback) =>
				actual.get({ ...options, ca: cert }, callback),
			);
		const request = vi
			.mocked<RequestByOptions>(https.request)
			.mockImplementation((options, callback) =>
				actual.request({ ...options, ca: cert }, callback),
			);
		const seen = new Set<string>();
		const server = actual.createServer(
			{ key: readFileSync(keyPath), cert },
			(request, response) => {
				const socket = request.socket as TLSSocket;
				seen.add(`GET ${request.headers.host} via ${socket.servername}`);
				response.end(
					JSON.stringify({
						status: "success",
						query: "203.0.113.7",
						timezone: "Europe/Paris",
						countryCode: "FR",
						lat: 48.8566,
						lon: 2.3522,
					}),
				);
			},
		);
		server.on("connect", (request, socket) => {
			seen.add(
				`CONNECT ${request.headers.host} via ${(socket as TLSSocket).servername}`,
			);
			socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
		});
		try {
			await once(server.listen(0, "localhost"), "listening");
			const { address, family, port } = server.address() as net.AddressInfo;
			const proxy = parseProxy({ server: `https://localhost:${port}` });
			const [geo, ip] = await Promise.allSettled([
				proxyExitGeo(proxy),
				publicIP(proxy),
			]);
			expect(seen).toContain("GET ip-api.com via localhost");
			expect(seen).toContain("CONNECT api.ipify.org:443 via localhost");
			expect(geo).toMatchObject({
				status: "fulfilled",
				value: { ip: "203.0.113.7" },
			});
			expect(ip).toMatchObject({
				status: "rejected",
				reason: { message: expect.stringContaining("407") },
			});
			const ipHost = family === "IPv6" ? `[${address}]` : address;
			await expect(
				proxyExitGeo(parseProxy({ server: `https://${ipHost}:${port}` })),
			).rejects.toBeInstanceOf(InvalidIP);
		} finally {
			server.closeAllConnections();
			server.close();
			get.mockRestore();
			request.mockRestore();
		}
	} finally {
		rmSync(directory, { force: true, recursive: true });
	}
});

it.each([
	["HTTP GET", "http", proxyExitGeo],
	["HTTP CONNECT", "http", publicIP],
	["SOCKS5", "socks5", proxyExitGeo],
])("closes a stalled %s proxy transport on timeout", async (_, scheme, lookup) => {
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
		await expect(lookup(proxy)).rejects.toBeInstanceOf(InvalidIP);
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
