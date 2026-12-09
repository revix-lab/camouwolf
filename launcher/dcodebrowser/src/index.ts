import "./node-floor.js";

export { attach } from "./_humanize_playwright.js";
export type { DefaultAddon } from "./addons.js";
export { DefaultAddons } from "./addons.js";
export {
	AsyncDCodeBrowser,
	AsyncNewBrowser,
	AsyncNewContext,
} from "./async_api.js";
export * from "./exceptions.js";
export { Screen } from "./fingerprints.js";
export {
	cursory,
	type HumanizeSetting,
	type MyuriOptions,
	myuri,
	raw,
} from "./humanize.js";
export { INSTALL_DIR, OS_NAME } from "./paths.js";
export { PRODUCT } from "./product.js";
export { type LaunchServerOptions, launchServer } from "./server.js";
export {
	DCodeBrowser,
	NewBrowser,
	type NewBrowserOptions,
	NewContext,
	type NewContextOptions,
} from "./sync_api.js";
export {
	type CreateIdentityOptions,
	checkExit,
	createIdentity,
	type ExitCheck,
	type IdentityLaunch,
	identityLaunchOf,
	type LaunchOptions,
	launchConfig,
	launchOptions,
	launchOptions as launch_options,
	PER_LAUNCH_KEYS,
	type SavedIdentity,
} from "./utils.js";
export { FallbackWarning, LeakWarning } from "./warnings.js";

export const PASSTHROUGH = true;
