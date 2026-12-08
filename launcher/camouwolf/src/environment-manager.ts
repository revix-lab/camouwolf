/**
 * The one writer of saved environments: create, launch, stop, check, update
 * and delete, one at a time per environment. A state lives in memory only, so
 * every environment is stopped when a manager starts.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { BrowserContext } from "playwright-core";
import {
	keepProxyPassword,
	type ProxyConfig,
	parseProxy,
	redactProxy,
	shownProxy,
} from "../../core/src/ip.js";
import {
	type Environment,
	EnvironmentStore,
	type UnreadableEnvironment,
} from "./environment-store.js";
import { ExitMoved, IdentityDrift } from "./exceptions.js";
import { Camouwolf, type NewBrowserOptions } from "./sync_api.js";
import {
	type CreateIdentityOptions,
	checkExit,
	createIdentity,
	type IdentityLaunch,
	identityLaunchOf,
} from "./utils.js";

export type EnvironmentState = "stopped" | "starting" | "running" | "stopping";

export interface EnvironmentEvent {
	type: "environment";
	id: string;
	state: EnvironmentState;
	exit?: IdentityLaunch["exit"];
	warning?: string;
}

/** An environment as it may be shown: its proxy without the password. */
export interface EnvironmentSummary
	extends Omit<Environment, "proxy" | "identity"> {
	proxy: Omit<ProxyConfig, "password"> | false;
	os: string;
	exit: Environment["identity"]["exit"];
	state: EnvironmentState;
}

export type LaunchResult =
	| { state: "running"; exit: IdentityLaunch["exit"] }
	| { needsConfirm: string[] };

/**
 * `state`: the environment is not in a state that allows it. `moved`: its
 * exit left its region. `in-use`: another browser holds its profile.
 * `failed`: anything else, its message cleared of proxy data.
 */
export class EnvironmentError extends Error {
	name = "EnvironmentError";
	constructor(
		message: string,
		readonly code: "state" | "moved" | "in-use" | "invalid" | "failed",
	) {
		super(message);
	}
}

export type LaunchEnvironment = (
	options: NewBrowserOptions & { persistent_context: true },
) => Promise<BrowserContext>;

export interface EnvironmentManagerOptions {
	store?: EnvironmentStore;
	launch?: LaunchEnvironment;
	/** Gets state changes and errors, never proxy data. */
	logger?: (line: string) => void;
	/** How long stop() waits for a graceful close before ending the processes. */
	closeTimeoutMs?: number;
}

const execFileAsync = promisify(execFile);

export class EnvironmentManager extends EventEmitter {
	readonly store: EnvironmentStore;
	private readonly launchEnvironment: LaunchEnvironment;
	private readonly logger: (line: string) => void;
	private readonly closeTimeoutMs: number;
	private readonly states = new Map<string, EnvironmentState>();
	private readonly contexts = new Map<string, BrowserContext>();
	private readonly exits = new Map<string, IdentityLaunch["exit"]>();
	private readonly queues = new Map<string, Promise<unknown>>();

	constructor({
		store = new EnvironmentStore(),
		launch = Camouwolf as LaunchEnvironment,
		logger = () => undefined,
		closeTimeoutMs = 10_000,
	}: EnvironmentManagerOptions = {}) {
		super();
		this.store = store;
		this.launchEnvironment = launch;
		this.logger = logger;
		this.closeTimeoutMs = closeTimeoutMs;
	}

	state(id: string): EnvironmentState {
		return this.states.get(id) ?? "stopped";
	}

	async list(): Promise<{
		environments: EnvironmentSummary[];
		unreadable: UnreadableEnvironment[];
	}> {
		const { environments, unreadable } = await this.store.list();
		return {
			environments: environments.map((environment) =>
				this.summary(environment),
			),
			unreadable,
		};
	}

