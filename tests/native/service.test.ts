import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	LOCK_FILE,
	SERVICE_FILE,
	type ServiceState,
	TOKEN_HEADER,
} from "camouwolf/camouwolf/service.js";
import {
	serviceStatus,
	serviceRequest,
} from "camouwolf/camouwolf/service-cli.js";
import { expect } from "vitest";
import { type BrowserRun, test } from "../browser.js";
import { browserPids } from "./browser-pids.js";

async function startDaemon(run: BrowserRun, page?: string) {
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
		let state: ServiceState | null = null;
		await Promise.race([
			expect
				.poll(
					async () => {
						const status = await serviceStatus(root);
						state = status.state === "running" ? status.service : null;
						return state?.pid;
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
		if (!state)
			throw new Error("Expected the service to answer its health endpoint");
		return { root, state, child, exited, newPids, close };
	} catch (error) {
		await close();
		throw error;
	}
}

async function createEnvironment(state: ServiceState) {
	const response = await fetch(
		`http://127.0.0.1:${state.port}/api/environments`,
		{
			method: "POST",
			headers: {
				[TOKEN_HEADER]: state.token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				name: "Cookie session",
				proxy: false,
				locale: "fr-FR",
			}),
			signal: AbortSignal.timeout(15_000),
		},
	);
	expect(response.status).toBe(201);
	const environment: unknown = await response.json();
	expect(environment).toMatchObject({
		id: expect.any(String),
		proxy: false,
		state: "stopped",
	});
	return (environment as { id: string }).id;
}

async function launchEnvironment(state: ServiceState, id: string) {
	const response = await serviceRequest(
		state,
		"POST",
		`/api/environments/${id}/launch`,
	);
	expect(response.status).toBe(200);
	expect(response.body).toMatchObject({ state: "running" });
}

test("persists a cookie across HTTP stop and relaunch and drains the daemon cleanly", async ({
	run,
}) => {
	const visits: string[] = [];
	const site = createServer((request, response) => {
		if (request.url === "/session") {
			visits.push(request.headers.cookie ?? "");
			if (visits.length === 1)
				response.setHeader(
					"Set-Cookie",
					"service-session=saved; Max-Age=3600; Path=/",
				);
		}
		response.end("Fixture page");
	});
	try {
		await once(site.listen(0, "127.0.0.1"), "listening");
		const { port } = site.address() as AddressInfo;
		const daemon = await startDaemon(run, `http://127.0.0.1:${port}/session`);
		try {
			const { state } = daemon;
			const id = await createEnvironment(state);
			await launchEnvironment(state, id);
			expect(visits).toEqual([""]);
			expect(run.processes().roots).toHaveLength(1);
			expect(daemon.newPids().length).toBeGreaterThan(0);
			const holders = execFileSync(
				"/usr/sbin/lsof",
				["-t", join(daemon.root, LOCK_FILE)],
				{
					encoding: "utf8",
					timeout: 5000,
				},
			)
				.trim()
				.split(/\s+/)
				.map(Number);
			expect(holders).toEqual([daemon.child.pid]);

			const stop = await serviceRequest(
				state,
				"POST",
				`/api/environments/${id}/stop`,
			);
			expect(stop.status).toBe(204);
			await expect.poll(daemon.newPids, { timeout: 5000 }).toEqual([]);
			await launchEnvironment(state, id);
			expect(visits).toEqual(["", "service-session=saved"]);

			const shutdown = await serviceRequest(state, "POST", "/api/service/stop");
			expect(shutdown).toEqual({
				status: 200,
				body: { ok: true, failed: [], filesLeft: [] },
			});
			await expect.poll(daemon.newPids, { timeout: 5000 }).toEqual([]);
			await expect.poll(() => daemon.child.exitCode, { timeout: 5000 }).toBe(0);
			expect(await daemon.exited).toEqual([0, null]);
			for (const file of [SERVICE_FILE, LOCK_FILE])
				await expect(lstat(join(daemon.root, file))).rejects.toMatchObject({
					code: "ENOENT",
				});
			await expect(serviceStatus(daemon.root)).resolves.toEqual({
				state: "absent",
			});
		} finally {
			await daemon.close();
		}
	} finally {
		site.closeAllConnections();
		site.close();
	}
});

test("SIGKILL of the service leaves no browser processes from this run", async ({
	run,
}) => {
	const daemon = await startDaemon(run);
	try {
		const id = await createEnvironment(daemon.state);
		await launchEnvironment(daemon.state, id);
		expect(run.processes().roots).toHaveLength(1);
		expect(daemon.newPids().length).toBeGreaterThan(0);

		expect(daemon.child.kill("SIGKILL")).toBe(true);
		await expect.poll(daemon.newPids, { timeout: 5000 }).toEqual([]);
		expect(await daemon.exited).toEqual([null, "SIGKILL"]);
		await expect(serviceStatus(daemon.root)).resolves.toEqual({
			state: "absent",
		});
	} finally {
		await daemon.close();
	}
});

test.for([
	"SIGINT",
	"SIGTERM",
	"SIGHUP",
] as const)("the daemon owns %s and closes its running browser and service files", async (signal, {
	run,
}) => {
	const daemon = await startDaemon(run);
	try {
		const id = await createEnvironment(daemon.state);
		await launchEnvironment(daemon.state, id);
		expect(run.processes().roots).toHaveLength(1);
		expect(daemon.newPids().length).toBeGreaterThan(0);

		expect(daemon.child.kill(signal)).toBe(true);
		await expect.poll(daemon.newPids, { timeout: 5000 }).toEqual([]);
		await expect.poll(() => daemon.child.exitCode, { timeout: 5000 }).toBe(0);
		expect(await daemon.exited).toEqual([0, null]);
		for (const file of [SERVICE_FILE, LOCK_FILE])
			await expect(lstat(join(daemon.root, file))).rejects.toMatchObject({
				code: "ENOENT",
			});
	} finally {
		await daemon.close();
	}
});
