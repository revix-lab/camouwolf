import { type BrowserServer, chromium } from "playwright-core";
import { launchWithCrashpad } from "./crashpad.js";
import { ValueError } from "./exceptions.js";
import { drivenChannels } from "./humanize.js";
import { camelCase } from "./sync_api.js";
import {
	attachIdentityLaunch,
	buildLaunchOptions,
	type LaunchOptions,
	launchDefaults,
} from "./utils.js";

export interface LaunchServerOptions extends LaunchOptions {
	/** Port to listen on. Defaults to a random free port. */
	port?: number;
	/** Path of the websocket endpoint. Defaults to a random path. */
	ws_path?: string;
}

/**
 * Convert a dictionary's keys to camelCase (server.to_camel_case_dict). Keys
 * without an underscore are already JS names and are kept as they are.
 */
export function toCamelCaseDict(
	data: Record<string, any>,
): Record<string, any> {
	const out: Record<string, any> = {};
	for (const [key, value] of Object.entries(data)) {
		out[key.includes("_") ? camelCase(key) : key] = value;
	}
	return out;
}

/**
 * Launch a Playwright server. Takes the same options as `DCodeBrowser()`.
 *
 * Note: persistent contexts are not servable. Playwright's `launchServer`
 * routes through `BrowserType.launch()`, and its `PlaywrightServer` only
 * accepts a pre-launched Browser -- there is no way to expose a persistent
 * BrowserContext over a websocket endpoint. Reject those options up front
 * rather than accepting them and silently launching a throwaway profile.
 *
 * A client's connected browser is Playwright's own, so the launcher's check on
 * a context's proxy credentials does not run there. The browser answers the
 * launch proxy with the launch's account in every context, and Playwright
 * answers every origin's challenge with a context proxy's credentials: give a
 * client's context proxies no username or password.
 */
export async function launchServer({
	headless,
	...options
}: LaunchServerOptions = {}): Promise<BrowserServer> {
	for (const unsupported of ["persistent_context", "user_data_dir"] as const) {
		if (options[unsupported]) {
			throw new ValueError(
				`launch_server() does not support '${unsupported}': Playwright cannot ` +
					"serve a persistent context over a websocket endpoint. Use " +
					"DCodeBrowser(persistent_context=True, ...) in-process instead.",
			);
		}
		delete options[unsupported];
	}

	if (drivenChannels(options.humanize).length)
		throw new ValueError(
			"launch_server() cannot run humanize engines: they run in the process that drives " +
				"the page. Serve without humanize, and on the client call " +
				"attach(browser, humanize, os) on the connected browser.",
		);

	const built = await buildLaunchOptions(
		launchDefaults({ ...options, headless }),
	);
	const config = toCamelCaseDict(built.options);
	const server = await launchWithCrashpad(
		config.env,
		(env) => chromium.launchServer({ ...config, env }),
		(server, cleanup) => server.on("close", cleanup),
	);
	return attachIdentityLaunch(server, built.identity);
}
