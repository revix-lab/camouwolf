/**
 * The service: one EnvironmentManager over HTTP on 127.0.0.1, for the
 * management page. Every request takes one path, Host, Origin, token, body,
 * then the manager (docs/SERVICE.md has the threat table it answers).
 */
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
	EnvironmentError,
	type EnvironmentEvent,
	EnvironmentManager,
	errorClass,
	type LaunchEnvironment,
} from "./environment-manager.js";
import { EnvironmentStore, writeAtomic } from "./environment-store.js";
import { LOCAL_DATA } from "./paths.js";
import { browserExecutable } from "./utils.js";

export const SERVICE_FILE = "service.json";
export const LOCK_FILE = "service.lock";
export const TOKEN_HEADER = "X-Camouwolf-Token";

/** What service.json holds: where the service listens, and its token. */
export interface ServiceState {
	pid: number;
	port: number;
	token: string;
	startedAt: string;
}

export interface SystemProxy {
	/** A proxy's own protocol: macOS's web and secure web proxies are both HTTP. */
	scheme: "http" | "socks5";
	host: string;
	port: number;
}

export type ServiceManager = Pick<
	EnvironmentManager,
	| "list"
	| "create"
	| "update"
	| "delete"
	| "check"
	| "launch"
	| "stop"
	| "stopAll"
	| "on"
	| "off"
>;

export interface ServiceOptions {
	/** The store root; service.json and service.lock sit in it. */
	root?: string;
	trash?: string;
	/** The page's files; the stub under data/ui without it. */
	staticDir?: string;
	/** Environments open a window unless the tests ask otherwise. */
	headless?: boolean;
	executable_path?: string;
	launch?: LaunchEnvironment;
	manager?: ServiceManager;
	/** Gets state changes and failures by class, never a secret. */
	logger?: (line: string) => void;
	systemProxy?: () => Promise<SystemProxy[]>;
}

export interface Service {
	port: number;
	token: string;
	/** Stop every environment, remove service.json and the lock, close: the one way down. */
	shutdown(): Promise<number>;
	/** The exit code, once shut down. */
	closed: Promise<number>;
}

const BODY_LIMIT = 1024 * 1024;
const HEARTBEAT_MS = 15_000;
// macOS opens and flocks in one call with it; Node does not name it.
const O_EXLOCK = 0x20;
const ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
};

const STATUS: Record<EnvironmentError["code"], number> = {
	invalid: 400,
	state: 409,
	"in-use": 409,
	moved: 409,
	failed: 500,
};

const empty = z.object({}).strict();
const proxyBody = z.union([z.literal(false), z.record(z.unknown())]);
const createBody = z
	.object({
		name: z.string(),
		memo: z.string().optional(),
		proxy: proxyBody,
		os: z.union([z.string(), z.array(z.string())]).optional(),
		locale: z.union([z.string(), z.array(z.string())]).optional(),
		window: z.tuple([z.number().int(), z.number().int()]).optional(),
	})
	.strict();
const updateBody = z
	.object({
		name: z.string().optional(),
		memo: z.string().optional(),
		proxy: proxyBody.optional(),
	})
	.strict();
const launchBody = z
	.object({ confirmDrift: z.array(z.string()).optional() })
	.strict();

class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

type Reply = { status: number; body?: unknown } | "streaming";

interface Route {
	method: string;
	path: RegExp;
	body?: z.ZodTypeAny;
	run(request: {
		id: string;
		body: any;
		response: ServerResponse;
	}): Promise<Reply> | Reply;
}

/**
 * Start the service on a random port, or return null when another one holds
 * the lock: the kernel releases a lock with its process, so one is never stale.
 */
