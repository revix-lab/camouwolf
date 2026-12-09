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
	proxyFields,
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
import { DCodeBrowser, type NewBrowserOptions } from "./sync_api.js";
import {
	browserExecutable,
	type CreateIdentityOptions,
	canonicalIp,
	checkExit,
	createIdentity,
	type ExitCheck,
	type IdentityLaunch,
	identityLaunchOf,
	utilsDeps,
} from "./utils.js";
import { isPlainObject } from "./values.js";

export type EnvironmentState = "stopped" | "starting" | "running" | "stopping";

export interface EnvironmentEvent {
	type: "environment";
	id: string;
	state: EnvironmentState;
	exit?: IdentityLaunch["exit"];
	warning?: string;
	/** Set when what `list()` shows changed, not only the state. */
	change?: "created" | "updated" | "deleted";
}

/** An environment as it may be shown: its proxy without the password, no canvas token. */
export interface EnvironmentSummary
	extends Omit<Environment, "proxy" | "identity" | "canvasToken"> {
	proxy: Omit<ProxyConfig, "password"> | false;
	os: string;
	exit: Environment["identity"]["exit"];
	state: EnvironmentState;
}

export type LaunchResult =
	| { state: EnvironmentState; exit: IdentityLaunch["exit"] }
	| { needsConfirm: string[] };

/**
 * `missing`: the store has no such environment. `state`: its state does not
 * allow it. `moved`: its exit left
 * its region. `in-use`: a browser this manager did not launch holds its
 * profile. `invalid`: the proxy given is not one. `failed`: anything else;
 * behind a proxy, the message is fixed and names only the error's class.
 */
export class EnvironmentError extends Error {
	name = "EnvironmentError";
	constructor(
		message: string,
		readonly code:
			| "missing"
			| "state"
			| "moved"
			| "in-use"
			| "held"
			| "invalid"
			| "failed",
		/** For stopAll: the environments that did not stop. */
		readonly ids: string[] = [],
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
	/** The browser to launch and draw for; DCODEBROWSER_EXECUTABLE_PATH without it. */
	executable_path?: string;
	/** Gets state changes, never proxy data. */
	logger?: (line: string) => void;
	/** How long stop() waits for a graceful close before ending the processes. */
	closeTimeoutMs?: number;
}

interface Browser {
	context: BrowserContext;
	/** Launched with no window. */
	headless: boolean;
	/** Leads the process group of the browser and its helpers. */
	pid: number;
	/** Unset only for a launch that failed to report it, which is being reaped. */
	exit?: IdentityLaunch["exit"];
	closed: boolean;
}

/**
 * One environment's lifecycle: its state, set when an operation is accepted,
 * and its queue. Dropped once idle and stopped, which means its browser's
 * process group is gone.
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
	private readonly executablePath: string | undefined;
	private readonly logger: (line: string) => void;
	private readonly closeTimeoutMs: number;
	private readonly lifecycles = new Map<string, Lifecycle>();
	/** Every operation accepted and not finished, registered when accepted. */
	private readonly operations = new Set<Promise<unknown>>();
	private closing = false;

	constructor({
		store = new EnvironmentStore(),
		launch = DCodeBrowser as LaunchEnvironment,
		executable_path,
		logger = () => undefined,
		closeTimeoutMs = 10_000,
	}: EnvironmentManagerOptions = {}) {
		super();
		this.store = store;
		this.launchEnvironment = launch;
		this.executablePath = executable_path;
		this.logger = logger;
		this.closeTimeoutMs = closeTimeoutMs;
	}

	state(id: string): EnvironmentState {
		return this.lifecycles.get(id)?.state ?? "stopped";
	}

	/** How many environments are running, from memory: the store is not read. */
	runningCount(): number {
		return [...this.lifecycles.values()].filter(
			({ state }) => state === "running",
		).length;
	}

	/** Accepted and tracked as any other: its first run recovers the store. */
	list(): Promise<{
		environments: EnvironmentSummary[];
		unreadable: UnreadableEnvironment[];
	}> {
		return this.accept(async () => {
			const { environments, unreadable } = await this.store.list();
			return {
				environments: environments.map((environment) =>
					this.summary(environment),
				),
				unreadable,
			};
		});
	}

