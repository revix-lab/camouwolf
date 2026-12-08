/**
 * The service's process and its clients: `camouwolf service run` is the
 * service; `ui`, `service start`, `stop` and `status` find it. The lock says
 * whether a service exists; health with service.json's token says whether it
 * can be used.
 */
import { execFile, spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { userConfigDir } from "../../core/src/host.js";
import { errorClass } from "./environment-manager.js";
import { PRODUCT } from "./product.js";
import {
	LOCK_FILE,
	lockHeld,
	type Service,
	type ServiceOptions,
	type StopOutcome,
	startService,
} from "./service.js";
import {
	healthOf,
	recordedService,
	type ServiceHealth,
	type ServiceState,
	serviceRequest,
} from "./service-client.js";
import { browserExecutable } from "./utils.js";

export { serviceRequest } from "./service-client.js";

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

/**
 * Run the service in this process until a stop request, SIGTERM, SIGINT or
 * SIGHUP, logging to `logFile`, and return its exit code: 0 when another
 * service holds the lock.
 */
export async function runService(
	options: ServiceOptions & { logFile: string },
): Promise<number> {
	// Both are read as their modules load, before this runs, so neither can be
	// cleared here; the detached service is started without them.
	for (const [name, what] of [
		[
			"DEBUG",
			"Playwright's debug tracing would log the browser's proxy switch",
		],
		[
			"NODE_DEBUG",
			"Node's debug output would print the browser's environment, with its proxy",
		],
	])
		if (process.env[name]?.trim())
			throw new Error(`Unset ${name} to run the service: ${what}.`);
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
	// Handled from before the lock is taken: a signal while starting, as from
	// the client that started this one, shuts down once started.
	const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
	let stopping = false;
	let service: Service | null = null;
	const stop = () => {
		stopping = true;
		void service?.shutdown();
	};
	for (const signal of signals) process.on(signal, stop);
	try {
		service = await startService({ ...options, logger });
		if (!service) {
			logger("service: another service holds the lock");
			return 0;
		}
		if (stopping) void service.shutdown();
		return await service.closed;
	} catch (error) {
		logger(`service: could not start: ${(error as Error).message}`);
		return 1;
	} finally {
		for (const signal of signals) process.off(signal, stop);
		if (logging) await new Promise((resolve) => log.end(resolve));
	}
}

/** A service process a client started, which it ends unless it is the service. */
export interface StartedService {
	pid?: number;
	end(): void;
}

/**
 * Start `camouwolf service run` detached, outliving this command. DEBUG and
 * NODE_DEBUG are left out: their output would print the browser's proxy.
 */
export function spawnService(root: string, logFile: string): StartedService {
	// The service resolves it too; checked here, a missing one fails at once.
	browserExecutable();
	const { DEBUG: _debug, NODE_DEBUG: _nodeDebug, ...env } = process.env;
	const child = spawn(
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
	);
	child.unref();
	// ChildProcess.kill signals nothing once the child has been reaped.
	return { pid: child.pid, end: () => void child.kill("SIGTERM") };
}

/** Whether a service exists for `root`, and whether it can be used. */
export async function serviceStatus(
	root = DEFAULT_ROOT,
	timeoutMs = 5000,
): Promise<ServiceStatus> {
	if (!lockHeld(path.join(root, LOCK_FILE))) return { state: "absent" };
	const service = await recordedService(root);
	if (service) {
		const health = await healthOf(service, timeoutMs);
		if (health) return { state: "running", service, health };
	}
	return { state: "unresponsive", pid: service?.pid };
}

/**
 * The running service. Whenever no service holds the lock, as after one has
 * stopped or a start lost its turn, one is started in the background, at most
 * once a second: a start takes about that long to take the lock. Whatever the
 * outcome, every service process this call started is ended but the one it
 * returns, so none becomes the service later, after this call has given up
 * or a stop.
 */
export async function ensureService({
	root = DEFAULT_ROOT,
	logFile = DEFAULT_LOG,
	start = spawnService,
	timeoutMs = 30_000,
}: {
	root?: string;
	logFile?: string;
	start?: (root: string, logFile: string) => StartedService;
	timeoutMs?: number;
} = {}): Promise<ServiceState> {
	const deadline = Date.now() + timeoutMs;
	const started: StartedService[] = [];
	// null, not undefined: a child that never got a pid must never match it.
	let kept: number | null = null;
	let startedAt = -Infinity;
	try {
		for (;;) {
			const status = await serviceStatus(
				root,
				Math.min(5000, deadline - Date.now()),
			);
			if (status.state === "running") {
				kept = status.service.pid;
				return status.service;
			}
			const left = deadline - Date.now();
			if (left <= 0)
				throw new Error(
					status.state === "unresponsive"
						? `A service holds the lock and does not answer${status.pid ? ` (pid ${status.pid})` : ""}; ${logFile} has its log.`
						: `The service did not start within ${timeoutMs / 1000} s; ${logFile} has its log.`,
				);
			if (status.state === "absent" && Date.now() - startedAt >= 1000) {
				started.push(start(root, logFile));
				startedAt = Date.now();
			}
			await sleep(Math.min(100, left));
		}
	} finally {
		for (const child of started) if (child.pid !== kept) child.end();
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
} = {}): Promise<(StopOutcome & { filesLeft: boolean }) | null> {
	const deadline = Date.now() + timeoutMs;
	const status = await serviceStatus(root, Math.min(5000, timeoutMs));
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
		deadline - Date.now(),
	);
	if (code !== 200)
		throw new Error(`The service refused to stop (HTTP ${code}).`);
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
	// The service removes service.json before it frees the lock; one still
	// naming it could not be removed.
	const left = await recordedService(root);
	return {
		...(body as StopOutcome),
		filesLeft: left?.pid === pid && left.startedAt === startedAt,
	};
}