	/** Draw an identity at `proxy`'s exit (`false`: direct) and save it. */
	async create({
		name,
		memo = "",
		proxy,
		...identityOptions
	}: { name: string; memo?: string; proxy: ProxyConfig | false } & Omit<
		CreateIdentityOptions,
		"proxy"
	>): Promise<EnvironmentSummary> {
		checkProxyOption(proxy);
		const identity = await redacting(proxy, () =>
			createIdentity({ ...identityOptions, proxy }),
		);
		const environment = await this.store.create({
			name,
			memo,
			proxy,
			identity,
		});
		return this.summary(environment);
	}

	/**
	 * Change the name or memo at any time, and the proxy only when stopped: an
	 * absent password keeps the saved one, `false` is direct, and an exit in
	 * another region is refused.
	 */
	update(
		id: string,
		patch: { name?: string; memo?: string; proxy?: ProxyConfig | false },
	): Promise<EnvironmentSummary> {
		return this.serial(id, async () => {
			const environment = await this.store.read(id);
			if (patch.name !== undefined) environment.name = patch.name;
			if (patch.memo !== undefined) environment.memo = patch.memo;
			if (patch.proxy !== undefined) {
				checkProxyOption(patch.proxy);
				this.require(id, "stopped", "change its proxy");
				const proxy =
					patch.proxy && keepProxyPassword(patch.proxy, environment.proxy);
				const exit = await redacting(proxy, () =>
					checkExit(environment.identity, proxy),
				);
				if (exit.verdict === "moved") {
					const from = environment.identity.exit;
					throw new EnvironmentError(
						`Through this proxy the exit is in ${exit.country} (${exit.timezone}), not ${from.country} (${from.timezone}). ` +
							"Create a new environment for that region.",
						"moved",
					);
				}
				environment.proxy = proxy;
			}
			await this.store.write(environment);
			return this.summary(environment);
		});
	}

	/** Where the environment's exit is now, through its proxy. */
	check(id: string) {
		return this.serial(id, async () => {
			const { identity, proxy } = await this.store.read(id);
			return redacting(proxy, () => checkExit(identity, proxy));
		});
	}

	/**
	 * Start the environment's browser. A changed host fact is launched only
	 * when `confirmDrift` names exactly the changed keys; otherwise they come
	 * back in `needsConfirm`. Launching a running environment returns it as it is.
	 */
	launch(
		id: string,
		{
			confirmDrift,
			headless,
		}: { confirmDrift?: string[]; headless?: boolean } = {},
	): Promise<LaunchResult> {
		return this.serial(id, async () => {
			const running = this.exits.get(id);
			if (this.state(id) === "running" && running)
				return { state: "running" as const, exit: running };
			const environment = await this.store.read(id);
			const userDataDir = await this.store.userDataDir(id);
			const holder = await profileHolder(userDataDir);
			if (holder !== null) {
				throw new EnvironmentError(
					`Another browser process (pid ${holder}) has this environment's profile open. ` +
						"Close it, then launch again.",
					"in-use",
				);
			}
			this.set(id, "starting");
			let context: BrowserContext;
			try {
				const started = await this.start(
					environment,
					userDataDir,
					confirmDrift,
					headless,
				);
				if ("needsConfirm" in started) {
					this.set(id, "stopped");
					return started;
				}
				context = started.context;
			} catch (error) {
				this.set(id, "stopped");
				throw error;
			}
			const outcome = identityLaunchOf(context);
			if (!outcome) {
				await context.close().catch(() => undefined);
				this.set(id, "stopped");
				throw new EnvironmentError(
					"The launch did not report its identity's exit",
					"failed",
				);
			}
			this.contexts.set(id, context);
			this.exits.set(id, outcome.exit);
			// A person closing the window is a normal stop.
			context.on("close", () => {
				if (this.contexts.get(id) !== context) return;
				this.contexts.delete(id);
				this.exits.delete(id);
				if (this.state(id) === "running") this.set(id, "stopped");
			});
			this.set(id, "running", outcome.exit, this.sameExit(id, outcome.exit));
			// Saved only once the browser has started.
			environment.lastUsedAt = new Date().toISOString();
			if (outcome.digest)
				environment.identity = {
					...environment.identity,
					configDigest: outcome.digest,
				};
			try {
				await this.store.write(environment);
			} catch (error) {
				// The browser is up; only the record of the launch is missing.
				this.set(
					id,
					"running",
					outcome.exit,
					`The launch was not saved: ${(error as Error).message}`,
				);
			}
			return { state: "running" as const, exit: outcome.exit };
		});
	}