export async function startService(
	options: ServiceOptions = {},
): Promise<Service | null> {
	const store = new EnvironmentStore({
		root: options.root,
		trash: options.trash,
	});
	// Resolved once, so a service with no browser fails to start, not on each request.
	const executable = options.manager
		? undefined
		: browserExecutable(options.executable_path);
	await fs.mkdir(store.root, { recursive: true, mode: 0o700 });
	const lockFile = path.join(store.root, LOCK_FILE);
	const stateFile = path.join(store.root, SERVICE_FILE);
	const lock = acquireLock(lockFile);
	if (lock === null) return null;
	const logger = options.logger ?? (() => undefined);
	const manager =
		options.manager ??
		new EnvironmentManager({
			store,
			launch: options.launch,
			executable_path: executable,
			logger,
		});
	const staticDir = options.staticDir ?? path.join(LOCAL_DATA, "ui");
	const headless = options.headless ?? false;
	const systemProxy = options.systemProxy ?? readSystemProxy;
	const token = randomBytes(32).toString("base64url");
	const startedAt = new Date().toISOString();
	const expected = Buffer.from(token);
	const streams = new Set<ServerResponse>();
	let host = "";

	let shuttingDown: Promise<number> | undefined;
	let finish: (code: number) => void = () => undefined;
	const closed = new Promise<number>((resolve) => {
		finish = resolve;
	});
	const shutdown = () => {
		shuttingDown ??= (async () => {
			logger("service: stopping");
			server.close();
			let code = 0;
			try {
				await manager.stopAll();
			} catch (error) {
				code = 1;
				logger(
					`service: ${error instanceof EnvironmentError ? error.message : `stopping failed: ${errorClass(error)}`}`,
				);
			}
			for (const stream of streams) stream.end();
			server.closeAllConnections();
			// Unlinked while still held, so the next service locks a new file.
			await fs.unlink(stateFile).catch(() => undefined);
			await fs.unlink(lockFile).catch(() => undefined);
			fsSync.closeSync(lock);
			logger("service: stopped");
			finish(code);
			return code;
		})();
		return shuttingDown;
	};

	const routes: Route[] = [
		{
			method: "GET",
			path: /^\/api\/health$/,
			// Names this service, so a client can tell it from another server on a reused port.
			run: () => ok({ ok: true, pid: process.pid, startedAt }),
		},
		{
			method: "GET",
			path: /^\/api\/environments$/,
			run: async () => ok(await manager.list()),
		},
		{
			method: "POST",
			path: /^\/api\/environments$/,
			body: createBody,
			run: async ({ body }) => ({
				status: 201,
				body: await manager.create(body),
			}),
		},
		{
			method: "PATCH",
			path: new RegExp(`^/api/environments/${ID}$`),
			body: updateBody,
			run: async ({ id, body }) => ok(await manager.update(id, body)),
		},
		{
			method: "DELETE",
			path: new RegExp(`^/api/environments/${ID}$`),
			run: async ({ id }) => {
				await manager.delete(id);
				return { status: 204 };
			},
		},
		{
			method: "POST",
			path: new RegExp(`^/api/environments/${ID}/check$`),
			run: async ({ id }) => ok(await manager.check(id)),
		},
		{
			method: "POST",
			path: new RegExp(`^/api/environments/${ID}/launch$`),
			body: launchBody,
			run: async ({ id, body }) =>
				ok(await manager.launch(id, { ...body, headless })),
		},
		{
			method: "POST",
			path: new RegExp(`^/api/environments/${ID}/stop$`),
			run: async ({ id }) => {
				await manager.stop(id);
				return { status: 204 };
			},
		},
		{
			method: "GET",
			path: /^\/api\/system-proxy$/,
			run: async () => ok({ proxies: await systemProxy() }),
		},
		{
			method: "GET",
			path: /^\/api\/events$/,
			run: ({ response }) => {
				response.writeHead(200, { "Content-Type": "text/event-stream" });
				const send = (event: EnvironmentEvent) =>
					response.write(`data: ${JSON.stringify(event)}\n\n`);
				const heartbeat = setInterval(
					() => response.write(": heartbeat\n\n"),
					HEARTBEAT_MS,
				);
				streams.add(response);
				manager.on("environment", send);
				response.once("close", () => {
					clearInterval(heartbeat);
					manager.off("environment", send);
					streams.delete(response);
				});
				response.write(": events\n\n");
				return "streaming";
			},
		},
		{
			method: "POST",
			path: /^\/api\/service\/stop$/,
			run: ({ response }) => {
				// Answered first: the server stops accepting once shutdown starts.
				// "close" also comes when the client has gone before the answer.
				response.once("close", () => void shutdown());
				return { status: 202 };
			},
		},
	];

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse,
	): Promise<void> => {
		response.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; frame-ancestors 'none'",
		);
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Cache-Control", "no-store");
		if (request.headers.host !== host)
			throw new HttpError(403, "host", "Requests must be for this service.");
		const origin = request.headers.origin;
		if (origin !== undefined && origin !== `http://${host}`)
			throw new HttpError(403, "origin", "Requests must come from this page.");
		const url = new URL(request.url ?? "/", `http://${host}`);
		if (!url.pathname.startsWith("/api/"))
			return serveStatic(staticDir, request, response, url.pathname);
		if (!tokenMatches(request.headers[TOKEN_HEADER.toLowerCase()], expected))
			throw new HttpError(401, "token", "A valid service token is required.");
		const matching = routes.filter((route) => route.path.test(url.pathname));
		const route = matching.find((route) => route.method === request.method);
		if (!route)
			throw matching.length
				? new HttpError(405, "method", "That method is not allowed here.")
				: new HttpError(404, "route", "There is no such endpoint.");
		const body = parseBody(await readBody(request), route.body ?? empty);
		const id = route.path.exec(url.pathname)?.[1] ?? "";
		const reply = await route.run({ id, body, response });
		if (reply !== "streaming") send(response, reply.status, reply.body);
	};

	// The pipeline's Host check answers a missing Host too, as any wrong one.
	const server = createServer(
		{ requireHostHeader: false },
		(request, response) => {
			handle(request, response).catch((error) => {
				if (response.headersSent) {
					response.destroy();
					return;
				}
				if (error instanceof HttpError) {
					if (error.status === 413) response.setHeader("Connection", "close");
					send(response, error.status, failure(error.code, error.message));
				} else if (error instanceof EnvironmentError) {
					send(
						response,
						STATUS[error.code],
						failure(error.code, error.message),
					);
				} else {
					logger(
						`service: ${request.method} ${request.url?.split("?")[0]} failed: ${errorClass(error)}`,
					);
					send(
						response,
						500,
						failure("internal", "The service failed; see its log."),
					);
				}
			});
		},
	);

	try {
		server.listen(0, "127.0.0.1");
		await new Promise((resolve, reject) => {
			server.once("listening", resolve);
			server.once("error", reject);
		});
		const { port } = server.address() as AddressInfo;
		host = `127.0.0.1:${port}`;
		const state: ServiceState = {
			pid: process.pid,
			port,
			token,
			startedAt,
		};
		await writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
		logger(`service: listening on ${host}`);
		return { port, token, shutdown, closed };
	} catch (error) {
		server.close();
		fsSync.closeSync(lock);
		throw error;
	}
}

