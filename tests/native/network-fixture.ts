import { execFileSync } from "node:child_process";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import {
	createServer as createHttpServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	request as httpRequest,
	type RequestListener,
	type Server,
} from "node:http";
import {
	createServer as createHttpsServer,
	type Server as HttpsServer,
} from "node:https";
import {
	connect,
	createServer,
	type AddressInfo,
	type Socket,
} from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

export const exitAddress = "203.0.113.9";
export const stunAddress = "198.51.100.1";
export const stunName = "stun.relay.test";
export const stunPort = 3478;
export const proxiedBody = "<!doctype html><title>through the proxy</title>";

const loopback = "127.0.0.1";
const cookie = 0x2112a442;
const ipv4 = (address: string) => Buffer.from(address.split(".").map(Number));

export class Stun {
	readonly requests: string[] = [];
	readonly answered = new Set<string>();

	constructor(private readonly mapped?: string) {}

	answer(request: Buffer, source: string, port: number) {
		if (
			request.length < 20 ||
			request.readUInt16BE(0) !== 1 ||
			request.readUInt32BE(4) !== cookie
		)
			return;
		const address = this.mapped ?? source;
		this.requests.push(source);
		this.answered.add(`${address}:${port}`);
		const response = Buffer.alloc(32);
		response.writeUInt16BE(0x0101, 0);
		response.writeUInt16BE(12, 2);
		response.writeUInt32BE(cookie, 4);
		request.copy(response, 8, 8, 20);
		response.writeUInt16BE(0x0020, 20);
		response.writeUInt16BE(8, 22);
		response[25] = 1;
		response.writeUInt16BE(port ^ (cookie >>> 16), 26);
		response.writeUInt32BE((ipv4(address).readUInt32BE() ^ cookie) >>> 0, 28);
		return response;
	}
}

function ownAddress(): string {
	// The system default route may be a VPN tunnel, which ICE does not use as a host candidate.
	const address = Object.entries(networkInterfaces())
		.filter(([name]) => /^en\d+$/.test(name))
		.sort(([left], [right]) => left.localeCompare(right))
		.flatMap(([, records]) => records ?? [])
		.find(
			({ family, internal, address }) =>
				family === "IPv4" && !internal && !address.startsWith("169.254."),
		);
	if (!address)
		throw new Error(
			"The direct WebRTC control needs an active macOS Ethernet or Wi-Fi IPv4 address",
		);
	return address.address;
}

export async function localStun() {
	const address = ownAddress();
	const stun = new Stun("198.51.100.20");
	const socket = createSocket("udp4");
	socket.on("message", (data, from) => {
		const response = stun.answer(data, from.address, from.port);
		if (response) socket.send(response, from.port, from.address);
	});
	socket.bind(0, address);
	await once(socket, "listening");
	return {
		stun,
		address,
		url: `stun:${address}:${socket.address().port}`,
		close: () => new Promise<void>((resolve) => socket.close(resolve)),
	};
}

class Reader {
	private buffer: Buffer = Buffer.alloc(0);
	private readonly chunks: AsyncIterator<Buffer>;

	constructor(socket: Socket) {
		this.chunks = socket[Symbol.asyncIterator]();
	}

	private async more() {
		const chunk = await this.chunks.next();
		if (chunk.done) return false;
		this.buffer = Buffer.concat([this.buffer, chunk.value]);
		return true;
	}

	async bytes(count: number) {
		while (this.buffer.length < count) {
			if (!(await this.more())) throw new Error("SOCKS connection ended");
		}
		const bytes = this.buffer.subarray(0, count);
		this.buffer = this.buffer.subarray(count);
		return bytes;
	}

	async headers() {
		while (!this.buffer.includes("\r\n\r\n")) {
			if (!(await this.more()))
				throw new Error("HTTP request ended before its headers");
		}
		return this.buffer.toString("utf8");
	}
}

type Credentials = { username: string; password: string };
const reply = (code: number, port = 0) => {
	const message = Buffer.from([5, code, 0, 1, ...ipv4(loopback), 0, 0]);
	message.writeUInt16BE(port, 8);
	return message;
};

