import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DCodeBrowser, launchServer } from "dcodebrowser";
import { expect } from "vitest";
import { type BrowserRun, test } from "../browser.js";

function defaultCrashpadOptions(run: BrowserRun) {
	const { env, ...options } = run.options();
	// Exercise the launcher's default instead of the fixture's explicit path.
	const launchEnv = { ...env };
	delete launchEnv.BREAKPAD_DUMP_LOCATION;
	return { ...options, env: launchEnv };
}

function crashpadRoot(run: BrowserRun) {
	const databases = readdirSync(run.directory).filter((name) =>
		name.startsWith("dcodebrowser-crashpad-"),
	);
	expect(databases).toHaveLength(1);
	return join(run.directory, databases[0]);
}

test("the launcher keeps a real renderer dump in its temporary crash database", async ({
	run,
}) => {
	const browser = await DCodeBrowser(defaultCrashpadOptions(run));
	let root: string;
	try {
		root = crashpadRoot(run);
		const database = join(root, "Crashpad");
		const page = await browser.newPage();
		const crashed = page.waitForEvent("crash");
		const navigated = page.goto("chrome://crash").catch(() => {});
		await Promise.all([crashed, navigated]);
		await expect
			.poll(() =>
				readdirSync(database, { recursive: true, encoding: "utf8" }).some(
					(file) => file.endsWith(".dmp"),
				),
			)
			.toBe(true);
	} finally {
		await run.close(browser);
	}
	expect(existsSync(root)).toBe(false);
	expect(run.profiles()).toEqual([]);
});

test("the browser server cleans up its own Crashpad database when it closes", async ({
	run,
}) => {
	const server = await launchServer({
		...defaultCrashpadOptions(run),
		host: "127.0.0.1",
	});
	let root: string;
	try {
		root = crashpadRoot(run);
		expect(existsSync(join(root, "Crashpad"))).toBe(true);
	} finally {
		run.processes();
		await server.close();
	}
	expect(existsSync(root)).toBe(false);
	expect(run.profiles()).toEqual([]);
});
