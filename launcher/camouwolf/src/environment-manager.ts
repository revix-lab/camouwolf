/**
 * The one writer of saved environments: create, launch, stop, check, update
 * and delete, one at a time per environment. A state lives in memory only, so
 * every environment is stopped when a manager starts.
 */
import { EventEmitter } from "node:events";
import type { BrowserContext } from "playwright-core";
import {
	keepProxyPassword,
	type ProxyConfig,
	parseProxy,
	shownProxy,
} from "../../core/src/ip.js";
import {
	browserPidOf,
	endProcessGroup,
	profileHolder,
} from "./browser-process.js";
import {
	type Environment,
	EnvironmentStore,
	type UnreadableEnvironment,
} from "./environment-store.js";
import { ExitMoved, IdentityDrift, InvalidProxy } from "./exceptions.js";
import { Camouwolf, type NewBrowserOptions } from "./sync_api.js";
import {
	type CreateIdentityOptions,
	canonicalIp,
	checkExit,
	createIdentity,
	type IdentityLaunch,
	identityLaunchOf,
} from "./utils.js";
import { isPlainObject } from "./values.js";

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
	| { state: EnvironmentState; exit: IdentityLaunch["exit"] }
	| { needsConfirm: string[] };

/**
 * `state`: the environment's state does not allow it. `moved`: its exit left
 * its region. `in-use`: a browser this manager did not launch holds its
 * profile. `invalid`: the proxy given is not one. `failed`: anything else;
 * behind a proxy, the message is fixed and names only the error's class.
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
	/** Gets state changes, never proxy data. */
	logger?: (line: string) => void;
	/** How long stop() waits for a graceful close before ending the processes. */
	closeTimeoutMs?: number;
}

interface Browser {
	context: BrowserContext;
	/** Leads the process group of the browser and its helpers. */
	pid: number;
	exit: IdentityLaunch["exit"];
	closed: boolean;
}

/**
 * One environment's lifecycle: its state, set when an operation is accepted,
 * and its queue. Dropped once idle and stopped.
 */
interface Lifecycle {
	state: EnvironmentState;
	tail: Promise<unknown>;
	pending: number;
	browser?: Browser;
}

