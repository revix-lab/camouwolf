/**
 * The service's process and its clients: `dcodebrowser service run` is the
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
const CANCEL_WAIT_MS = 2000;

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
 * Why `what` must not run with this environment's debug output, if it must
 * not. Both variables are read as their modules load, so neither can be
 * cleared once running; the detached service is started without them.
 */
export function debugRefusal(what: string): string | undefined {
	for (const [name, why] of [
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
			return `Unset ${name} to run ${what}: ${why}.`;
	return undefined;
}

/**
 * Run the service in this process until a stop request, SIGTERM, SIGINT or
 * SIGHUP, logging to `logFile`, and return its exit code: 0 when another
 * service holds the lock or the service was cancelled. `client`: started by
 * spawnService, over whose IPC channel it can be cancelled until published.
 */
export async function runService(
	options: ServiceOptions & { logFile: string; client?: boolean },
): Promise<number> {
	const debugging = debugRefusal("the service");
	if (debugging) throw new Error(debugging);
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
				`dcodebrowser service: logging stopped (${(error as NodeJS.ErrnoException).code ?? errorClass(error)}).\n`,
			);
		logging = false;
	});
	const logger = (line: string) => {
		if (logging) log.write(`${new Date().toISOString()} ${line}\n`);
	};
	// A signal before the service is published cancels it; after, shuts it down.
	const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
	const cancel = new AbortController();
	let service: Service | null = null;
	const stop = () => {
		cancel.abort();
		void service?.shutdown();
	};
	for (const signal of signals) process.on(signal, stop);
	// The client that started this holds a channel to it until it is published:
	// a cancel on it, or its closing as the client dies, cancels this.
	const started = options.client === true;
	if (started) {
		process.on("message", (message) => {
			if (message === "cancel") cancel.abort();
		});
		process.once("disconnect", () => cancel.abort());
		// Closed before this listened, as by a client that has already gone.
		if (!process.connected) cancel.abort();
	}
	try {
		const starting = startService({
			...options,
			logger,
			signal: cancel.signal,
		});
		// The client hears once whether this serves, then lets go of it:
		// `failed` when it does not and could not start or clean up.
		if (started)
			void starting
				.then(
					(running) => (running ? "published" : "cancelled"),
					() => "failed",
				)
				.then((answer) => {
					if (process.connected)
						process.send?.(answer, () => {
							if (process.connected) process.disconnect();
						});
				});
		service = await starting;
		if (!service) {
			logger(
				cancel.signal.aborted
					? "service: cancelled"
					: "service: another service holds the lock",
			);
			return 0;
		}
		return await service.closed;
	} catch (error) {
		logger(`service: could not start: ${(error as Error).message}`);
		return 1;
	} finally {
		for (const signal of signals) process.off(signal, stop);
		if (logging) await new Promise((resolve) => log.end(resolve));
	}
}

/**
 * A service process a client started. Only the process decides whether it
 * serves: `cancel` asks it to give up unless it already does, waits up to
 * `waitMs` for its answer, then lets go of it. A process let go of before it
 * serves gives up by itself.
 */
export interface StartedService {
	cancel(waitMs: number): Promise<StartAnswer | "silent">;
}

/** A started process's one answer: it serves, it does not, or it failed to start or clean up. */
type StartAnswer = "published" | "cancelled" | "failed";
const START_ANSWERS: readonly unknown[] = ["published", "cancelled", "failed"];

/**
 * Start `dcodebrowser service run` detached, outliving this command, over an IPC
 * channel it closes once published. DEBUG and NODE_DEBUG are left out: their
 * output would print the browser's proxy.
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
			"--client",
			"--root",
			root,
			"--log",
			logFile,
		],
		{ detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env },
	);
	child.unref();
	// The child says once whether it serves; gone without a word, it does not.
	const answer = new Promise<StartAnswer>((resolve) => {
		child.on("message", (message) => {
			if (START_ANSWERS.includes(message)) resolve(message as StartAnswer);
		});
		child.once("disconnect", () => resolve("cancelled"));
		child.once("error", () => resolve("cancelled"));
	});
	return {
		cancel: async (waitMs) => {
			if (child.connected) child.send("cancel", () => undefined);
			const result = await Promise.race([
				answer,
				sleep(waitMs, "silent" as const, { ref: false }),
			]);
			if (child.connected) child.disconnect();
			return result;
		},
	};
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
 * outcome, every service process this call started is cancelled, so none that
 * has not served yet becomes the service later, after this call has given up
 * or a stop; one that serves already answers so and is left alone.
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
	let startedAt = -Infinity;
	try {
		for (;;) {
			const status = await serviceStatus(
				root,
				Math.min(5000, deadline - Date.now()),
			);
			if (status.state === "running") return status.service;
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
		const answers = await Promise.all(
			started.map((child) => child.cancel(CANCEL_WAIT_MS)),
		);
		const silent = answers.filter((answer) => answer === "silent").length;
		if (silent)
			process.stderr.write(
				`dcodebrowser: ${silent} service process(es) did not answer a cancel within ${CANCEL_WAIT_MS / 1000} s; released, they give up by themselves.\n`,
			);
		const failed = answers.filter((answer) => answer === "failed").length;
		if (failed)
			process.stderr.write(
				`dcodebrowser: ${failed} service process(es) failed to start or to remove their files; ${logFile} has why.\n`,
			);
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
 * free, or held by a service started since. The outcome is the service's own
 * answer, sent once it has stopped its environments and removed its files.
 */
export async function stopService({
	root = DEFAULT_ROOT,
	timeoutMs = 120_000,
}: {
	root?: string;
	timeoutMs?: number;
} = {}): Promise<StopOutcome | null> {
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
	return body as StopOutcome;
}