export async function socksProxy(credentials?: Credentials) {
	const stun = new Stun();
	const connections = new Set<Socket>();
	const jobs = new Set<Promise<void>>();
	const destinations: [kind: number, host: string, port: number][] = [];
	const commands: number[] = [];
	const logins: Credentials[] = [];
	const failures: unknown[] = [];
	const server = createServer((socket) => {
		connections.add(socket);
		socket.once("close", () => connections.delete(socket));
		const task = serve(socket)
			.catch((error) => {
				if (!socket.destroyed) failures.push(error);
			})
			.finally(() => {
				jobs.delete(task);
				socket.destroy();
			});
		jobs.add(task);
	});

	async function serve(socket: Socket) {
		const reader = new Reader(socket);
		const [version, count] = await reader.bytes(2);
		if (version !== 5) throw new Error("Expected a SOCKS5 greeting");
		const methods = await reader.bytes(count);
		if (credentials) {
			if (!methods.includes(2)) {
				socket.end(Buffer.from([5, 255]));
				return;
			}
			socket.write(Buffer.from([5, 2]));
			const [authVersion, length] = await reader.bytes(2);
			if (authVersion !== 1)
				throw new Error("Expected RFC 1929 authentication");
			const username = (await reader.bytes(length)).toString("utf8");
			const password = (
				await reader.bytes((await reader.bytes(1))[0])
			).toString("utf8");
			logins.push({ username, password });
			if (
				username !== credentials.username ||
				password !== credentials.password
			) {
				socket.end(Buffer.from([1, 1]));
				return;
			}
			socket.write(Buffer.from([1, 0]));
		} else socket.write(Buffer.from([5, 0]));

		const [, command, , kind] = await reader.bytes(4);
		const addressLength =
			kind === 1 ? 4 : kind === 4 ? 16 : (await reader.bytes(1))[0];
		await reader.bytes(addressLength + 2);
		commands.push(command);
		if (command === 1) {
			socket.write(reply(0));
			const request = await reader.headers();
			if (!request.startsWith("GET ")) {
				socket.end();
				return;
			}
			socket.end(
				`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(proxiedBody)}\r\n\r\n${proxiedBody}`,
			);
			return;
		}
		if (command !== 3) {
			socket.end(reply(7));
			return;
		}

		const relay = createSocket("udp4");
		const exitPort = 39999 + commands.filter((value) => value === 3).length;
		relay.on("message", (message, from) =>
			handleRelay(relay, message, from, exitPort),
		);
		relay.bind(0, loopback);
		try {
			await once(relay, "listening");
			socket.write(reply(0, relay.address().port));
			for await (const _ of socket) {
				/* Association lives until the TCP socket closes. */
			}
		} finally {
			await new Promise<void>((resolve) => relay.close(resolve));
		}
	}

	function handleRelay(
		relay: UdpSocket,
		packet: Buffer,
		from: { port: number; address: string },
		exitPort: number,
	) {
		if (packet.length < 10 || packet.readUIntBE(0, 3) !== 0) return;
		const kind = packet[3];
		if (kind !== 1 && kind !== 3) return;
		const end = kind === 1 ? 8 : 5 + packet[4];
		if (end + 2 > packet.length) return;
		const host =
			kind === 1
				? packet.subarray(4, 8).join(".")
				: packet.toString("utf8", 5, end);
		const port = packet.readUInt16BE(end);
		destinations.push([kind, host, port]);
		if ((host !== stunAddress && host !== stunName) || port !== stunPort)
			return;
		const response = stun.answer(
			packet.subarray(end + 2),
			exitAddress,
			exitPort,
		);
		if (!response) return;
		const header = Buffer.from([
			0,
			0,
			0,
			1,
			...ipv4(stunAddress),
			stunPort >> 8,
			stunPort & 0xff,
		]);
		relay.send(Buffer.concat([header, response]), from.port, from.address);
	}

	server.listen(0, loopback);
	await once(server, "listening");
	return {
		url: `socks5://${loopback}:${(server.address() as AddressInfo).port}`,
		stun,
		destinations,
		commands,
		logins,
		async close() {
			const closed = new Promise<void>((resolve) =>
				server.close(() => resolve()),
			);
			for (const socket of connections) socket.destroy();
			await closed;
			await Promise.all(jobs);
			if (failures.length)
				throw new AggregateError(failures, "Local SOCKS5 fixture failed");
		},
	};
}

export const tlsHost = loopback;

/** A CA and a leaf certificate for tlsHost, issued into `directory`. */
export function issueCertificate(directory: string) {
	const ca = join(directory, "ca.pem");
	const key = join(directory, "leaf.key");
	const cert = join(directory, "leaf.pem");
	const config = join(directory, "cert.cnf");
	writeFileSync(
		config,
		`
[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical, CA:true
keyUsage = critical, keyCertSign
[leaf]
basicConstraints = critical, CA:false
subjectAltName = IP:${tlsHost}
`,
	);
	const openssl = (...args: string[]) =>
		execFileSync("/usr/bin/openssl", args, { timeout: 10_000, stdio: "pipe" });
	const caKey = join(directory, "ca.key");
	const csr = join(directory, "leaf.csr");
	openssl(
		"req",
		"-sha256",
		"-new",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-pkeyopt",
		"ec_param_enc:named_curve",
		"-nodes",
		"-subj",
		"/CN=Test CA",
		"-x509",
		"-days",
		"30",
		"-config",
		config,
		"-extensions",
		"ca",
		"-keyout",
		caKey,
		"-out",
		ca,
	);
	openssl(
		"req",
		"-sha256",
		"-new",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-pkeyopt",
		"ec_param_enc:named_curve",
		"-nodes",
		"-subj",
		`/CN=${tlsHost}`,
		"-config",
		config,
		"-keyout",
		key,
		"-out",
		csr,
	);
	openssl(
		"x509",
		"-sha256",
		"-req",
		"-in",
		csr,
		"-CA",
		ca,
		"-CAkey",
		caKey,
		"-set_serial",
		"1",
		"-days",
		"30",
		"-extfile",
		config,
		"-extensions",
		"leaf",
		"-out",
		cert,
	);
	return { ca, key: readFileSync(key), cert: readFileSync(cert) };
}

