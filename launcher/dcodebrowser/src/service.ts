/**
 * The service: one EnvironmentManager over HTTP on 127.0.0.1, for the
 * management page. Every request takes one path: duplicate headers, Host,
 * Origin, Sec-Fetch-Site, the route, its token, its body, then the manager
 * (docs/SERVICE.md has the threat table it answers).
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
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { serverOptions } from "../../core/src/mcp/cli.js";
import type { ServerOptions } from "../../core/src/mcp/server.js";
import {
	EnvironmentError,
	type EnvironmentEvent,
	EnvironmentManager,
	errorClass,
	type LaunchEnvironment,
} from "./environment-manager.js";
import { EnvironmentStore, writeAtomic } from "./environment-store.js";
import { LOCAL_DATA } from "./paths.js";
import {
	SERVICE_FILE,
	type ServiceHealth,
	type ServiceState,
	TOKEN_HEADER,
} from "./service-client.js";
import { mcpConnections } from "./service-mcp.js";
import { DCodeBrowser } from "./sync_api.js";
import { browserExecutable } from "./utils.js";

export {
	SERVICE_FILE,
	type ServiceHealth,
	type ServiceState,
	TOKEN_HEADER,
} from "./service-client.js";
export const LOCK_FILE = "service.lock";

/**
 * What a stop came to: `ok` when every environment stopped and both files
 * were removed, else the ids of environments known not to have stopped and
 * the names of the files left.
 */
export interface StopOutcome {
	ok: boolean;
	failed: string[];
	filesLeft: string[];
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
	| "runningCount"
	| "state"
	| "running"
	| "has"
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
	/** How long a starting service waits for the lock a client is probing. */
	lockWaitMs?: number;
	/** How long a one-time code is good for. */
	codeTtlMs?: number;
	/**
	 * How long a client has to send a request's headers, then its body; only
	 * an authenticated MCP bridge's body, its stdin, is unbounded.
	 */
	clientDeadlineMs?: number;
	/**
	 * Aborted before the service is published, it gives up and leaves neither
	 * service.json nor the lock; once published, it is ignored.
	 */
	signal?: AbortSignal;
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
const TIMED_OUT = "The request did not arrive in time.";
const HEARTBEAT_MS = 15_000;
// A reader that stops reading is dropped once this much waits for it.
const STREAM_LIMIT = 64 * 1024;
const MAX_CODES = 16;
const ANSWER_WAIT_MS = 2000;
// A code is 32 bytes in base64url.
const CODE_LENGTH = 43;
// macOS opens and flocks in one call with it; Node does not name it.
const O_EXLOCK = 0x20;
export const ID =
	"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";

// Playwright's own handlers would exit on a signal before the service's
// shutdown removes its files: the service handles every signal itself.
export const OWN_SIGNALS = {
	handleSIGINT: false,
	handleSIGTERM: false,
	handleSIGHUP: false,
};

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
	missing: 404,
	state: 409,
	"in-use": 409,
	held: 409,
	moved: 409,
	failed: 500,
};

const empty = z.object({}).strict();
const proxyBody = z.union([
	z.literal(false),
	z
		.object({
			server: z.string(),
			username: z.string().optional(),
			password: z.string().optional(),
			bypass: z.string().optional(),
		})
		.strict(),
]);
export const createBody = z
	.object({
		name: z.string(),
		memo: z.string().optional(),
		proxy: proxyBody,
		os: z.union([z.string(), z.array(z.string())]).optional(),
		locale: z.union([z.string(), z.array(z.string())]).optional(),
		window: z.tuple([z.number().int(), z.number().int()]).optional(),
		canvasNoise: z.boolean().optional(),
	})
	.strict();
export const updateBody = z
	.object({
		name: z.string().optional(),
		memo: z.string().optional(),
		proxy: proxyBody.optional(),
		canvasNoise: z.boolean().optional(),
	})
	.strict();
export const launchBody = z
	.object({ confirmDrift: z.array(z.string()).optional() })
	.strict();
