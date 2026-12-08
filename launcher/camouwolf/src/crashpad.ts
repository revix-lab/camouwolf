import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext } from "playwright-core";

type Env = NodeJS.ProcessEnv;

/** Crashpad's default database is shared across Chromium profiles on macOS. */
export async function launchWithCrashpad<T extends Browser | BrowserContext>(
	env: Env | undefined,
	launch: (env: Env) => Promise<T>,
	persistent?: { profile?: string },
): Promise<T> {
	const settings = env ?? process.env;
	const supplied = env?.BREAKPAD_DUMP_LOCATION;
	if (typeof supplied === "string" && supplied) return launch(settings);
	const profile = persistent?.profile;
	const root = profile
		? path.resolve(profile)
		: fs.mkdtempSync(path.join(os.tmpdir(), "camouwolf-crashpad-"));
	const directory = path.join(root, "Crashpad");
	const cleanup = () => {
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch (error) {
			process.emitWarning(
				`Could not remove the temporary Crashpad database: ${error}`,
			);
		}
	};
	try {
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const browser = await launch({
			...settings,
			BREAKPAD_DUMP_LOCATION: directory,
		});
		if (!profile) {
			if (persistent) (browser as BrowserContext).on("close", cleanup);
			else (browser as Browser).on("disconnected", cleanup);
			// Disconnect can precede process exit. Chromium can recreate the
			// database during shutdown, before Playwright's close resolves.
			const close = browser.close.bind(browser);
			browser.close = async (options) => {
				try {
					await close(options);
				} finally {
					cleanup();
				}
			};
		}
		return browser;
	} catch (error) {
		if (!profile) cleanup();
		throw error;
	}
}