	/** Close the browser, then end every process left on its profile. */
	stop(id: string): Promise<void> {
		return this.serial(id, async () => {
			const context = this.contexts.get(id);
			// A stop whose processes did not end stays stopping, and is retried.
			if (!context && this.state(id) !== "stopping") return;
			if (context) {
				this.set(id, "stopping");
				let timer: NodeJS.Timeout | undefined;
				try {
					await Promise.race([
						context.close(),
						new Promise((resolve) => {
							timer = setTimeout(resolve, this.closeTimeoutMs);
						}),
					]);
				} catch (error) {
					this.logger(
						`environment ${id}: close failed, ending its processes: ${(error as Error).name}`,
					);
				} finally {
					clearTimeout(timer);
				}
			}
			this.contexts.delete(id);
			this.exits.delete(id);
			await endProfileProcesses(await this.store.userDataDir(id));
			this.set(id, "stopped");
		});
	}

	/** Stop every environment not stopped, a launch still starting included. */
	async stopAll(): Promise<void> {
		const ids = [...this.states]
			.filter(([, state]) => state !== "stopped")
			.map(([id]) => id);
		await Promise.all(ids.map((id) => this.stop(id)));
	}

	/** Move a stopped environment into the Trash. */
	delete(id: string): Promise<string> {
		return this.serial(id, async () => {
			this.require(id, "stopped", "delete it");
			let name = "environment";
			try {
				({ name } = await this.store.read(id));
			} catch {
				// An unreadable environment is deleted under its id alone.
			}
			const target = await this.store.moveToTrash(id, name);
			this.states.delete(id);
			return target;
		});
	}

	private async start(
		environment: Environment,
		userDataDir: string,
		confirmDrift: string[] | undefined,
		headless: boolean | undefined,
	): Promise<{ context: BrowserContext } | { needsConfirm: string[] }> {
		const launchOnce = () =>
			redacting(environment.proxy, async () => ({
				context: await this.launchEnvironment({
					identity: environment.identity,
					proxy: environment.proxy,
					persistent_context: true,
					user_data_dir: userDataDir,
					...(headless === undefined ? {} : { headless }),
				}),
			}));
		try {
			return await launchOnce();
		} catch (error) {
			if (!(error instanceof IdentityDrift)) throw error;
			if (!sameKeys(confirmDrift, error.keys))
				return { needsConfirm: error.keys };
			environment.identity = {
				...environment.identity,
				configDigest: error.digest,
			};
			await this.store.write(environment);
			try {
				return await launchOnce();
			} catch (again) {
				// A host fact changed again in between: ask again.
				if (again instanceof IdentityDrift) return { needsConfirm: again.keys };
				throw again;
			}
		}
	}

	private sameExit(
		id: string,
		exit: IdentityLaunch["exit"],
	): string | undefined {
		const others = [...this.exits]
			.filter(([other, { ip }]) => other !== id && ip === exit.ip)
			.map(([other]) => other);
		if (!others.length) return undefined;
		return `Environment ${id} leaves from the same IP as ${others.join(", ")}: a site can link them.`;
	}

	private require(id: string, state: EnvironmentState, action: string): void {
		const now = this.state(id);
		if (now !== state)
			throw new EnvironmentError(
				`Environment ${id} is ${now}: stop it to ${action}.`,
				"state",
			);
	}

	private set(
		id: string,
		state: EnvironmentState,
		exit?: IdentityLaunch["exit"],
		warning?: string,
	): void {
		this.states.set(id, state);
		const event: EnvironmentEvent = { type: "environment", id, state };
		if (exit) event.exit = exit;
		if (warning) event.warning = warning;
		this.logger(`environment ${id}: ${state}${warning ? `; ${warning}` : ""}`);
		this.emit("environment", event);
	}

