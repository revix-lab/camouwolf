/**
 * The service's process and its clients: `camouwolf service run` is the
 * service; `ui`, `service start`, `stop` and `status` find it. The lock says
 * whether a service exists; health with service.json's token says whether it
 * can be used.
 */
import { execFile, spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { userConfigDir } from "../../core/src/host.js";
import { errorClass } from "./environment-manager.js";
import { PRODUCT } from "./product.js";
import {
	LOCK_FILE,
	lockHeld,
	SERVICE_FILE,
	type ServiceHealth,
	type ServiceOptions,
	type ServiceState,
	type StopOutcome,
	startService,
	TOKEN_HEADER,
} from "./service.js";
import { browserExecutable } from "./utils.js";

export const DEFAULT_ROOT = userConfigDir(PRODUCT.name);
export const DEFAULT_LOG = path.join(
	os.homedir(),
	"Library",
	"Logs",
	PRODUCT.name,
	"service.log",
);

/**
 * `running`: the lock is held and health names service.json's service.
 * `unresponsive`: the lock is held and nothing answers as that service, as
 * while it stops. `absent`: the lock is free.
 */
export type ServiceStatus =
	| { state: "running"; service: ServiceState; health: ServiceHealth }
	| { state: "unresponsive"; pid?: number }
	| { state: "absent" };

const stateShape = z
	.object({
		pid: z.number().int(),
		port: z.number().int().min(1).max(65535),
		token: z.string().min(1),
		startedAt: z.string(),
	})
	.strict();
const healthShape = z
	.object({
		ok: z.literal(true),
		pid: z.number().int(),
		startedAt: z.string(),
		environments: z.number().int(),
	})
	.strict();
const ANSWER_LIMIT = 64 * 1024;

/**
 * Run the service in this process until a stop request, SIGTERM, SIGINT or
 * SIGHUP, logging to `logFile`, and return its exit code: 0 when another
 * service holds the lock.
 */
export async function runService(
	options: ServiceOptions & { logFile: string },
): Promise<number> {
	// Playwright reads DEBUG as it loads, before this runs, so it cannot be
	// cleared here; the detached service is started without it.
	if (process.env.DEBUG?.trim())
		throw new Error(
			"Unset DEBUG to run the service: Playwright's debug tracing would log the browser's proxy switch.",
		);
	fsSync.mkdirSync(path.dirname(options.logFile), {
		recursive: true,
		mode: 0o700,
	});
	const log = fsSync.createWriteStream(options.logFile, {
		flags: "a",
		mode: 0o600,
	});
	let logging = true;
	// A full disk ends the log, never the service.
	log.on("error", (error) => {
		if (logging)
			process.stderr.write(
				`camouwolf service: logging stopped (${(error as NodeJS.ErrnoException).code ?? errorClass(error)}).\n`,
			);
		logging = false;
	});
	const logger = (line: string) => {
		if (logging) log.write(`${new Date().toISOString()} ${line}\n`);
	};
	try {
		const service = await startService({ ...options, logger });
		if (!service) {
			logger("service: another service holds the lock");
			return 0;
		}
		const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
		const stop = () => void service.shutdown();
		for (const signal of signals) process.on(signal, stop);
		try {
			return await service.closed;
		} finally {
			for (const signal of signals) process.off(signal, stop);
		}
	} catch (error) {
		logger(`service: could not start: ${(error as Error).message}`);
		return 1;
	} finally {
		if (logging) await new Promise((resolve) => log.end(resolve));
	}
}

/**
 * Start `camouwolf service run` detached, outliving this command. DEBUG is
 * left out: Playwright's own tracing would print the browser's proxy switch.
 */
export function spawnService(root: string, logFile: string): void {
	// The service resolves it too; checked here, a missing one fails at once.
	browserExecutable();
	const { DEBUG: _debug, ...env } = process.env;
	spawn(
		process.execPath,
		[
			fileURLToPath(new URL("./cli.js", import.meta.url)),
			"service",
			"run",
			"--root",
			root,
			"--log",
			logFile,
		],
		{ detached: true, stdio: "ignore", env },
	).unref();
}

/**
 * A request to the service: straight to 127.0.0.1 through no proxy, never
 * following a redirect, its answer at most 64 KB of JSON.
 */
export function serviceRequest(
	service: ServiceState,
	method: string,
	pathname: string,
	timeoutMs = 5000,
): Promise<{ status: number; body: unknown }> {
	return new Promise((resolve, reject) => {
		const request = http.request(
			{
				host: "127.0.0.1",
				port: service.port,
				path: pathname,
				method,
				// Its own agent: the global one may go through NODE_USE_ENV_PROXY's proxy.
				agent: false,
				headers: { [TOKEN_HEADER]: service.token },
				timeout: timeoutMs,
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size <= ANSWER_LIMIT) return void chunks.push(chunk);
					response.destroy();
					reject(new Error("The service's answer is too large."));
				});
				response.once("error", reject);
				response.once("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					try {
						resolve({
							status: response.statusCode ?? 0,
							body: text ? JSON.parse(text) : undefined,
						});
					} catch {
						reject(new Error("The service's answer is not JSON."));
					}
				});
			},
		);
		request.once("timeout", () =>
			request.destroy(new Error("The service did not answer in time.")),
		);
		request.once("error", reject);
		request.end();
	});
}