	/** Draw an identity at `proxy`'s exit (`false`: direct) and save it. */
	create({
		name,
		memo = "",
		proxy: given,
		canvasNoise = false,
		...identityOptions
	}: {
		name: string;
		memo?: string;
		proxy: ProxyConfig | false;
		canvasNoise?: boolean;
	} & Omit<
		CreateIdentityOptions,
		"proxy" | "executable_path"
	>): Promise<EnvironmentSummary> {
		return this.accept(async () => {
			const proxy = acceptedProxy(given, false);
			const identity = await guarded(
				proxy,
				"Could not create the identity",
				() =>
					createIdentity({
						...identityOptions,
						proxy,
						executable_path: this.executablePath,
					}),
			);
			const { environment, warning } = await this.store.create({
				name,
				memo,
				proxy,
				identity,
				canvasNoise,
				...(canvasNoise ? { canvasToken: utilsDeps.farblingToken() } : {}),
			});
			this.announce(environment.id, "stopped", undefined, warning, "created");
			return this.summary(environment);
		});
	}

	/**
	 * Change the name or memo at any time, and the proxy or canvas switch only
	 * when stopped: a missing password keeps the saved one for the same
	 * account, `false` is direct, and an exit in another region is refused.
	 * The canvas token, once made, is kept across turning the switch off and on.
	 */
	update(
		id: string,
		patch: {
			name?: string;
			memo?: string;
			proxy?: ProxyConfig | false;
			canvasNoise?: boolean;
		},
	): Promise<EnvironmentSummary> {
		return this.accept(async () => {
			const lifecycle = this.lifecycle(id);
			if (patch.proxy !== undefined)
				this.requireStopped(id, lifecycle, "change its proxy");
			if (patch.canvasNoise !== undefined)
				this.requireStopped(id, lifecycle, "change its canvas");
			return this.queue(id, lifecycle, async () => {
				const environment = await this.read(id);
				if (patch.name !== undefined) environment.name = patch.name;
				if (patch.memo !== undefined) environment.memo = patch.memo;
				if (patch.canvasNoise !== undefined) {
					environment.canvasNoise = patch.canvasNoise;
					if (patch.canvasNoise)
						environment.canvasToken ??= utilsDeps.farblingToken();
				}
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
				this.announce(id, this.state(id), undefined, undefined, "updated");
				return this.summary(environment);
			});
		});
	}

	/** Where the environment's exit is now, through its proxy. */
	check(id: string): Promise<ExitCheck> {
		return this.accept(async () =>
			this.queue(id, this.lifecycle(id), async () => {
				const { identity, proxy } = await this.read(id);
				return guarded(proxy, "Could not look up the exit", () =>
					checkExit(identity, proxy),
				);
			}),
		);
	}

	/**
	 * Start a stopped environment's browser. A changed host fact is launched
	 * only when `confirmDrift` names exactly the changed keys; otherwise they
	 * come back in `needsConfirm`.
	 */
	launch(
		id: string,
		{
			confirmDrift,
			headless,
		}: { confirmDrift?: string[]; headless?: boolean } = {},
	): Promise<LaunchResult> {
		return this.accept(async () => {
			const lifecycle = this.lifecycle(id);
			this.requireStopped(id, lifecycle, "launch it");
			lifecycle.state = "starting";
			const run = this.queue(id, lifecycle, async () => {
				try {
					return await this.start(id, lifecycle, confirmDrift, headless);
				} catch (error) {
					if (lifecycle.state === "starting")
						this.set(id, lifecycle, "stopped");
					throw error;
				}
			});
			// Announced once queued: a listener's stop then runs after the launch.
			this.set(id, lifecycle, "starting");
			return run;
		});
	}

	/**
	 * A running environment's context and whether it has a window, for the
	 * service's agent sessions to drive its pages: never handed to a tool, and
	 * never closed by its holder, which stops it through stop().
	 */
	running(
		id: string,
	): { context: BrowserContext; headless: boolean } | undefined {
		const lifecycle = this.lifecycles.get(id);
		const browser = lifecycle?.browser;
		return lifecycle?.state === "running" && browser
			? { context: browser.context, headless: browser.headless }
			: undefined;
	}

	/** Whether the store has `id`, read without the queue or any notice. */
	has(id: string): Promise<boolean> {
		return this.store.has(id);
	}