/**
 * Lock `file` for this process, or null when another holds it. A lock taken
 * on a file a stopping service has just unlinked is dropped and taken again.
 */
function acquireLock(file: string): number | null {
	for (;;) {
		let fd: number;
		try {
			fd = fsSync.openSync(
				file,
				fsSync.constants.O_RDWR |
					fsSync.constants.O_CREAT |
					fsSync.constants.O_NONBLOCK |
					O_EXLOCK,
				0o600,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EAGAIN") return null;
			throw error;
		}
		const held = fsSync.fstatSync(fd);
		const current = fsSync.statSync(file, { throwIfNoEntry: false });
		if (current?.ino === held.ino && current.dev === held.dev) return fd;
		fsSync.closeSync(fd);
	}
}

/** The one comparison of a request's token: lengths, then constant time. */
function tokenMatches(given: unknown, expected: Buffer): boolean {
	if (typeof given !== "string") return false;
	const bytes = Buffer.from(given);
	return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

function readBody(request: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const tooLarge = new HttpError(
			413,
			"too-large",
			"The body is larger than 1 MB.",
		);
		if (Number(request.headers["content-length"]) > BODY_LIMIT)
			return reject(tooLarge);
		const chunks: Buffer[] = [];
		let size = 0;
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size <= BODY_LIMIT) return void chunks.push(chunk);
			request.off("data", onData);
			request.pause();
			reject(tooLarge);
		};
		request.on("data", onData);
		request.once("end", () => resolve(Buffer.concat(chunks)));
		request.once("error", reject);
	});
}

