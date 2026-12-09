import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { ValueError } from "./exceptions.js";

function plistValue(directory: string, key: string): string {
	return execFileSync(
		"/usr/bin/plutil",
		[
			"-extract",
			key,
			"raw",
			"-o",
			"-",
			path.join(directory, "Contents", "Info.plist"),
		],
		{ encoding: "utf8", timeout: 5000 },
	).trim();
}

/** Resolve the local executable or a macOS application bundle. */
export function launchPath(input: string | undefined): string {
	if (!input?.trim()) {
		throw new ValueError(
			"Specify the local DCodeBrowser build through executable_path or DCODEBROWSER_EXECUTABLE_PATH.",
		);
	}
	let executable = path.resolve(input);
	if (executable.endsWith(".app")) {
		const name = plistValue(executable, "CFBundleExecutable");
		executable = path.join(executable, "Contents", "MacOS", name);
	}
	if (!statSync(executable).isFile()) {
		throw new ValueError(
			`DCodeBrowser executable is not a file: ${executable}`,
		);
	}
	accessSync(executable, constants.X_OK);
	return executable;
}

/** Read the version without spawning an app from its bundle. */
export function resolveVersion(executable: string): string {
	const directory = path.dirname(executable);
	const contents = path.dirname(directory);
	const version =
		path.basename(directory) === "MacOS" &&
		path.basename(contents) === "Contents"
			? plistValue(path.dirname(contents), "CFBundleShortVersionString")
			: execFileSync(executable, ["--version"], {
					encoding: "utf8",
					timeout: 30_000,
				});
	const match = /\b\d+\.\d+\.\d+\.\d+\b/.exec(version);
	if (!match)
		throw new ValueError(`Cannot read the Chromium version from ${executable}`);
	return match[0];
}
