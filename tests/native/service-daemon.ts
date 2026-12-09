import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ServiceState } from "dcodebrowser/dcodebrowser/service.js";
import { serviceStatus } from "dcodebrowser/dcodebrowser/service-cli.js";
import type { BrowserRun } from "../browser.js";
import { browserPids } from "./browser-pids.js";

export async function startDaemon(
	run: Pick<BrowserRun, "directory" | "options">,
	page?: string,
) {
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
				DCODEBROWSER_TEST_LAUNCH_OPTIONS: JSON.stringify(launchOptions),
				DCODEBROWSER_TEST_SERVICE_PAGE: page,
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
		const deadline = performance.now() + 5000;
		while (newPids().length) {
			if (performance.now() >= deadline)
				throw new Error("The service left browser processes running");
			await sleep(50);
		}
	}
	try {
		const state = await Promise.race([
			(async (): Promise<ServiceState> => {
				const deadline = performance.now() + 15_000;
				while (
					performance.now() < deadline &&
					child.exitCode === null &&
					child.signalCode === null
				) {
					const status = await serviceStatus(root, 500);
					if (status.state === "running" && status.service.pid === child.pid)
						return status.service;
					await sleep(30);
				}
				throw new Error("Expected the service to answer its health endpoint");
			})(),
			exited.then(async ([code, signal]) => {
				const log = await readFile(logFile, "utf8").catch(() => "");
				throw new Error(
					`Service exited during setup (${code ?? signal}). ${log}`,
				);
			}),
		]);
		return { root, logFile, state, child, exited, newPids, close };
	} catch (error) {
		await close();
		throw error;
	}
}
