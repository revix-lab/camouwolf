import {
	type Browser,
	type BrowserContext,
	type BrowserType,
	chromium,
} from "playwright-core";
import { type ProxyConfig, parseProxy } from "../../core/src/ip.js";
import { attach } from "./_humanize_playwright.js";
import { attachLaunchedBrowser } from "./browser-process.js";
import { launchWithCrashpad } from "./crashpad.js";
import { attachDriverDefaults } from "./driver_defaults.js";
import { NotImplementedError, ValueError } from "./exceptions.js";
import { oneLaunch } from "./host-facts.js";
import { normalize } from "./humanize.js";
import {
	attachContextDefaults,
	attachIdentityLaunch,
	buildLaunchOptions,
	type ContextIdentityOptions,
	contextIdentity,
	createdContextId,
	type GeolocationOption,
	type LaunchOptions,
	launchConfig,
	launchDefaults,
	launchOptionsOf,
	launchOs,
	newContextOptions,
	persistentContextOptions,
	playwrightContextProxy,
	refuseContextOptions,
	setContextIdentityParams,
	utilsDeps,
	validateContextProxyAccount,
	warnAddonsWithoutProfile,
} from "./utils.js";

export interface NewBrowserOptions extends LaunchOptions {
	/** Reuse `launchOptions()` output. The launcher supplies a scoped Crashpad
	 * path unless `env.BREAKPAD_DUMP_LOCATION` was explicitly supplied. It
	 * cannot hold a saved `identity` (launchOptions() refuses one), and
	 * `identity` beside it throws: pass `identity` alone, so its exit is
	 * checked immediately before the launch. */
	from_options?: Record<string, any>;
	/** Whether to use a persistent context. */
	persistent_context?: boolean;
	/** Directory for the persistent profile (Playwright's user_data_dir). */
	user_data_dir?: string;
}

/** Launch the local Camouwolf build. The caller closes the browser. */
export async function Camouwolf(
	options: NewBrowserOptions & { persistent_context: true },
): Promise<BrowserContext>;
export async function Camouwolf(options?: NewBrowserOptions): Promise<Browser>;
export async function Camouwolf(
	options: NewBrowserOptions = {},
): Promise<Browser | BrowserContext> {
	return NewBrowser(chromium, options);
}

/**
 * Launches a new browser instance for Camouwolf given a set of launch options.
 *
 * `playwright` is Playwright's `chromium` browser type (Python passes the
 * Playwright object and reads `.chromium` from it; an object with a `chromium`
 * member is accepted too). `from_options`: a set of launch options generated
 * by `launchOptions()` to use. `persistent_context`: whether to use a
 * persistent context. Every other option is passed to `launchOptions()`.
 */
export async function NewBrowser(
	playwright: BrowserType | { chromium: BrowserType },
	options: NewBrowserOptions & { persistent_context: true },
): Promise<BrowserContext>;
export async function NewBrowser(
	playwright: BrowserType | { chromium: BrowserType },
	options?: NewBrowserOptions,
): Promise<Browser>;
export async function NewBrowser(
	playwright: BrowserType | { chromium: BrowserType },
	options: NewBrowserOptions = {},
): Promise<Browser | BrowserContext> {
	// Resolved once: options read here (headless, humanize) and the launch
	// options are the same effective options.
	const { headless, from_options, persistent_context, debug, ...kwargs } =
		launchDefaults(options);
	const prepared = from_options && Object.keys(from_options).length;
	if (prepared && kwargs.identity) {
		throw new ValueError(
			"A saved identity checks its exit immediately before each launch, so it cannot be " +
				"combined with from_options. Pass identity without from_options.",
		);
	}
	const browserType: BrowserType =
		"chromium" in playwright ? playwright.chromium : playwright;
	// humanize runs in this process: checked before the launch, attached to
	// the browser after it (also with from_options).
	normalize(kwargs.humanize);
	const built = prepared
		? { options: from_options }
		: await buildLaunchOptions({ ...kwargs, headless, debug });
	const resolved = built.options;
	const browser = await launchWith(
		browserType,
		resolved,
		Boolean(persistent_context),
	);
	attachIdentityLaunch(browser, built.identity);
	return attach(
		browser,
		kwargs.humanize,
		launchOs(resolved),
		kwargs.i_know_what_im_doing,
	);
}

async function launchWith(
	browserType: BrowserType,
	fromOptions: Record<string, any>,
	persistentContext: boolean,
): Promise<Browser | BrowserContext> {
	const userDataDir = fromOptions.user_data_dir ?? fromOptions.userDataDir;
	if (persistentContext) {
		// Python passes user_data_dir inside the options; the JS API takes it
		// positionally.
		const options = persistentContextOptions(fromOptions);
		delete options.user_data_dir;
		delete options.userDataDir;
		const context = await launchWithCrashpad(
			options.env,
			(env) =>
				browserType.launchPersistentContext(userDataDir ?? "", {
					...options,
					env,
				}),
			(context, cleanup) => context.on("close", cleanup),
			userDataDir,
		);
		attachDriverDefaults(context);
		if (!userDataDir) return context;
		try {
			return await attachLaunchedBrowser(context, userDataDir);
		} catch (error) {
			// The attach error is the one to report; a failed close only warns.
			await context
				.close()
				.catch((closing: unknown) =>
					process.emitWarning(
						`Closing the browser after a failed launch failed: ${(closing as Error)?.name}`,
					),
				);
			throw error;
		}
	}
	if (userDataDir !== undefined) {
		// Playwright-Python refuses the keyword; playwright-core would ignore
		// it and launch a throwaway profile.
		throw new TypeError(
			"BrowserType.launch() got an unexpected keyword argument 'user_data_dir'",
		);
	}

	warnAddonsWithoutProfile(fromOptions);
	const browser = await launchWithCrashpad(
		fromOptions.env,
		(env) => browserType.launch({ ...fromOptions, env }),
		(browser, cleanup) => browser.on("disconnected", cleanup),
	);
	attachContextDefaults(browser, fromOptions);
	return browser;
}

