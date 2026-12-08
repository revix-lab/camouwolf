/**
 * Helpers to find the user's public IP address for geolocation.
 *
 * TypeScript twin of python/core/src/ip.py. Python sends the lookup with
 * `requests`; here it goes through node:https, tunnelled by hand through an
 * HTTP(S) CONNECT or SOCKS5 proxy, so the package needs no HTTP client.
 */
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { InvalidIP, InvalidProxy, ValueError } from "./exceptions.js";

export interface ProxyConfig {
	server: string;
	username?: string;
	password?: string;
	bypass?: string;
}

export type ProxyScheme = "http" | "https" | "socks5";

/** Chromium's port for each scheme (net::ProxyServer). */
export const PROXY_DEFAULT_PORTS: Readonly<Record<ProxyScheme, number>> = {
	http: 80,
	https: 443,
	socks5: 1080,
};

/** A caller's proxy, parsed once where it enters the launcher. */
export interface ParsedProxy {
	scheme: ProxyScheme;
	/** As net::HostPortPair prints it: lowercase name, dotted-decimal IPv4, bracketed canonical IPv6. */
	host: string;
	/** The given port, or the scheme's default. */
	port: number;
	/** "" when not given. */
	username: string;
	/** "" when not given. */
	password: string;
	bypass?: string;
}

export function parseProxy(proxy: ProxyConfig): ParsedProxy {
	const invalidServer = () =>
		new InvalidProxy(
			"Invalid proxy server. Give host:port, optionally after one of these schemes: " +
				"http, https, socks5 (socks5h is read as socks5).",
		);
	const server = proxy?.server;
	if (typeof server !== "string") throw invalidServer();
	const separator = server.indexOf("://");
	const address = separator < 0 ? server : server.slice(separator + 3);
	if (address.includes("@")) {
		throw new InvalidProxy(
			"Give credentials as proxy.username and proxy.password, outside proxy.server.",
		);
	}
	let scheme =
		separator < 0 ? "http" : server.slice(0, separator).toLowerCase();
	if (scheme === "socks5h") scheme = "socks5";
	if (scheme !== "http" && scheme !== "https" && scheme !== "socks5") {
		throw invalidServer();
	}
	const match = /^(\[[\da-f:.]+\]|[^\s/?#:\\[\]]+)(?::(\d+))?\/?$/i.exec(
		address,
	);
	if (!match) throw invalidServer();
	const port =
		match[2] === undefined ? PROXY_DEFAULT_PORTS[scheme] : Number(match[2]);
	if (port < 1 || port > 65535) throw invalidServer();

	const host = URL.parse(`http://${match[1]}/`)?.hostname;
	// Chromium interprets proxy-rule delimiters even when URL parsing decoded them.
	if (
		!host ||
		!(host.startsWith("[")
			? validIPv6(host.slice(1, -1))
			: /^[a-z0-9._-]+$/.test(host))
	) {
		throw invalidServer();
	}

	const { username = "", password = "", bypass } = proxy;
	if (typeof username !== "string" || typeof password !== "string") {
		throw new ValueError("Proxy username and password must be strings");
	}
	if (scheme === "socks5" && (username || password)) {
		for (const [field, value] of [
			["username", username],
			["password", password],
		]) {
			const bytes = Buffer.byteLength(value, "utf-8");
			if (bytes < 1 || bytes > 255) {
				throw new ValueError(`A SOCKS5 ${field} is 1 to 255 bytes (RFC 1929)`);
			}
		}
	}
	return {
		scheme,
		host,
		port,
		username,
		password,
		...(bypass === undefined ? {} : { bypass }),
	};
}

/** "scheme://host:port", given to the browser and used as the proxy:credentials key. */
export function proxyServer({ scheme, host, port }: ParsedProxy): string {
	return `${scheme}://${host}:${port}`;
}

export function validIPv4(ip: string | false): boolean {
	return ip ? net.isIPv4(ip) : false;
}

export function validIPv6(ip: string | false): boolean {
	return ip ? net.isIPv6(ip) : false;
}

export function validateIP(ip: string): void {
	if (!validIPv4(ip) && !validIPv6(ip)) {
		throw new InvalidIP(`Invalid IP address: ${ip}`);
	}
}

// Probing the exit IP through a proxy adds a hop and a TLS handshake behind it;
// 5 s is not enough for a proxy that routes the long way round, and every URL
// timing out fails the whole launch. Direct probes keep 5 s.
export const DIRECT_IP_TIMEOUT_MS = 5000;
export const PROXIED_IP_TIMEOUT_MS = 15000;

function once<T>(
	timeoutMs: number,
	what: string,
	run: (
		resolve: (v: T) => void,
		reject: (e: unknown) => void,
		signal: AbortSignal,
	) => void,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout>;
	return new Promise<T>((resolve, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`${what} timed out after ${timeoutMs} ms`));
			controller.abort();
		}, timeoutMs);
		run(resolve, reject, controller.signal);
	}).finally(() => clearTimeout(timer));
}

