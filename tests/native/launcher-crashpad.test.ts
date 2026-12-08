import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Camouwolf } from "camouwolf";
import { expect } from "vitest";
import { test } from "../browser.js";

test("the launcher keeps a real renderer dump in its temporary crash database", async ({
	run,
}) => {
	const { env, ...options } = run.options();
	// Exercise the launcher's default instead of the fixture's explicit path.
	const launchEnv = { ...env };
	delete launchEnv.BREAKPAD_DUMP_LOCATION;
	const browser = await Camouwolf({ ...options, env: launchEnv });
	let root: string;
	try {
		const databases = readdirSync(run.directory).filter((name) =>
			name.startsWith("camouwolf-crashpad-"),
		);
		expect(databases).toHaveLength(1);
		root = join(run.directory, databases[0]);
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