const sessionBody = z.object({ code: z.string() }).strict();

export class HttpError extends Error {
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
	/** Taken without the token: only the exchange of a one-time code for it. */
	public?: true;
	/** Taken once the shutdown has begun: only stop, which then joins it. */
	whileStopping?: true;
	/** Its body is a stream the route reads itself, not read up front: /mcp. */
	stream?: true;
	body?: z.ZodTypeAny;
	run(request: {
		id: string;
		body: any;
		request: IncomingMessage;
		response: ServerResponse;
		/** Lift the request's deadline: for a stream that lasts as long as its client. */
		unbound(): void;
		/** Aborted once the deadline passed: the request is over. */
		expired: AbortSignal;
	}): Promise<Reply> | Reply;
}

/** The bridge's arguments in X-DCodeBrowser-Mcp, every path absolute. */
const MCP_HEADER = "x-dcodebrowser-mcp";
/** The header's largest encoded size, which the bridge checks before sending. */
export const MCP_HEADER_LIMIT = 8 * 1024;
const absolute = z.string().refine(path.isAbsolute, "an absolute path");
const mcpArguments = z
	.object({
		secrets: absolute.optional(),
		allowedDomains: z.array(z.string()).optional(),
		profile: absolute.optional(),
		uploads: absolute.optional(),
	})
	.strict();