function proxyEndpoint(proxy: ParsedProxy) {
	const { scheme, port } = proxy;
	const host = proxy.host.replace(/^\[(.*)\]$/, "$1");
	return {
		host,
		port,
		// Node otherwise takes SNI from the destination's Host header.
		...(scheme === "https" ? { servername: net.isIP(host) ? "" : host } : {}),
	};
}

function proxyAuthorization({
	username,
	password,
}: ParsedProxy): Record<string, string> {
	if (!username && !password) return {};
	return {
		"Proxy-Authorization": `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
	};
}

// Node errors can retain the proxy endpoint or raw response bytes.
class LookupResponseError extends Error {}

/** A TCP stream to host:port through an HTTP(S) proxy's CONNECT. */
function connectTunnel(
	proxy: ParsedProxy,
	host: string,
	port: number,
	timeoutMs: number,
): Promise<net.Socket> {
	return once(timeoutMs, "proxy CONNECT", (resolve, reject, signal) => {
		const request = (proxy.scheme === "https" ? https : http).request({
			...proxyEndpoint(proxy),
			signal,
			method: "CONNECT",
			path: `${host}:${port}`,
			headers: { Host: `${host}:${port}`, ...proxyAuthorization(proxy) },
		});
		request.on("connect", (response, socket) => {
			if (response.statusCode === 200) resolve(socket);
			else {
				socket.destroy();
				reject(
					new LookupResponseError(
						`proxy refused CONNECT: ${response.statusCode}`,
					),
				);
			}
		});
		request.on("error", reject);
		request.end();
	});
}

/** A TCP stream to host:port through a SOCKS5 proxy (RFC 1928, RFC 1929). */
function connectSocks5(
	proxy: ParsedProxy,
	host: string,
	port: number,
	timeoutMs: number,
): Promise<net.Socket> {
	return once(timeoutMs, "SOCKS5 handshake", (resolve, reject, signal) => {
		const { username, password } = proxy;
		const hasAccount = Boolean(username || password);
		const socket = net.connect({ ...proxyEndpoint(proxy), signal });
		let buffered = Buffer.alloc(0);
		let step: "greeting" | "auth" | "connect" = "greeting";
		const fail = (message: string) => {
			socket.destroy();
			reject(new LookupResponseError(message));
		};
		const sendConnect = () => {
			step = "connect";
			const name = Buffer.from(host);
			socket.write(
				Buffer.concat([
					Buffer.from([5, 1, 0, 3, name.length]),
					name,
					Buffer.from([port >> 8, port & 0xff]),
				]),
			);
		};
		socket.on("error", reject);
		socket.on("connect", () => {
			socket.write(Buffer.from(hasAccount ? [5, 2, 0, 2] : [5, 1, 0]));
		});
		const onData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			if (step === "greeting") {
				if (buffered.length < 2) return;
				const method = buffered[1];
				buffered = buffered.subarray(2);
				if (method === 0) sendConnect();
				else if (method === 2 && hasAccount) {
					step = "auth";
					const user = Buffer.from(username);
					const pass = Buffer.from(password);
					socket.write(
						Buffer.concat([
							Buffer.from([1, user.length]),
							user,
							Buffer.from([pass.length]),
							pass,
						]),
					);
				} else fail("SOCKS5 proxy offered no usable authentication method");
			} else if (step === "auth") {
				if (buffered.length < 2) return;
				const status = buffered[1];
				buffered = buffered.subarray(2);
				if (status !== 0) fail("SOCKS5 proxy rejected the credentials");
				else sendConnect();
			} else {
				if (buffered.length < 5) return;
				if (buffered[1] !== 0) {
					fail(`SOCKS5 proxy refused the connection (code ${buffered[1]})`);
					return;
				}
				const addr = buffered[3];
				const length =
					addr === 1 ? 10 : addr === 4 ? 22 : addr === 3 ? 7 + buffered[4] : -1;
				if (length < 0) {
					fail("SOCKS5 proxy sent a malformed reply");
					return;
				}
				if (buffered.length < length) return;
				socket.off("data", onData);
				const rest = buffered.subarray(length);
				if (rest.length) socket.unshift(rest);
				resolve(socket);
			}
		};
		socket.on("data", onData);
	});
}

/**
 * GET a URL's body, directly or through `proxy`, as requests.get() sends it:
 * https is tunnelled and its certificate verified; plain http goes to an
 * HTTP(S) proxy in absolute form, and through a SOCKS5 tunnel otherwise.
 */
async function getText(url: string, proxy?: ParsedProxy): Promise<string> {
	const timeoutMs = proxy ? PROXIED_IP_TIMEOUT_MS : DIRECT_IP_TIMEOUT_MS;
	const target = new URL(url);
	const secure = target.protocol === "https:";
	const options: https.RequestOptions = {
		agent: false,
		headers: { Connection: "close" },
	};
	let client: typeof http | typeof https = secure ? https : http;
	let socket: net.Socket | undefined;
	if (proxy && !secure && proxy.scheme !== "socks5") {
		client = proxy.scheme === "https" ? https : http;
		Object.assign(options, proxyEndpoint(proxy), {
			path: url,
			headers: {
				...options.headers,
				Host: target.host,
				...proxyAuthorization(proxy),
			},
		});
	} else if (proxy) {
		const port = Number(target.port || (secure ? 443 : 80));
		const connect = proxy.scheme === "socks5" ? connectSocks5 : connectTunnel;
		const raw = await connect(proxy, target.hostname, port, timeoutMs);
		const stream = secure
			? tls.connect({ socket: raw, servername: target.hostname })
			: raw;
		socket = stream;
		// Node ignores createConnection when an agent is given, `false`
		// included, and would connect to the target itself, around the proxy.
		options.agent = undefined;
		options.createConnection = () => stream;
	}
	return once<string>(timeoutMs, `GET ${url}`, (resolve, reject, signal) => {
		options.signal = signal;
		const onResponse = (response: http.IncomingMessage) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("error", reject);
			response.on("end", () => {
				const status = response.statusCode ?? 0;
				if (status >= 400) {
					reject(new LookupResponseError(`HTTP status ${status} from ${url}`));
				} else resolve(Buffer.concat(chunks).toString("utf8"));
			});
		};
		const request = options.path
			? client.get(options, onResponse)
			: client.get(url, options, onResponse);
		request.on("error", reject);
	}).finally(() => socket?.destroy());
}

const PROXY_LOOKUP_FAILED =
	"Could not look up where the proxy exits. Pass webrtc_ip, timezoneId, " +
	"locale and geolocation explicitly to skip the lookup";

/** Where a proxy exits: its IP and that IP's timezone, country and position. */
export interface ExitGeo {
	ip: string;
	timezone: string;
	country: string;
	latitude: number;
	longitude: number;
}

/**
 * Where `proxy` exits, looked up through the proxy. Throws InvalidIP when the
 * lookup fails: a context that silently kept the host's WebRTC IP and timezone
 * behind a proxy would be a leak.
 */
export async function proxyExitGeo(proxy: ParsedProxy): Promise<ExitGeo> {
	let data: {
		status?: string;
		query?: string;
		timezone?: string;
		countryCode?: string;
		lat?: number;
		lon?: number;
	};
	try {
		data = JSON.parse(
			await getText(
				"http://ip-api.com/json?fields=status,query,timezone,countryCode,lat,lon",
				proxy,
			),
		);
	} catch (error) {
		const detail =
			error instanceof LookupResponseError ? `: ${error.message}` : "";
		throw new InvalidIP(PROXY_LOOKUP_FAILED + detail);
	}
	const ip = data?.query;
	if (
		data?.status !== "success" ||
		!ip ||
		!(validIPv4(ip) || validIPv6(ip)) ||
		!data.timezone ||
		!data.countryCode ||
		data.lat == null ||
		data.lon == null
	) {
		throw new InvalidIP(PROXY_LOOKUP_FAILED);
	}
	return {
		ip,
		timezone: data.timezone,
		country: data.countryCode,
		latitude: data.lat,
		longitude: data.lon,
	};
}

const PUBLIC_IP_URLS = [
	// Prefers IPv4
	"https://api.ipify.org",
	"https://checkip.amazonaws.com",
	"https://ipinfo.io/ip",
	// IPv4 & IPv6
	"https://icanhazip.com",
	"https://ifconfig.co/ip",
	"https://ipecho.net/plain",
];

// Python memoizes public_ip() with lru_cache; mirror that so repeated launches
// through the same proxy don't re-hit the API endpoints.
const publicIPCache = new Map<string, Promise<string>>();

/** Sends a request to a public IP api. */
export function publicIP(proxy?: ParsedProxy): Promise<string> {
	const key = proxy
		? JSON.stringify([proxyServer(proxy), proxy.username, proxy.password])
		: "";
	const cached = publicIPCache.get(key);
	if (cached) return cached;
	const pending = resolvePublicIP(proxy).catch((error) => {
		// Never cache a failure: the next launch should retry.
		publicIPCache.delete(key);
		throw error;
	});
	publicIPCache.set(key, pending);
	return pending;
}

let publicIPv6Cache: Promise<string | null> | undefined;

/**
 * This host's public IPv6 address, or null when it has none it can reach the
 * internet from. The hosts have AAAA records only, so an answer proves the route.
 */
export function publicIPv6(): Promise<string | null> {
	publicIPv6Cache ??= (async () => {
		for (const url of ["https://api6.ipify.org", "https://v6.ident.me"]) {
			try {
				const ip = (await getText(url)).trim();
				if (validIPv6(ip)) return ip;
			} catch {}
		}
		return null;
	})();
	return publicIPv6Cache;
}

async function resolvePublicIP(proxy?: ParsedProxy): Promise<string> {
	let endException: unknown;
	for (const url of PUBLIC_IP_URLS) {
		try {
			const ip = (await getText(url, proxy)).trim();
			validateIP(ip);
			return ip;
		} catch (error) {
			endException = error;
		}
	}
	if (proxy) {
		const detail =
			endException instanceof LookupResponseError
				? `: ${endException.message}`
				: "";
		throw new InvalidIP(`Failed to get IP address through the proxy${detail}`);
	}
	const detail =
		endException instanceof Error ? endException.message : String(endException);
	throw new InvalidIP(`Failed to get IP address: ${detail}`, {
		cause: endException,
	});
}
