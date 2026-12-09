import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DCodeBrowser,
	launchConfig,
	launchOptions,
	type LaunchOptions,
	type NewBrowserOptions,
} from "dcodebrowser";
import { launchOptionsOf } from "dcodebrowser/dcodebrowser/utils.js";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { expect, test as base, vi } from "vitest";

function executablePath(): string {
	const executable = process.env.DCODEBROWSER_EXECUTABLE_PATH;
	if (!executable)
		throw new Error(
			"Set DCODEBROWSER_EXECUTABLE_PATH to the locally built DCodeBrowser executable",
		);
	accessSync(executable, constants.X_OK);
	return executable;
}

const executable = executablePath();
const headless = process.env.DCODEBROWSER_TEST_HEADED !== "1";

type Options = Omit<LaunchOptions, "headless" | "os" | "executable_path">;
type Running = Browser | BrowserContext;

export function withIdentitySeed<T>(seed: number, draw: () => Promise<T>) {
	// Fix fpgen's draws while using the real model and launcher.
	const random = vi.spyOn(Math, "random").mockImplementation(() => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	});
	return draw().finally(() => random.mockRestore());
}

export class BrowserRun {
	readonly directory = mkdtempSync(join(tmpdir(), "dcodebrowser-vitest-"));
	readonly crashDirectory = join(this.directory, "crashpad");
	readonly marker = `--ci-browser-run=${randomUUID()}`;
	private readonly running = new Set<Running>();
	private readonly owned = new Set<number>();

	options(input: Options = {}): NewBrowserOptions {
		mkdirSync(this.crashDirectory, { recursive: true });
		return {
			...input,
			executable_path: executable,
			...(input.identity ? {} : { os: "macos" }),
			headless,
			exclude_addons: ["UBO"],
			env: {
				...process.env,
				...input.env,
				BREAKPAD_DUMP_LOCATION: this.crashDirectory,
			},
			args: [...(input.args ?? []), this.marker],
		};
	}

	async launch(input: Options = {}): Promise<Browser> {
		const browser = await DCodeBrowser(this.options(input));
		this.running.add(browser);
		return browser;
	}

	async claimed(input: Options, seed: number) {
		const prepared = input.identity
			? undefined
			: await withIdentitySeed(seed, () => launchOptions(this.options(input)));
		const browser = await DCodeBrowser(
			prepared ? { from_options: prepared } : this.options(input),
		);
		this.running.add(browser);
		const options = prepared ?? launchOptionsOf(browser);
		return {
			browser,
			config: launchConfig(options),
			args: options.args as string[],
		};
	}

	async persistent(input: Options = {}) {
		const context = await DCodeBrowser({
			...this.options(input),
			persistent_context: true,
			user_data_dir: join(this.directory, "profile"),
		});
		this.running.add(context);
		return context;
	}

	async page<T>(
		run: (page: Page, browser: Browser) => Promise<T>,
		input: Options = {},
	): Promise<T> {
		const browser = await this.launch(input);
		try {
			return await run(await browser.newPage(), browser);
		} finally {
			await this.close(browser);
		}
	}

	processes() {
		const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], {
			encoding: "utf8",
		})
			.split("\n")
			.flatMap((line) => {
				const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
				return row
					? [{ pid: Number(row[1]), parent: Number(row[2]), command: row[3] }]
					: [];
			});
		const roots = rows.filter(
			({ command }) =>
				command.split(" ").includes(this.marker) &&
				!command.includes(" --type="),
		);
		const pids = new Set(roots.map(({ pid }) => pid));
		for (let size = -1; size !== pids.size; ) {
			size = pids.size;
			for (const { pid, parent } of rows) if (pids.has(parent)) pids.add(pid);
		}
		for (const pid of pids) this.owned.add(pid);
		return { roots: roots.map(({ pid }) => pid), pids: [...pids] };
	}

	async close(target: Running) {
		this.processes();
		await target.close();
		this.running.delete(target);
	}

	arguments(pids: number[]) {
		return pids.map((pid) =>
			execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], {
				encoding: "utf8",
			}).trim(),
		);
	}

	profiles() {
		return readdirSync(this.directory).filter((name) =>
			name.startsWith("playwright_chromiumdev_profile-"),
		);
	}

	async dispose() {
		try {
			this.processes();
			const closed = await Promise.allSettled(
				[...this.running].map((target) => target.close()),
			);
			const failures = closed.filter((result) => result.status === "rejected");
			if (failures.length)
				throw new AggregateError(
					failures.map((result) => result.reason),
					"Browser close failed",
				);
			await expect
				.poll(() => alive([...this.owned]), { timeout: 10_000 })
				.toEqual([]);
			expect(this.profiles()).toEqual([]);
		} finally {
			for (const pid of alive([...this.owned])) {
				try {
					process.kill(pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
			}
			rmSync(this.directory, { recursive: true, force: true });
		}
	}
}

export function alive(pids: number[]): number[] {
	return pids.filter((pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
			throw error;
		}
	});
}

export const test = base.extend<{ run: BrowserRun }>({
	run: async ({}, use) => {
		const run = new BrowserRun();
		const previousTmp = process.env.TMPDIR;
		const previousDefaults = process.env.DCODEBROWSER_DEFAULTS;
		process.env.TMPDIR = run.directory;
		process.env.DCODEBROWSER_DEFAULTS = join(run.directory, "defaults.json");
		try {
			await use(run);
		} finally {
			try {
				await run.dispose();
			} finally {
				if (previousTmp === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = previousTmp;
				if (previousDefaults === undefined)
					delete process.env.DCODEBROWSER_DEFAULTS;
				else process.env.DCODEBROWSER_DEFAULTS = previousDefaults;
			}
		}
	},
});