/**
 * Start the service on a random port, or return null when another one holds
 * the lock or `signal` was aborted first: the kernel releases a lock with its
 * process, so one is never stale.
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
	const lock = await acquireLock(
		lockFile,
		options.lockWaitMs ?? 2000,
		options.signal,
	);
	if (lock === null) return null;
	const logger = options.logger ?? (() => undefined);
	const launch = options.launch ?? (DCodeBrowser as LaunchEnvironment);
	const manager =
		options.manager ??
		new EnvironmentManager({
			store,
			launch: (launchOptions) => launch({ ...launchOptions, ...OWN_SIGNALS }),
			executable_path: executable,
			logger,
		});
	const staticDir = options.staticDir ?? path.join(LOCAL_DATA, "ui");
	const headless = options.headless ?? false;
	const mcp = mcpConnections({ manager, headless, logger });
	const systemProxy = options.systemProxy ?? readSystemProxy;
	const token = randomBytes(32).toString("base64url");
	const startedAt = new Date().toISOString();
	const expected = Buffer.from(token);
	const streams = new Set<ServerResponse>();
	const codes: { code: Buffer; expires: number }[] = [];
	const codeTtlMs = options.codeTtlMs ?? 60_000;
	// Stop answers not yet sent, which the shutdown waits a moment for.
	const answers: Promise<unknown>[] = [];
	let host = "";
	// Set in the step that decides the service serves; no route answers before.
	let published = false;

	/** A one-time code for the token, which the page redeems at /api/session. */
	const issueCode = (): string => {
		const code = randomBytes(32).toString("base64url");
		codes.push({ code: Buffer.from(code), expires: Date.now() + codeTtlMs });
		if (codes.length > MAX_CODES) codes.shift();
		return code;
	};
	const redeemCode = (given: string): boolean => {
		if (given.length !== CODE_LENGTH) return false;
		const now = Date.now();
		for (let i = codes.length - 1; i >= 0; i--)
			if (codes[i].expires <= now) codes.splice(i, 1);
		const at = codes.findIndex(({ code }) => tokenMatches(given, code));
		if (at < 0) return false;
		codes.splice(at, 1);
		return true;
	};

	// Stopping the environments and removing the service's files: what a stop
	// request is answered with, before the connections close.
	let draining: Promise<StopOutcome> | undefined;
	const drain = () => {
		draining ??= (async (): Promise<StopOutcome> => {
			logger("service: stopping");
			server.close();
			// Agent sessions first: those an agent launched stop as they end.
			await mcp.closeAll();
			const outcome: StopOutcome = { ok: true, failed: [], filesLeft: [] };
			try {
				await manager.stopAll();
			} catch (error) {
				logger(
					`service: ${error instanceof EnvironmentError ? error.message : `stopping failed: ${errorClass(error)}`}`,
				);
				outcome.ok = false;
				if (error instanceof EnvironmentError) outcome.failed = error.ids;
			}
			// Unlinked while still held, so the next service locks a new file.
			for (const file of [stateFile, lockFile]) {
				try {
					await fs.unlink(file);
				} catch (error) {
					const { code } = error as NodeJS.ErrnoException;
					if (code === "ENOENT") continue;
					outcome.ok = false;
					outcome.filesLeft.push(path.basename(file));
					logger(
						`service: could not remove ${file}: ${code ?? errorClass(error)}`,
					);
				}
			}
			return outcome;
		})();
		return draining;
	};
	let shuttingDown: Promise<number> | undefined;
	let finish: (code: number) => void = () => undefined;
	const closed = new Promise<number>((resolve) => {
		finish = resolve;
	});
	const shutdown = () => {
		shuttingDown ??= (async () => {
			const outcome = await drain();
			// Stop answers share a moment to be sent before the connections go;
			// one queued behind an event stream on its connection never would.
			const waited = new AbortController();
			await Promise.race([
				Promise.all(answers),
				sleep(ANSWER_WAIT_MS, undefined, { signal: waited.signal }).catch(
					() => undefined,
				),
			]);
			waited.abort();
			for (const stream of streams) stream.end();
			server.closeAllConnections();
			fsSync.closeSync(lock);
			logger("service: stopped");
			const code = outcome.ok ? 0 : 1;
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
			run: () =>
				ok({
					ok: true,
					pid: process.pid,
					startedAt,
					environments: manager.runningCount(),
				} satisfies ServiceHealth),
		},
		{
			method: "POST",
			path: /^\/api\/session\/code$/,
			run: () => ok({ code: issueCode() }),
		},
		{
			method: "POST",
			path: /^\/api\/session$/,
			public: true,
			body: sessionBody,
			run: ({ body }) => {
				if (!redeemCode(body.code))
					throw new HttpError(401, "code", "The code is not valid.");
				return ok({ token });
			},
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
				const push = (text: string) => {
					response.write(text);
					if (response.writableLength > STREAM_LIMIT) response.destroy();
				};
				const send = (event: EnvironmentEvent) =>
					push(`data: ${JSON.stringify(event)}\n\n`);
				const heartbeat = setInterval(
					() => push(": heartbeat\n\n"),
					HEARTBEAT_MS,
				);
				streams.add(response);
				manager.on("environment", send);
				response.once("close", () => {
					clearInterval(heartbeat);
					manager.off("environment", send);
					streams.delete(response);
				});
				push(": events\n\n");
				return "streaming";
			},
		},
		{
			method: "POST",
			path: /^\/mcp$/,
			stream: true,
			run: async ({ request, response, unbound, expired }) => {
				const header = request.headers[MCP_HEADER];
				if (typeof header !== "string" || !header)
					throw new HttpError(
						400,
						"invalid",
						"The MCP bridge's arguments are missing.",
					);
				if (header.length > MCP_HEADER_LIMIT)
					throw new HttpError(
						400,
						"invalid",
						`The MCP bridge's arguments are ${header.length} bytes, over ${MCP_HEADER_LIMIT}.`,
					);
				let options: ServerOptions;
				try {
					// Canonical only: Node's decoder skips what it cannot read.
					const decoded = Buffer.from(header, "base64url");
					if (decoded.toString("base64url") !== header)
						throw new SyntaxError("not base64url");
					options = await serverOptions(
						mcpArguments.parse(JSON.parse(decoded.toString("utf8"))),
					);
				} catch (error) {
					throw new HttpError(
						400,
						"invalid",
						error instanceof z.ZodError || error instanceof SyntaxError
							? "The MCP bridge's arguments are not valid."
							: (error as Error).message,
					);
				}
				if (expired.aborted) throw new HttpError(408, "timeout", TIMED_OUT);
				// Authenticated, with valid arguments: from here the wait is the
				// service's own, the launcher's first load.
				unbound();
				await mcp.ready();
				// Decided with no await before serve(), which lists the connection:
				// a drain either refused it here or closes it.
				if (draining)
					throw new HttpError(503, "stopping", "The service is stopping.");
				mcp.serve(request, response, options);
				return "streaming" as const;
			},
		},
		{
			method: "POST",
			path: /^\/api\/service\/stop$/,
			whileStopping: true,
			run: async ({ response }) => {
				// The shutdown starts now, and waits a moment for this answer.
				answers.push(new Promise((resolve) => response.once("close", resolve)));
				void shutdown();
				return ok(await drain());
			},
		},
	];

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse,
		unbound: () => void,
		expired: AbortSignal,
	): Promise<void> => {
		response.setHeader(
			"Content-Security-Policy",
			"default-src 'self'; frame-ancestors 'none'",
		);
		response.setHeader("X-Content-Type-Options", "nosniff");
		response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
		response.setHeader("Cache-Control", "no-store");
		// Node keeps the first of a repeated header: two are refused, not read as one.
		const names = request.rawHeaders
			.filter((_, i) => i % 2 === 0)
			.map((name) => name.toLowerCase());
		for (const name of ["host", "origin"])
			if (names.filter((other) => other === name).length > 1)
				throw new HttpError(400, "duplicate", `The request has two ${name}s.`);
		if (request.headers.host !== host)
			throw new HttpError(403, "host", "Requests must be for this service.");
		const origin = request.headers.origin;
		if (origin !== undefined && origin !== `http://${host}`)
			throw new HttpError(403, "origin", "Requests must come from this page.");
		// A site open in an environment must not learn the service is here.
		const site = request.headers["sec-fetch-site"];
		if (site === "cross-site" || site === "same-site")
			throw new HttpError(403, "site", "Requests must come from this page.");
		const url = new URL(request.url ?? "/", `http://${host}`);
		if (!url.pathname.startsWith("/api/") && url.pathname !== "/mcp")
			return serveStatic(staticDir, request, response, url.pathname);
		const matching = routes.filter((route) => route.path.test(url.pathname));
		const route = matching.find((route) => route.method === request.method);
		if (!route)
			throw matching.length
				? new HttpError(405, "method", "That method is not allowed here.")
				: new HttpError(404, "route", "There is no such endpoint.");
		if (
			!route.public &&
			!tokenMatches(request.headers[TOKEN_HEADER.toLowerCase()], expected)
		)
			throw new HttpError(401, "token", "A valid service token is required.");
		// Nothing reaches the manager before the service is published, or once
		// its shutdown has begun: a retiring service must not touch the store
		// its successor may already use.
		if (!published)
			throw new HttpError(503, "starting", "The service is starting.");
		if (draining && !route.whileStopping)
			throw new HttpError(503, "stopping", "The service is stopping.");
		const body = route.stream
			? undefined
			: parseBody(await readBody(request, expired), route.body ?? empty);
		if (expired.aborted) throw new HttpError(408, "timeout", TIMED_OUT);
		const id = route.path.exec(url.pathname)?.[1] ?? "";
		const reply = await route.run({
			id,
			body,
			request,
			response,
			unbound,
			expired,
		});
		if (reply !== "streaming") send(response, reply.status, reply.body);
	};

	// The pipeline's Host check answers a missing Host too, as any wrong one.
	// Node's requestTimeout would time an MCP bridge's body, its stdin, for as
	// long as the agent is connected, so each request has its own deadline
	// instead, which only the /mcp route lifts once the bridge is authenticated.
	const deadlineMs = options.clientDeadlineMs ?? 10_000;
	const server = createServer(
		{
			requireHostHeader: false,
			requestTimeout: 0,
			headersTimeout: deadlineMs,
			connectionsCheckingInterval: Math.min(1000, Math.ceil(deadlineMs / 4)),
		},
		(request, response) => {
			// It covers the client's bytes only: a request with no body is
			// complete with its headers, and one whose body has arrived is
			// complete however long the answer takes. Expired, a request is
			// over: its body read fails, and nothing dispatches it.
			const expiry = new AbortController();
			const deadline = setTimeout(() => {
				if (request.complete) return;
				expiry.abort();
				if (response.headersSent) return void request.socket.destroy();
				response.setHeader("Connection", "close");
				send(response, 408, failure("timeout", TIMED_OUT));
			}, deadlineMs).unref();
			const unbound = () => clearTimeout(deadline);
			const length = request.headers["content-length"];
			if (
				request.headers["transfer-encoding"] === undefined &&
				(length === undefined || Number(length) === 0)
			)
				unbound();
			request.once("end", unbound);
			handle(request, response, unbound, expiry.signal).catch((error) => {
				if (response.headersSent) {
					response.destroy();
					return;
				}
				if (error instanceof HttpError) {
					// The socket closes with the answer, so a body still arriving
					// cannot hold it.
					response.setHeader("Connection", "close");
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

	let port: number;
	try {
		server.listen(0, "127.0.0.1");
		await new Promise((resolve, reject) => {
			server.once("listening", resolve);
			server.once("error", reject);
		});
		({ port } = server.address() as AddressInfo);
		host = `127.0.0.1:${port}`;
		const state: ServiceState = {
			pid: process.pid,
			port,
			token,
			startedAt,
		};
		await writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
	} catch (error) {
		server.close();
		fsSync.closeSync(lock);
		throw error;
	}
	// The one decision whether this serves, made on this event loop: a cancel
	// or signal before it wins, and none after it.
	if (options.signal?.aborted) {
		logger("service: cancelled before it served");
		if (await shutdown())
			throw new Error(
				"The start was cancelled, and the service's files could not all be removed.",
			);
		return null;
	}
	published = true;
	logger(`service: listening on ${host}`);
	return { port, token, shutdown, closed };
}

/**
 * Lock `file` for this process, or null when another holds it past `waitMs`
 * or `signal` is aborted: a client's probe holds it for a moment, and must not
 * make this one give up. A lock taken on a file a stopping service has just
 * unlinked is dropped and taken again.
 */
async function acquireLock(
	file: string,
	waitMs: number,
	signal?: AbortSignal,
): Promise<number | null> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		if (signal?.aborted) return null;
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
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			if (Date.now() > deadline) return null;
			await sleep(50);
			continue;
		}
		const held = fsSync.fstatSync(fd);
		const current = fsSync.statSync(file, { throwIfNoEntry: false });
		if (current?.ino === held.ino && current.dev === held.dev) return fd;
		fsSync.closeSync(fd);
	}
}

/**
 * Whether a service holds `file`'s lock. The probe takes a free lock for a
 * moment, which a starting service waits out (acquireLock's `waitMs`).
 */
export function lockHeld(file: string): boolean {
	let fd: number;
	try {
		fd = fsSync.openSync(
			file,
			fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK | O_EXLOCK,
		);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "EAGAIN") return true;
		if (code === "ENOENT") return false;
		throw error;
	}
	fsSync.closeSync(fd);
	return false;
}

/** The one comparison of a secret, the token or a code: lengths, then constant time. */
function tokenMatches(given: unknown, expected: Buffer): boolean {
	if (typeof given !== "string") return false;
	const bytes = Buffer.from(given);
	return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

function readBody(
	request: IncomingMessage,
	expired: AbortSignal,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const timedOut = () => reject(new HttpError(408, "timeout", TIMED_OUT));
		if (expired.aborted) return timedOut();
		expired.addEventListener("abort", timedOut, { once: true });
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
		// After end, as always, this does nothing.
		request.once("close", () =>
			reject(
				new HttpError(400, "aborted", "The request ended before its body did."),
			),
		);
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
	let root: string;
	let file: string;
	try {
		root = await fs.realpath(dir);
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