/** The body against its route's shape; an error names where, never the value. */
function parseBody(raw: Buffer, shape: z.ZodTypeAny): unknown {
	let value: unknown = {};
	if (raw.length) {
		try {
			value = JSON.parse(raw.toString("utf8"));
		} catch {
			throw new HttpError(400, "invalid", "The body is not JSON.");
		}
	}
	const result = shape.safeParse(value);
	if (!result.success) {
		const where = result.error.issues[0]?.path.join(".");
		throw new HttpError(
			400,
			"invalid",
			where
				? `The body is not valid at ${where}.`
				: "The body is not an object of the fields taken here.",
		);
	}
	return result.data;
}

/** A file under `dir` itself, never outside it through `..` or a link. */
async function serveStatic(
	dir: string,
	request: IncomingMessage,
	response: ServerResponse,
	pathname: string,
): Promise<void> {
	if (request.method !== "GET" && request.method !== "HEAD")
		throw new HttpError(405, "method", "That method is not allowed here.");
	const notFound = new HttpError(404, "route", "There is no such file.");
	let relative: string;
	try {
		relative = decodeURIComponent(pathname);
	} catch {
		throw notFound;
	}
	if (relative.endsWith("/")) relative += "index.html";
	const root = await fs.realpath(dir);
	let file: string;
	try {
		file = await fs.realpath(path.join(root, relative));
	} catch {
		throw notFound;
	}
	if (!file.startsWith(`${root}${path.sep}`) || !(await fs.stat(file)).isFile())
		throw notFound;
	const content = await fs.readFile(file);
	response.writeHead(200, {
		"Content-Type":
			CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
		"Content-Length": content.length,
	});
	response.end(request.method === "HEAD" ? undefined : content);
}

/** The web, secure web and SOCKS proxies macOS has on; their passwords stay in the Keychain. */
export async function readSystemProxy(): Promise<SystemProxy[]> {
	const { stdout } = await promisify(execFile)("/usr/sbin/scutil", ["--proxy"]);
	const values = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const match = /^\s*(\w+)\s*:\s*(\S+)\s*$/.exec(line);
		if (match) values.set(match[1], match[2]);
	}
	const proxies: SystemProxy[] = [];
	for (const [key, scheme] of [
		["HTTPS", "http"],
		["HTTP", "http"],
		["SOCKS", "socks5"],
	] as const) {
		const host = values.get(`${key}Proxy`);
		const port = Number(values.get(`${key}Port`));
		if (values.get(`${key}Enable`) !== "1" || !host || !Number.isInteger(port))
			continue;
		if (
			!proxies.some(
				(p) => p.host === host && p.port === port && p.scheme === scheme,
			)
		)
			proxies.push({ scheme, host, port });
	}
	return proxies;
}

function ok(body: unknown): Reply {
	return { status: 200, body };
}

function failure(code: string, message: string) {
	return { error: { code, message } };
}

function send(response: ServerResponse, status: number, body?: unknown): void {
	if (body === undefined) {
		response.writeHead(status).end();
		return;
	}
	const text = JSON.stringify(body);
	response.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(text),
	});
	response.end(text);
}
