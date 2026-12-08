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
import { freshPublicIP, parseProxy, PROXIED_IP_TIMEOUT_MS } from "../src/ip.js";

vi.mock("node:https", { spy: true });

type RequestByOptions = (
	options: https.RequestOptions,
	callback?: (response: IncomingMessage) => void,
) => ClientRequest;

it("uses the HTTPS proxy's certificate and SNI for CONNECT", async () => {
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
		const request = vi
			.mocked<RequestByOptions>(https.request)
			.mockImplementation((options, callback) =>
				actual.request({ ...options, ca: cert }, callback),
			);
		const seen = new Set<string>();
		const server = actual.createServer({ key: readFileSync(keyPath), cert });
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
