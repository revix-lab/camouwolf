import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServiceState } from "camouwolf/camouwolf/service.js";
import { serviceStatus } from "camouwolf/camouwolf/service-cli.js";
import { expect } from "vitest";
import type { BrowserRun } from "../browser.js";
import { browserPids } from "./browser-pids.js";

export async function startDaemon(run: BrowserRun, page?: string) {
	const root = join(run.directory, "config");
	const trash = join(run.directory, "trash");
	const logFile = join(run.directory, "service.log");
	const { os: _os, env, ...launchOptions } = run.options();
	const executable = launchOptions.executable_path;
	if (!executable)
		throw new Error("The browser test harness must provide an executable");
	const baseline = new Set(browserPids(executable));
	const { DEBUG: _debug, NODE_DEBUG: _nodeDebug, ...childEnv } = env ?? {};
	await mkdir(trash, { mode: 0o700 });
	const child = spawn(
		process.execPath,
		[
			fileURLToPath(new URL("./service-child.mjs", import.meta.url)),
			root,
			trash,
			logFile,
		],
		{
			env: {
				...childEnv,
				CAMOUWOLF_TEST_LAUNCH_OPTIONS: JSON.stringify(launchOptions),
				CAMOUWOLF_TEST_SERVICE_PAGE: page,
			},
			stdio: ["ignore", "inherit", "inherit"],
		},
	);
	const exited = once(child, "exit");
	const newPids = () =>
		browserPids(executable).filter((pid) => !baseline.has(pid));
	async function close() {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exited;
		await expect.poll(newPids, { timeout: 5000 }).toEqual([]);
	}
	try {
		const observed: { state?: ServiceState } = {};
		await Promise.race([
			expect
				.poll(
					async () => {
						const status = await serviceStatus(root);
						observed.state =
							status.state === "running" ? status.service : undefined;
						return observed.state?.pid;
					},
					{ timeout: 15_000 },
				)
				.toBe(child.pid),
			exited.then(async ([code, signal]) => {
				const log = await readFile(logFile, "utf8").catch(() => "");
				throw new Error(
					`Service exited during setup (${code ?? signal}). ${log}`,
				);
			}),
		]);
		if (!observed.state)
			throw new Error("Expected the service to answer its health endpoint");
		return { root, state: observed.state, child, exited, newPids, close };
	} catch (error) {
		await close();
		throw error;
	}
}
