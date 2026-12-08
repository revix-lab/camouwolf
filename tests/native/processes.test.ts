import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { alive, test } from "../browser.js";

test("three rounds of closing three browsers leave no process or profile", async ({
	run,
}) => {
	expect(run.processes().pids).toEqual([]);
	for (let round = 0; round < 3; round++) {
		const browsers = await Promise.all([
			run.launch(),
			run.launch(),
			run.launch(),
		]);
		await Promise.all(
			browsers.map(async (browser) => {
				const page = await browser.newPage();
				await page.goto("data:text/html,<title>leak</title>");
				expect(await page.title()).toBe("leak");
			}),
		);
		const tracked = run.processes();
		expect(tracked.roots).toHaveLength(3);
		await Promise.all(browsers.map((browser) => run.close(browser)));
		await expect
			.poll(() => alive(tracked.pids), { timeout: 10_000 })
			.toEqual([]);
		expect(run.profiles()).toEqual([]);
	}
});

test("closing five contexts returns to the warm browser's process count", async ({
	run,
}) => {
	await run.page(async (_, browser) => {
		const exercise = async () => {
			const context = await browser.newContext();
			try {
				await (await context.newPage()).goto("data:text/html,page");
			} finally {
				await context.close();
			}
		};
		await exercise();
		let baseline = 0;
		let since = performance.now();
		// Chromium can reap renderer processes after context.close() has returned.
		await expect
			.poll(
				() => {
					const count = run.processes().pids.length;
					if (count !== baseline) {
						baseline = count;
						since = performance.now();
					}
					return performance.now() - since >= 1_000;
				},
				{ interval: 250, timeout: 10_000 },
			)
			.toBe(true);
		for (let i = 0; i < 5; i++) await exercise();
		await expect
			.poll(() => run.processes().pids.length, { timeout: 10_000 })
			.toBeLessThanOrEqual(baseline);
	});
});

test("killing the browser fails its page and the next launch works", async ({
	run,
}) => {
	const browser = await run.launch();
	const page = await browser.newPage();
	await page.goto("data:text/html,alive");
	const tracked = run.processes();
	expect(tracked.roots).toHaveLength(1);
	process.kill(tracked.roots[0], "SIGKILL");
	await expect
		.poll(() => browser.isConnected(), { timeout: 15_000 })
		.toBe(false);
	await expect(page.evaluate(() => 1)).rejects.toThrow();
	await expect.poll(() => alive(tracked.pids), { timeout: 10_000 }).toEqual([]);
	await run.close(browser);
	await run.page(async (next) => {
		await next.goto("data:text/html,<title>again</title>");
		expect(await next.title()).toBe("again");
	});
});

function dumps(directory: string): string[] {
	try {
		return readdirSync(directory, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".dmp"))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

test("a renderer crash leaves the browser and a different context running", async ({
	run,
}) => {
	const defaultCrashpad = join(
		homedir(),
		"Library",
		"Application Support",
		"Chromium",
		"Crashpad",
	);
	const oldDumps = new Set(dumps(defaultCrashpad));
	await run.page(async (survivor, browser) => {
		await survivor.goto("data:text/html,<title>survivor</title>");
		const victim = await browser.newPage();
		await victim.goto("data:text/html,victim");
		const crashed = victim.waitForEvent("crash", { timeout: 10_000 });
		await Promise.all([
			crashed,
			expect(
				victim.goto("chrome://crash", { timeout: 10_000 }),
			).rejects.toThrow(),
		]);
		expect(browser.isConnected()).toBe(true);
		expect(await survivor.title()).toBe("survivor");
		expect(await survivor.evaluate(() => 1 + 1)).toBe(2);
	});
	// A real minidump proves Crashpad used the isolated database.
	await expect
		.poll(() => dumps(run.crashDirectory).length, { timeout: 10_000 })
		.toBeGreaterThan(0);
	expect(dumps(defaultCrashpad).filter((file) => !oldDumps.has(file))).toEqual(
		[],
	);
});
