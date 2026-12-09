import os from "node:os";
import path from "node:path";
import { UnsupportedOS } from "./exceptions.js";

if (process.platform !== "darwin" || process.arch !== "arm64") {
	throw new UnsupportedOS(
		"DCodeBrowser requires native arm64 Node.js on macOS",
	);
}

export const OS_NAME = "mac";

export function userCacheDir(appName: string): string {
	return path.join(os.homedir(), "Library", "Caches", appName);
}

export function userConfigDir(appName: string): string {
	return path.join(os.homedir(), "Library", "Application Support", appName);
}
