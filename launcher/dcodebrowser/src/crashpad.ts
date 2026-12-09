import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EnvVars } from "./utils.js";

const inheritedLocations = new WeakMap<EnvVars, string>();

/** Preserve the public env, with provenance for launches the library owns. */
export function rememberInheritedCrashpad<T extends EnvVars>(
	env: T,
	source?: EnvVars,
): T {
	const location = source
		? inheritedLocations.get(source)
		: env.BREAKPAD_DUMP_LOCATION;
	if (typeof location === "string") inheritedLocations.set(env, location);
	return env;
}

/** Crashpad's default database is shared across Chromium profiles on macOS. */
export async function launchWithCrashpad<
	T extends { close(options?: { reason?: string }): Promise<void> },
>(
	env: NodeJS.ProcessEnv | undefined,
	launch: (env: NodeJS.ProcessEnv) => Promise<T>,
	onEnd: (target: T, cleanup: () => void) => void,
	profile?: string,
): Promise<T> {
	const profilePath = profile ? path.resolve(profile) : undefined;
	if (profilePath) {
		const directory = path.join(profilePath, "Crashpad");
		if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(
				`Crashpad directory ${directory} is a symbolic link. Use a directory inside the profile.`,
			);
	}
	const settings = env ?? process.env;
	const supplied = env?.BREAKPAD_DUMP_LOCATION;
	if (env && supplied && supplied !== inheritedLocations.get(env))
		return launch(settings);
	const root =
		profilePath ??
		fs.mkdtempSync(path.join(os.tmpdir(), "dcodebrowser-crashpad-"));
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
		const target = await launch({
			...settings,
			BREAKPAD_DUMP_LOCATION: directory,
		});
		if (!profile) {
			onEnd(target, cleanup);
			// Disconnect can precede process exit. Chromium can recreate the
			// database during shutdown, before Playwright's close resolves.
			const close = target.close.bind(target);
			target.close = async (options) => {
				try {
					await close(options);
				} finally {
					cleanup();
				}
			};
		}
		return target;
	} catch (error) {
		if (!profile) cleanup();
		throw error;
	}
}