export class EnvironmentManager extends EventEmitter {
	readonly store: EnvironmentStore;
	private readonly launchEnvironment: LaunchEnvironment;
	private readonly logger: (line: string) => void;
	private readonly closeTimeoutMs: number;
	private readonly lifecycles = new Map<string, Lifecycle>();
	private closing = false;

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
		return this.lifecycles.get(id)?.state ?? "stopped";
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
		proxy: given,
		...identityOptions
	}: { name: string; memo?: string; proxy: ProxyConfig | false } & Omit<
		CreateIdentityOptions,
		"proxy"
	>): Promise<EnvironmentSummary> {
		const proxy = acceptedProxy(given, false);
		const identity = await guarded(proxy, "Could not create the identity", () =>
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
	 * Change the name or memo at any time, and the proxy only when stopped: a
	 * missing password keeps the saved one for the same account, `false` is
	 * direct, and an exit in another region is refused.
	 */
	async update(
		id: string,
		patch: { name?: string; memo?: string; proxy?: ProxyConfig | false },
	): Promise<EnvironmentSummary> {
		const lifecycle = this.lifecycle(id);
		if (patch.proxy !== undefined)
			this.requireStopped(id, lifecycle, "change its proxy");
		return this.queue(id, lifecycle, async () => {
			const environment = await this.store.read(id);
			if (patch.name !== undefined) environment.name = patch.name;
			if (patch.memo !== undefined) environment.memo = patch.memo;
			if (patch.proxy !== undefined) {
				const proxy = acceptedProxy(patch.proxy, environment.proxy);
				const exit = await guarded(proxy, "Could not look up the exit", () =>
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
	async check(id: string) {
		return this.queue(id, this.lifecycle(id), async () => {
			const { identity, proxy } = await this.store.read(id);
			return guarded(proxy, "Could not look up the exit", () =>
				checkExit(identity, proxy),
			);
		});
	}

	/**
	 * Start a stopped environment's browser. A changed host fact is launched
	 * only when `confirmDrift` names exactly the changed keys; otherwise they
	 * come back in `needsConfirm`.
	 */
	async launch(
		id: string,
		{
			confirmDrift,
			headless,
		}: { confirmDrift?: string[]; headless?: boolean } = {},
	): Promise<LaunchResult> {
		if (this.closing)
			throw new EnvironmentError("The manager is shutting down.", "state");
		const lifecycle = this.lifecycle(id);
		this.requireStopped(id, lifecycle, "launch it");
		lifecycle.state = "starting";
		const run = this.queue(id, lifecycle, async () => {
			try {
				return await this.start(id, lifecycle, confirmDrift, headless);
			} catch (error) {
				if (lifecycle.state === "starting") this.set(id, lifecycle, "stopped");
				throw error;
			}
		});
		// Announced once queued: a listener's stop then runs after the launch.
		this.set(id, lifecycle, "starting");
		return run;
	}

	/**
	 * Close the browser, then SIGKILL its process group. A stop whose group
	 * did not end stays stopping and can be run again.
	 */
	async stop(id: string): Promise<void> {
		const lifecycle = this.lifecycles.get(id);
		if (!lifecycle) return;
		return this.queue(id, lifecycle, async () => {
			const browser = lifecycle.browser;
			if (!browser) return;
			this.set(id, lifecycle, "stopping");
			let timer: NodeJS.Timeout | undefined;
			try {
				await Promise.race([
					browser.context.close(),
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
			try {
				await endProcessGroup(browser.pid, 5000);
			} catch (error) {
				throw new EnvironmentError((error as Error).message, "failed");
			}
			lifecycle.browser = undefined;
			this.set(id, lifecycle, "stopped");
		});
	}

	/**
	 * Stop every environment with an operation queued or running, then refuse
	 * new launches: for shutting down.
	 */
	async stopAll(): Promise<void> {
		this.closing = true;
		const ids = [...this.lifecycles]
			.filter(([, { state, pending }]) => state !== "stopped" || pending > 0)
			.map(([id]) => id);
		const results = await Promise.allSettled(ids.map((id) => this.stop(id)));
		const failed = ids.filter((_, i) => results[i].status === "rejected");
		if (failed.length)
			throw new EnvironmentError(
				`Environments ${failed.join(", ")} did not stop.`,
				"failed",
			);
	}

	/** Move a stopped environment, whose profile no browser holds, into the Trash. */
	async delete(id: string): Promise<string> {
		const lifecycle = this.lifecycle(id);
		this.requireStopped(id, lifecycle, "delete it");
		return this.queue(id, lifecycle, async () => {
			await refuseHolder(this.store.profilePath(id));
			let name = "environment";
			try {
				({ name } = await this.store.read(id));
			} catch {
				// An unreadable environment is deleted under its id alone.
			}
			return this.store.moveToTrash(id, name);
		});
	}

	private async start(
		id: string,
		lifecycle: Lifecycle,
		confirmDrift: string[] | undefined,
		headless: boolean | undefined,
	): Promise<LaunchResult> {
		const environment = await this.store.read(id);
		const userDataDir = await this.store.userDataDir(id);
		await refuseHolder(userDataDir);
		const launchOnce = () =>
			guarded(environment.proxy, "The browser did not start", () =>
				this.launchEnvironment({
					identity: environment.identity,
					proxy: environment.proxy,
					persistent_context: true,
					user_data_dir: userDataDir,
					...(headless === undefined ? {} : { headless }),
				}),
			);
		let context: BrowserContext;
		try {
			context = await launchOnce();
		} catch (error) {
			if (!(error instanceof IdentityDrift)) throw error;
			if (!sameKeys(confirmDrift, error.keys)) {
				this.set(id, lifecycle, "stopped");
				return { needsConfirm: error.keys };
			}
			environment.identity = {
				...environment.identity,
				configDigest: error.digest,
			};
			await this.store.write(environment);
			try {
				context = await launchOnce();
			} catch (again) {
				// A host fact changed again in between: ask again.
				if (!(again instanceof IdentityDrift)) throw again;
				this.set(id, lifecycle, "stopped");
				return { needsConfirm: again.keys };
			}
		}
		const outcome = identityLaunchOf(context);
		const pid = browserPidOf(context);
		if (!outcome || pid === undefined) {
			await context.close().catch(() => undefined);
			throw new EnvironmentError(
				"The launch did not report its browser process or its identity's exit",
				"failed",
			);
		}
		const browser: Browser = {
			context,
			pid,
			exit: outcome.exit,
			closed: false,
		};
		lifecycle.browser = browser;
		// A person closing the window is a normal stop, and nothing sets
		// running after it; a stop in progress finishes on its own.
		context.on("close", () => {
			browser.closed = true;
			if (lifecycle.browser !== browser || lifecycle.state === "stopping")
				return;
			lifecycle.browser = undefined;
			this.set(id, lifecycle, "stopped");
		});
		if (!browser.closed)
			this.set(
				id,
				lifecycle,
				"running",
				outcome.exit,
				this.sameExit(id, outcome.exit),
			);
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
				lifecycle,
				lifecycle.state,
				undefined,
				`The launch was not saved: ${(error as Error).message}`,
			);
		}
		return { state: lifecycle.state, exit: outcome.exit };
	}

	private sameExit(
		id: string,
		exit: IdentityLaunch["exit"],
	): string | undefined {
		const ip = canonicalIp(exit.ip);
		const others = [...this.lifecycles]
			.filter(
				([other, { state, browser }]) =>
					other !== id &&
					state === "running" &&
					browser &&
					canonicalIp(browser.exit.ip) === ip,
			)
			.map(([other]) => other);
		if (!others.length) return undefined;
		return `Environment ${id} leaves from the same IP as ${others.join(", ")}: a site can link them.`;
	}

	private lifecycle(id: string): Lifecycle {
		let lifecycle = this.lifecycles.get(id);
		if (!lifecycle) {
			lifecycle = { state: "stopped", tail: Promise.resolve(), pending: 0 };
			this.lifecycles.set(id, lifecycle);
		}
		return lifecycle;
	}

	/** Run `task` after every operation already accepted for `id`. */
	private queue<T>(
		id: string,
		lifecycle: Lifecycle,
		task: () => Promise<T>,
	): Promise<T> {
		lifecycle.pending++;
		const run = lifecycle.tail.then(task);
		lifecycle.tail = run
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => {
				lifecycle.pending--;
				this.release(id, lifecycle);
			});
		return run;
	}

	private release(id: string, lifecycle: Lifecycle): void {
		if (
			lifecycle.pending === 0 &&
			lifecycle.state === "stopped" &&
			!lifecycle.browser &&
			this.lifecycles.get(id) === lifecycle
		)
			this.lifecycles.delete(id);
	}

	private requireStopped(
		id: string,
		lifecycle: Lifecycle,
		action: string,
	): void {
		if (lifecycle.state === "stopped") return;
		this.release(id, lifecycle);
		throw new EnvironmentError(
			`Environment ${id} is ${lifecycle.state}: it must be stopped to ${action}.`,
			"state",
		);
	}

	private set(
		id: string,
		lifecycle: Lifecycle,
		state: EnvironmentState,
		exit?: IdentityLaunch["exit"],
		warning?: string,
	): void {
		lifecycle.state = state;
		const event: EnvironmentEvent = { type: "environment", id, state };
		if (exit) event.exit = exit;
		if (warning) event.warning = warning;
		this.logger(`environment ${id}: ${state}${warning ? `; ${warning}` : ""}`);
		this.emit("environment", event);
		this.release(id, lifecycle);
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
}

/** The proxy to save: `false` for direct, or a proxy that parses after a kept password. */
function acceptedProxy(
	given: unknown,
	stored: ProxyConfig | false,
): ProxyConfig | false {
	if (given === false) return false;
	if (!isPlainObject(given))
		throw new EnvironmentError(
			"An environment's proxy is a proxy, or false for a direct connection.",
			"invalid",
		);
	try {
		const proxy = keepProxyPassword(given as ProxyConfig, stored);
		parseProxy(proxy);
		return proxy;
	} catch (error) {
		// InvalidProxy's messages are fixed: they never quote the proxy.
		throw new EnvironmentError(
			error instanceof InvalidProxy ? error.message : "The proxy is not valid.",
			"invalid",
		);
	}
}

function sameKeys(confirmed: string[] | undefined, keys: string[]): boolean {
	if (!confirmed) return false;
	const set = new Set(confirmed);
	return set.size === new Set(keys).size && keys.every((key) => set.has(key));
}

async function refuseHolder(profile: string): Promise<void> {
	const holder = await profileHolder(profile);
	if (holder !== null)
		throw new EnvironmentError(
			`Another browser process (pid ${holder}) has this environment's profile open. ` +
				"Close it, then try again.",
			"in-use",
		);
}

/**
 * `task`, its failures as EnvironmentErrors. Behind a proxy the lower error's
 * message is dropped for a fixed one: its endpoint and account can be anywhere
 * in it, as a launch error quotes the browser's argv.
 */
async function guarded<T>(
	proxy: ProxyConfig | false,
	failure: string,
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
			proxy ? `${failure} (${name}).` : `${failure}: ${name}: ${message}`,
			"failed",
		);
	}
}