export interface NewContextOptions
	extends Omit<ContextIdentityOptions, "proxy">,
		Record<string, any> {
	/** Per-context proxy, in Playwright's format. */
	proxy?: ProxyConfig;
	/** Per-context geolocation; the permission stays "prompt" until granted. */
	geolocation?: GeolocationOption;
}

/** snake_case -> camelCase, as camouwolf.server.camel_case does. */
export function camelCase(snake: string): string {
	if (snake.length < 2) return snake;
	const parts = snake.toLowerCase().split("_");
	const joined = parts
		.map((x) => (x ? x[0].toUpperCase() + x.slice(1) : ""))
		.join("");
	return (
		(snake[0] === "_" ? "_" : "") + joined[0].toLowerCase() + joined.slice(1)
	);
}

/**
 * Creates a new browser context with an identity of its own.
 *
 * The context is another machine than the rest of the browser: its pages,
 * workers, request headers, WebRTC, GPU and fonts answer with an identity
 * drawn for it. It shares the browser's OS, screen, window and core count,
 * which one browser process cannot vary. A plain browser.newContext() keeps
 * the launch's identity.
 *
 * Linux only: the browser hands a renderer its context's identity through a
 * file only Linux provides. On another host this throws NotImplementedError
 * before any context is created.
 *
 * A `proxy` places the context where it exits: its timezone, locale, position
 * and WebRTC address are the exit IP's, looked up through the proxy (needs the
 * geoip database); InvalidIP is thrown if the lookup fails. Without one, the
 * context leaves from the browser's address and keeps its place. `os` must be
 * the launch's; `fingerprint`, `config`, `webgl_config`, `fonts` and
 * `custom_fonts_only` are as at launch, for this context; `webrtc_ip`,
 * `locale` and `timezoneId` are this context's.
 *
 * Other keys are Playwright newContext() options. Options that would make the
 * pages disagree with the identity (userAgent, screen, deviceScaleFactor,
 * isMobile, hasTouch) throw IncoherentIdentity; Camoufox's preset, ff_version
 * and chrome_version throw NotImplementedError.
 */
export async function NewContext(
	browser: Browser,
	{
		proxy,
		geolocation,
		os,
		fingerprint,
		config,
		webgl_config,
		webrtc_ip,
		fonts,
		custom_fonts_only,
		locale,
		timezoneId,
		i_know_what_im_doing,
		...contextOptions
	}: NewContextOptions = {},
): Promise<BrowserContext> {
	// Refused before any context exists: a created one has already started its
	// HAR, and closing it would overwrite the caller's file with an empty one.
	if (utilsDeps.osName() !== "lin") {
		throw new NotImplementedError(
			"A context identity is supported only on Linux. Use browser.newContext() for a context with the launch's identity.",
		);
	}
	refuseContextOptions(contextOptions);
	const parsedProxy = proxy == null ? undefined : parseProxy(proxy);
	const fromOptions = launchOptionsOf(browser);
	if (parsedProxy)
		validateContextProxyAccount(parsedProxy, launchConfig(fromOptions));
	const { identity, languages } = await oneLaunch(() =>
		contextIdentity(fromOptions, {
			proxy: parsedProxy,
			os,
			fingerprint,
			config,
			webgl_config,
			webrtc_ip,
			fonts,
			custom_fonts_only,
			locale,
			timezoneId,
			i_know_what_im_doing,
		}),
	);
	const options = newContextOptions(
		contextOptions,
		identity,
		parsedProxy && playwrightContextProxy(parsedProxy),
		geolocation,
	);
	// The new context is the one getBrowserContexts gains, and it takes its
	// identity before its first renderer.
	return serialized(browser, async () => {
		const session = await browser.newBrowserCDPSession();
		try {
			const before = await session.send("Target.getBrowserContexts");
			const context = await browser.newContext(options);
			try {
				const contextId = createdContextId(
					before,
					await session.send("Target.getBrowserContexts"),
				);
				await (session as any).send(
					"Target.setBrowserContextIdentity",
					setContextIdentityParams(contextId, identity, languages),
				);
			} catch (error) {
				// A context without its identity would answer as the launch.
				await context.close();
				throw error;
			}
			return context;
		} finally {
			await session.detach();
		}
	});
}

const contextQueues = new WeakMap<Browser, Promise<unknown>>();

/** Run `task` after every earlier one queued on `browser`. */
function serialized<T>(browser: Browser, task: () => Promise<T>): Promise<T> {
	const previous = contextQueues.get(browser) ?? Promise.resolve();
	const run = previous.then(task, task);
	contextQueues.set(
		browser,
		run.catch(() => undefined),
	);
	return run;
}