async function listen(server: Server | HttpsServer) {
	server.listen(0, loopback);
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
}

async function shut(server: Server | HttpsServer) {
	const closed = new Promise<void>((resolve) => server.close(() => resolve()));
	server.closeAllConnections();
	await closed;
}

export const basic = ({ username, password }: Credentials) =>
	`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/**
 * An HTTP proxy to this host that wants Basic `accepts`, offering
 * `challenges`: it forwards plain
 * requests, tunnels CONNECT, and answers anything else with a 407 that closes
 * the connection. `requests` is what reached it, with its Proxy-Authorization.
 * The browser's own traffic to other hosts is refused without a challenge, so
 * it never touches the browser's auth cache.
 */
export async function httpProxy(credentials: Credentials) {
	const requests: { method: string; target: string; authorization?: string }[] =
		[];
	const tunnels = new Set<Socket>();
	const admit = (request: IncomingMessage) => {
		const target = request.url ?? "";
		const url = new URL(request.method === "CONNECT" ? `http://${target}` : target);
		if (url.hostname !== loopback) return "refused";
		const authorization = request.headers["proxy-authorization"];
		requests.push({ method: request.method ?? "", target, authorization });
		return authorization === basic(proxy.accepts) ? "authorized" : "challenged";
	};
	const server = createHttpServer((request, response) => {
		const admitted = admit(request);
		if (admitted !== "authorized") {
			response
				.writeHead(
					admitted === "refused" ? 403 : 407,
					admitted === "refused"
						? { Connection: "close" }
						: {
								"Proxy-Authenticate": proxy.challenges,
								Connection: "close",
							},
				)
				.end();
			return;
		}
		const { "proxy-authorization": _, ...headers } = request.headers;
		const upstream = httpRequest(
			request.url ?? "",
			{ method: request.method, headers },
			(answer) => {
				response.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(response);
			},
		);
		upstream.on("error", () => response.destroy());
		request.pipe(upstream);
	});
	server.on("connect", (request: IncomingMessage, socket: Socket, head) => {
		tunnels.add(socket);
		socket.once("close", () => tunnels.delete(socket));
		socket.on("error", () => socket.destroy());
		const admitted = admit(request);
		if (admitted !== "authorized") {
			socket.end(
				admitted === "refused"
					? "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
					: `HTTP/1.1 407 Proxy Authentication Required\r\n${proxy.challenges
							.map((challenge) => `Proxy-Authenticate: ${challenge}\r\n`)
							.join("")}Connection: close\r\nContent-Length: 0\r\n\r\n`,
			);
			return;
		}
		const { hostname, port } = new URL(`http://${request.url}`);
		const upstream = connect(Number(port), hostname, () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.once("close", () => upstream.destroy());
	});
	const proxy = {
		url: `http://${loopback}:${await listen(server)}`,
		/** The credentials it accepts; replace them to revoke the old ones. */
		accepts: credentials,
		/** The schemes a 407 offers, in order; it accepts only Basic. */
		challenges: ['Basic realm="proxy"'],
		requests,
		async close() {
			for (const socket of tunnels) socket.destroy();
			await shut(server);
		},
	};
	return proxy;
}

// The inline icon keeps a late favicon request out of the proxy's log.
export const siteBody =
	'<!doctype html><title>site</title><link rel="icon" href="data:,"><script src="/cached.js"></script>';

/**
 * One site over http and https: `/` loads `/cached.js`, which may be cached
 * for an hour, and `/private` asks for Basic credentials. `seen` is every
 * request's path and headers.
 */
export async function site(directory: string) {
	const seen: { origin: string; path: string; headers: IncomingHttpHeaders }[] =
		[];
	const serve: RequestListener = (request, response) => {
		const scheme = "encrypted" in request.socket ? "https" : "http";
		seen.push({
			origin: `${scheme}://${request.headers.host}`,
			path: request.url ?? "",
			headers: request.headers,
		});
		if (request.url === "/cached.js") {
			response
				.writeHead(200, {
					"Content-Type": "text/javascript",
					"Cache-Control": "max-age=3600",
				})
				.end("window.cached = true;");
		} else if (request.url === "/private") {
			response
				.writeHead(401, { "WWW-Authenticate": 'Basic realm="site"' })
				.end();
		} else {
			response.writeHead(200, { "Content-Type": "text/html" }).end(siteBody);
		}
	};
	const { ca, key, cert } = issueCertificate(directory);
	const plain = createHttpServer(serve);
	const secure = createHttpsServer({ key, cert }, serve);
	return {
		http: `http://${tlsHost}:${await listen(plain)}`,
		https: `https://${tlsHost}:${await listen(secure)}`,
		ca,
		seen,
		close: () => Promise.all([shut(plain), shut(secure)]),
	};
}