	private summary(environment: Environment): EnvironmentSummary {
		const { identity, proxy, ...rest } = environment;
		return {
			...rest,
			proxy: shownProxy(proxy),
			os: identity.os,
			exit: identity.exit,
			state: this.state(environment.id),
		};
	}

	/** Run `task` after every earlier one queued for `id`. */
	private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
		const run = (this.queues.get(id) ?? Promise.resolve()).then(task, task);
		this.queues.set(
			id,
			run.catch(() => undefined),
		);
		return run;
	}
}

/** Refuse a proxy before anything looks it up; InvalidProxy never quotes one. */
function checkProxyOption(proxy: ProxyConfig | false | null | undefined): void {
	if (proxy === null || proxy === undefined)
		throw new EnvironmentError(
			"An environment's proxy is a proxy, or false for a direct connection.",
			"invalid",
		);
	if (proxy === false) return;
	try {
		parseProxy(proxy);
	} catch (error) {
		throw new EnvironmentError((error as Error).message, "invalid");
	}
}

function sameKeys(confirmed: string[] | undefined, keys: string[]): boolean {
	if (!confirmed) return false;
	const set = new Set(confirmed);
	return set.size === new Set(keys).size && keys.every((key) => set.has(key));
}

/**
 * `task`, its error cleared of `proxy`'s endpoint and account: a launch error
 * quotes the browser's argv, and a lookup error its address.
 */
async function redacting<T>(
	proxy: ProxyConfig | false,
	task: () => Promise<T>,
): Promise<T> {
	try {
		return await task();
	} catch (error) {
		if (error instanceof ExitMoved) {
			const { from, to } = error;
			throw new EnvironmentError(
				`The exit moved from ${from.country} (${from.timezone}) to ${to.country} (${to.timezone}). ` +
					"Create a new environment for this region.",
				"moved",
			);
		}
		if (error instanceof IdentityDrift || error instanceof EnvironmentError)
			throw error;
		const { name, message } =
			error instanceof Error ? error : new Error(String(error));
		throw new EnvironmentError(
			redactProxy(`${name}: ${message}`, proxy),
			"failed",
		);
	}
}

/**
 * The browser's processes on `profile`: each has `--user-data-dir=<profile>`,
 * and its Crashpad handlers `--database=<real path>/Crashpad`.
 */
async function profileProcesses(profile: string): Promise<number[]> {
	const flags = [...new Set([profile, await fs.realpath(profile)])].flatMap(
		(dir) => [`--user-data-dir=${dir}`, `--database=${dir}/Crashpad`],
	);
	const holds = (command: string) =>
		flags.some((flag) => {
			const at = command.indexOf(flag);
			return at >= 0 && /^(?: |$)/.test(command.slice(at + flag.length));
		});
	const { stdout } = await execFileAsync("/bin/ps", [
		"-axww",
		"-o",
		"pid=,command=",
	]);
	return stdout
		.split("\n")
		.map((line) => line.trim().match(/^(\d+) (.*)$/))
		.filter((match) => match && holds(match[2]))
		.map((match) => Number(match?.[1]));
}

/** The live browser process holding `profile`'s SingletonLock, if any. */
async function profileHolder(profile: string): Promise<number | null> {
	let lock: string;
	try {
		lock = await fs.readlink(path.join(profile, "SingletonLock"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	// Chromium's lock names `<hostname>-<pid>`.
	const pid = Number(lock.slice(lock.lastIndexOf("-") + 1));
	return (await profileProcesses(profile)).includes(pid) ? pid : null;
}

/** SIGKILL every process on `profile`, and prove none is left. */
async function endProfileProcesses(profile: string): Promise<void> {
	const deadline = Date.now() + 5000;
	for (;;) {
		const pids = await profileProcesses(profile);
		if (!pids.length) return;
		if (Date.now() > deadline)
			throw new EnvironmentError(
				`Browser processes ${pids.join(", ")} did not end`,
				"failed",
			);
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
