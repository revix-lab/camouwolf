/**
 * The service's process and its clients: `camouwolf service run` is the
 * service; `ui`, `service start`, `stop` and `status` find it through
 * service.json and use it only once it answers with that file's token.
 */
import { execFile, spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { userConfigDir } from "../../core/src/host.js";
import { PRODUCT } from "./product.js";
import {
	SERVICE_FILE,
	type ServiceOptions,
	type ServiceState,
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

const stateShape = z
	.object({
		pid: z.number().int(),
		port: z.number().int().min(1).max(65535),
		token: z.string().min(1),
		startedAt: z.string(),
	})
	.strict();

/**
 * Run the service in this process until stop, SIGTERM or SIGINT, logging to
 * `logFile`, and return its exit code: 0 when another service holds the lock.
 */
export async function runService(
	options: ServiceOptions & { logFile: string },
): Promise<number> {
	fsSync.mkdirSync(path.dirname(options.logFile), {
		recursive: true,
		mode: 0o700,
	});
	const log = fsSync.createWriteStream(options.logFile, {
		flags: "a",
		mode: 0o600,
	});
	const logger = (line: string) =>
		void log.write(`${new Date().toISOString()} ${line}\n`);
	try {
		const service = await startService({ ...options, logger });
		if (!service) {
			logger("service: another service holds the lock");
			return 0;
		}
		const stop = () => void service.shutdown();
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
		try {
			return await service.closed;
		} finally {
			process.off("SIGTERM", stop);
			process.off("SIGINT", stop);
		}
	} catch (error) {
		logger(`service: could not start: ${(error as Error).message}`);
		return 1;
	} finally {
		await new Promise((resolve) => log.end(resolve));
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

/** The service named in `root`'s service.json, when it answers with its token. */
export async function runningService(
	root: string,
): Promise<ServiceState | null> {
	let state: ServiceState;
	try {
		state = stateShape.parse(
			JSON.parse(await fs.readFile(path.join(root, SERVICE_FILE), "utf8")),
		);
	} catch {
		return null;
	}
	try {
		const response = await serviceFetch(state, "GET", "/api/health");
		if (!response.ok) return null;
		// Another server may have the port since; only this service names itself so.
		const health = (await response.json()) as Partial<ServiceState>;
		return health.pid === state.pid && health.startedAt === state.startedAt
			? state
			: null;
	} catch {
		return null;
	}
}

export function serviceFetch(
	state: ServiceState,
	method: string,
	pathname: string,
): Promise<Response> {
	return fetch(`http://127.0.0.1:${state.port}${pathname}`, {
		method,
		headers: { [TOKEN_HEADER]: state.token },
		signal: AbortSignal.timeout(5000),
	});
}

/** The running service, started in the background first when none answers. */
export async function ensureService({
	root = DEFAULT_ROOT,
	logFile = DEFAULT_LOG,
	start = spawnService,
	timeoutMs = 15_000,
}: {
	root?: string;
	logFile?: string;
	start?: (root: string, logFile: string) => void;
	timeoutMs?: number;
} = {}): Promise<ServiceState> {
	const running = await runningService(root);
	if (running) return running;
	start(root, logFile);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		const state = await runningService(root);
		if (state) return state;
		if (Date.now() > deadline)
			throw new Error(
				`The service did not answer within ${timeoutMs / 1000} s. ` +
					`One holding the lock without answering is in ${path.join(root, SERVICE_FILE)}; ${logFile} has the log.`,
			);
	}
}

/** Open the management page in the default browser, the token in the fragment only. */
export async function openUi({
	open = (url: string) =>
		promisify(execFile)("/usr/bin/open", [url]).then(() => undefined),
	...options
}: Parameters<typeof ensureService>[0] & {
	open?: (url: string) => Promise<void>;
} = {}): Promise<number> {
	const { port, token } = await ensureService(options);
	await open(`http://127.0.0.1:${port}/#token=${token}`);
	return port;
}

/** Ask the service to shut down and wait until it has; false when none answered. */
export async function stopService({
	root = DEFAULT_ROOT,
	timeoutMs = 60_000,
}: {
	root?: string;
	timeoutMs?: number;
} = {}): Promise<boolean> {
	const state = await runningService(root);
	if (!state) return false;
	const response = await serviceFetch(state, "POST", "/api/service/stop");
	if (response.status !== 202)
		throw new Error(`The service refused to stop (HTTP ${response.status}).`);
	const deadline = Date.now() + timeoutMs;
	// It removes service.json last, after every environment has stopped.
	while (fsSync.existsSync(path.join(root, SERVICE_FILE))) {
		if (Date.now() > deadline)
			throw new Error(
				`The service did not finish stopping within ${timeoutMs / 1000} s.`,
			);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return true;
}

export async function serviceStatus(
	root = DEFAULT_ROOT,
): Promise<
	| { running: false }
	| { running: true; port: number; pid: number; environments: number }
> {
	const state = await runningService(root);
	if (!state) return { running: false };
	const response = await serviceFetch(state, "GET", "/api/environments");
	if (!response.ok)
		throw new Error(
			`The service could not list environments (HTTP ${response.status}).`,
		);
	const { environments } = (await response.json()) as {
		environments: { state: string }[];
	};
	return {
		running: true,
		port: state.port,
		pid: state.pid,
		environments: environments.filter(({ state }) => state === "running")
			.length,
	};
}