/** Whether a service exists for `root`, and whether it can be used. */
export async function serviceStatus(
	root = DEFAULT_ROOT,
): Promise<ServiceStatus> {
	if (!lockHeld(path.join(root, LOCK_FILE))) return { state: "absent" };
	const service = await recordedService(root);
	if (service) {
		const health = await healthOf(service);
		if (health) return { state: "running", service, health };
	}
	return { state: "unresponsive", pid: service?.pid };
}

async function recordedService(root: string): Promise<ServiceState | null> {
	try {
		return stateShape.parse(
			JSON.parse(await fs.readFile(path.join(root, SERVICE_FILE), "utf8")),
		);
	} catch {
		return null;
	}
}

/** `service`'s health, when the answer names it: another server may have its port since. */
async function healthOf(service: ServiceState): Promise<ServiceHealth | null> {
	try {
		const { status, body } = await serviceRequest(
			service,
			"GET",
			"/api/health",
		);
		const health = healthShape.safeParse(body);
		return status === 200 &&
			health.success &&
			health.data.pid === service.pid &&
			health.data.startedAt === service.startedAt
			? health.data
			: null;
	} catch {
		return null;
	}
}

/**
 * The running service. Once no service holds the lock, as after one has
 * stopped, one is started in the background.
 */
export async function ensureService({
	root = DEFAULT_ROOT,
	logFile = DEFAULT_LOG,
	start = spawnService,
	timeoutMs = 30_000,
}: {
	root?: string;
	logFile?: string;
	start?: (root: string, logFile: string) => void;
	timeoutMs?: number;
} = {}): Promise<ServiceState> {
	const deadline = Date.now() + timeoutMs;
	let started = false;
	for (;;) {
		const status = await serviceStatus(root);
		if (status.state === "running") return status.service;
		if (status.state === "absent" && !started) {
			start(root, logFile);
			started = true;
		}
		if (Date.now() > deadline)
			throw new Error(
				status.state === "unresponsive"
					? `A service holds the lock and does not answer${status.pid ? ` (pid ${status.pid})` : ""}; ${logFile} has its log.`
					: `The service did not start within ${timeoutMs / 1000} s; ${logFile} has its log.`,
			);
		await sleep(100);
	}
}

/**
 * Open the management page in the default browser with a one-time code,
 * which the page exchanges for the token: the token is in no URL or argv.
 */
export async function openUi({
	open = (url: string) =>
		promisify(execFile)("/usr/bin/open", [url]).then(() => undefined),
	...options
}: Parameters<typeof ensureService>[0] & {
	open?: (url: string) => Promise<void>;
} = {}): Promise<number> {
	const service = await ensureService(options);
	const { status, body } = await serviceRequest(
		service,
		"POST",
		"/api/session/code",
	);
	const code = (body as { code?: unknown } | undefined)?.code;
	if (status !== 200 || typeof code !== "string")
		throw new Error(`The service gave no sign-in code (HTTP ${status}).`);
	try {
		await open(`http://127.0.0.1:${service.port}/#code=${code}`);
	} catch {
		// The opener's error quotes its command line, the code with it.
		throw new Error("Could not open the page in the default browser.");
	}
	return service.port;
}

/**
 * Stop the running service, and wait until that instance is gone: its lock
 * free, or held by a service started since.
 */
export async function stopService({
	root = DEFAULT_ROOT,
	timeoutMs = 120_000,
}: {
	root?: string;
	timeoutMs?: number;
} = {}): Promise<StopOutcome | null> {
	const status = await serviceStatus(root);
	if (status.state === "absent") return null;
	if (status.state === "unresponsive")
		throw new Error(
			`A service holds the lock and does not answer${status.pid ? ` (pid ${status.pid})` : ""}: it is stopping, or stuck.`,
		);
	const { pid, startedAt } = status.health;
	const { status: code, body } = await serviceRequest(
		status.service,
		"POST",
		"/api/service/stop",
		timeoutMs,
	);
	if (code !== 200)
		throw new Error(`The service refused to stop (HTTP ${code}).`);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (!lockHeld(path.join(root, LOCK_FILE))) break;
		const now = await recordedService(root);
		if (now && (now.pid !== pid || now.startedAt !== startedAt)) break;
		if (Date.now() > deadline)
			throw new Error(
				`The service did not finish stopping within ${timeoutMs / 1000} s.`,
			);
		await sleep(100);
	}
	return body as StopOutcome;
}