	/**
	 * Close the browser, then reap its process group. A stop whose group did
	 * not end stays stopping and can be run again. With `context`, only that
	 * launch is stopped: decided in the queue, so a stop for a launch that
	 * has since been replaced by another does nothing.
	 */
	stop(
		id: string,
		{ context }: { context?: BrowserContext } = {},
	): Promise<void> {
		return this.accept(async () => {
			const lifecycle = this.lifecycles.get(id);
			if (!lifecycle) return;
			return this.queue(id, lifecycle, async () => {
				const browser = lifecycle.browser;
				if (!browser || (context && browser.context !== context)) return;
				this.set(id, lifecycle, "stopping");
				if (!browser.closed) {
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
							`environment ${id}: close failed, ending its processes: ${errorClass(error)}`,
						);
					} finally {
						clearTimeout(timer);
					}
				}
				await this.reap(id, lifecycle, browser.pid);
			});
		}, true);
	}

	/**
	 * For shutting down: refuse every new operation but stop, stop every
	 * environment not stopped, and wait for every operation accepted before.
	 */
	async stopAll(): Promise<void> {
		this.closing = true;
		const ids = [...this.lifecycles]
			.filter(([, { state, pending }]) => state !== "stopped" || pending > 0)
			.map(([id]) => id);
		const results = await Promise.allSettled(ids.map((id) => this.stop(id)));
		while (this.operations.size) await Promise.allSettled([...this.operations]);
		const failed = ids.filter((_, i) => results[i].status === "rejected");
		if (failed.length)
			throw new EnvironmentError(
				`Environments ${failed.join(", ")} did not stop.`,
				"failed",
				failed,
			);
	}

	/** Move a stopped environment, whose profile no browser holds, into the Trash. */
	delete(id: string): Promise<string> {
		return this.accept(async () => {
			const lifecycle = this.lifecycle(id);
			this.requireStopped(id, lifecycle, "delete it");
			return this.queue(id, lifecycle, async () => {
				await this.requirePresent(id);
				await this.refuseHolder(this.store.profilePath(id));
				let name = "environment";
				try {
					({ name } = await this.store.read(id));
				} catch {
					// An unreadable environment is deleted under its id alone.
				}
				const moved = await this.store.moveToTrash(id, name);
				this.announce(id, "stopped", undefined, undefined, "deleted");
				return moved;
			});
		});
	}

	private async requirePresent(id: string): Promise<void> {
		if (!(await this.store.has(id)))
			throw new EnvironmentError(
				"There is no environment with that id.",
				"missing",
			);
	}

	private async read(id: string): Promise<Environment> {
		await this.requirePresent(id);
		return this.store.read(id);
	}

	/**
	 * Register `work` when it is accepted, synchronously, so stopAll waits for
	 * it; refused while shutting down unless `duringShutdown`.
	 */
	private accept<T>(
		work: () => Promise<T>,
		duringShutdown = false,
	): Promise<T> {
		if (this.closing && !duringShutdown)
			return Promise.reject(
				new EnvironmentError("The manager is shutting down.", "state"),
			);
		return this.track(work());
	}

	private track<T>(operation: Promise<T>): Promise<T> {
		this.operations.add(operation);
		const done = () => this.operations.delete(operation);
		operation.then(done, done);
		return operation;
	}

	/**
	 * End `browser`'s process group, then mark the environment stopped: the
	 * one way to stopped from a browser, whatever ended it. A group that did
	 * not end leaves it stopping, with the browser kept for another try.
	 */
	private async reap(
		id: string,
		lifecycle: Lifecycle,
		pid: number,
	): Promise<void> {
		try {
			await endProcessGroup(pid, 5000);
		} catch (error) {
			throw new EnvironmentError((error as Error).message, "failed");
		}
		if (lifecycle.browser?.pid === pid) lifecycle.browser = undefined;
		this.set(id, lifecycle, "stopped");
	}

	private async refuseHolder(profile: string): Promise<void> {
		const holder = await profileHolder(
			profile,
			browserExecutable(this.executablePath),
		);
		if (holder !== null)
			throw new EnvironmentError(
				`Another browser process (pid ${holder}) has this environment's profile open. ` +
					"Close it, then try again.",
				"in-use",
			);
	}

	private async start(
		id: string,
		lifecycle: Lifecycle,
		confirmDrift: string[] | undefined,
		headless: boolean | undefined,
	): Promise<LaunchResult> {
		const environment = await this.read(id);
		const userDataDir = await this.store.userDataDir(id);
		await this.refuseHolder(userDataDir);
		const launchOnce = () =>
			guarded(environment.proxy, "The browser did not start", () =>
				this.launchEnvironment({
					identity: environment.identity,
					...(environment.canvasNoise
						? { config: { "canvas:farblingToken": environment.canvasToken } }
						: {}),
					proxy: environment.proxy,
					persistent_context: true,
					user_data_dir: userDataDir,
					executable_path: this.executablePath,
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
		if (pid === undefined) {
			await context.close().catch(() => undefined);
			throw new EnvironmentError(
				"The launch did not report its browser process",
				"failed",
			);
		}
		const browser: Browser = {
			context,
			// The launcher's own default.
			headless: headless ?? true,
			pid,
			exit: outcome?.exit,
			closed: !outcome,
		};
		lifecycle.browser = browser;
		if (!outcome) {
			// Kept and stopping until the group is gone, so a failed reap can be
			// retried by stop.
			this.set(id, lifecycle, "stopping");
			await context.close().catch(() => undefined);
			await this.reap(id, lifecycle, pid);
			throw new EnvironmentError(
				"The launch did not report its identity's exit",
				"failed",
			);
		}
		// A close is final: the group is reaped, and nothing sets running after
		// it. A stop in progress reaps on its own.
		const closed = () => {
			if (browser.closed) return;
			browser.closed = true;
			if (lifecycle.browser !== browser || lifecycle.state === "stopping")
				return;
			this.set(id, lifecycle, "stopping");
			this.track(
				this.queue(id, lifecycle, () => this.reap(id, lifecycle, pid)),
			).catch((error) =>
				this.logger(`environment ${id}: ${(error as Error).message}`),
			);
		};
		context.on("close", closed);
		// Subscribed first, then checked: a close before now is not missed.
		if (context.isClosed()) closed();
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
			this.announce(
				id,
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
					browser?.exit !== undefined &&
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
			`The environment is ${lifecycle.state}: it must be stopped to ${action}.`,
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
		this.announce(id, state, exit, warning);
		this.release(id, lifecycle);
	}

	private announce(
		id: string,
		state: EnvironmentState,
		exit?: IdentityLaunch["exit"],
		warning?: string,
		change?: EnvironmentEvent["change"],
	): void {
		const event: EnvironmentEvent = { type: "environment", id, state };
		if (exit) event.exit = exit;
		if (warning) event.warning = warning;
		if (change) event.change = change;
		this.logger(
			`environment ${id}: ${change ?? state}${warning ? `; ${warning}` : ""}`,
		);
		this.emit("environment", event);
	}

	/** The declared fields only: a stored record's other properties stay in its file. */
	private summary(environment: Environment): EnvironmentSummary {
		const {
			version,
			id,
			name,
			memo,
			createdAt,
			lastUsedAt,
			proxy,
			identity,
			canvasNoise,
		} = environment;
		const { ip, country, timezone, checkedAt } = identity.exit;
		return {
			version,
			id,
			name,
			memo,
			createdAt,
			lastUsedAt,
			canvasNoise,
			proxy: shownProxy(proxy),
			os: identity.os,
			exit: { ip, country, timezone, checkedAt },
			state: this.state(id),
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
		const proxy = proxyFields(keepProxyPassword(given as ProxyConfig, stored));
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
		const message = error instanceof Error ? error.message : String(error);
		const name = errorClass(error);
		throw new EnvironmentError(
			proxy ? `${failure} (${name}).` : `${failure}: ${name}: ${message}`,
			"failed",
		);
	}
}

// The classes a lower error may be named by: an error's own `name` is any
// string, so it could carry what the fixed message leaves out.
const ERROR_CLASSES = new Set([
	"Error",
	"TypeError",
	"RangeError",
	"SyntaxError",
	"TimeoutError",
	"AbortError",
	"ValueError",
	"InvalidIP",
	"InvalidProxy",
	"UnknownIPLocation",
	"NotImplementedError",
	"FileNotFoundError",
	"IncoherentIdentity",
	"UnsupportedOSSpoof",
]);

export function errorClass(error: unknown): string {
	const name = (error as Error)?.name;
	return typeof name === "string" && ERROR_CLASSES.has(name) ? name : "Error";
}
