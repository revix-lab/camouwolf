import * as childProcess from "node:child_process";
import { once } from "node:events";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOCK_FILE, SERVICE_FILE, type Service } from "../src/service.js";
import {
	ensureService,
	openUi,
	runningService,
	runService,
	serviceStatus,
	spawnService,
	stopService,
} from "../src/service-cli.js";
import { exit, identity } from "./environment-fixture.js";
import { BUNDLE_EXE, restoreDeps, utils } from "./launch-host.js";
import { ask, deadline, serviceFixture } from "./service-fixture.js";

vi.mock("node:child_process", { spy: true });

let fixture: Awaited<ReturnType<typeof serviceFixture>>;
beforeEach(async () => {
	fixture = await serviceFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	restoreDeps();
	await fixture.cleanup();
});

async function staleState() {
	const socket = createServer();
	await once(socket.listen(0, "127.0.0.1"), "listening");
	const { port } = socket.address() as AddressInfo;
	await new Promise<void>((resolve, reject) =>
		socket.close((error) => (error ? reject(error) : resolve())),
	);
	const state = {
		port,
		pid: process.pid,
		token: "stale-fixture-token",
		startedAt: "2000-01-01T00:00:00.000Z",
	};
	await writeFile(join(fixture.root, LOCK_FILE), "stale", { mode: 0o600 });
	await writeFile(join(fixture.root, SERVICE_FILE), JSON.stringify(state), {
		mode: 0o600,
	});
	return state;
}

it("starts one service when six starters race on a stale lock and record", async () => {
	const stale = await staleState();
	await expect(runningService(fixture.root)).resolves.toBeNull();
	const results = await Promise.all(
		Array.from({ length: 6 }, () => fixture.start()),
	);
	const active = results.filter((service) => service !== null);
	expect(active).toHaveLength(1);
	expect(results.filter((service) => service === null)).toHaveLength(5);
	const [winner] = active;
	expect(winner.token).not.toBe(stale.token);
	await expect(runningService(fixture.root)).resolves.toMatchObject({
		port: winner.port,
		token: winner.token,
		pid: process.pid,
	});
});

it("makes concurrent ensureService callers converge on the one service they started", async () => {
	await staleState();
	const callers = 6;
	const gate = Promise.withResolvers<void>();
	const attempts: Promise<Service | null>[] = [];
	const start = vi.fn((root: string, logFile: string) => {
		expect(root).toBe(fixture.root);
		expect(logFile).toBe(fixture.logFile);
		attempts.push(gate.promise.then(() => fixture.start()));
		if (attempts.length === callers) gate.resolve();
	});
	const clients = Array.from({ length: callers }, () =>
		ensureService({
			root: fixture.root,
			logFile: fixture.logFile,
			start,
			timeoutMs: 4000,
		}),
	);
	try {
		const states = await Promise.all(clients);
		const winners = (await Promise.all(attempts)).filter(
			(service) => service !== null,
		);
		expect(winners).toHaveLength(1);
		const [winner] = winners;
		expect(new Set(states.map(({ port }) => port))).toEqual(
			new Set([winner.port]),
		);
		expect(new Set(states.map(({ token }) => token))).toEqual(
			new Set([winner.token]),
		);
		expect(start).toHaveBeenCalledTimes(callers);
	} finally {
		gate.resolve();
		await Promise.allSettled(clients);
		await Promise.allSettled(attempts);
	}
});

it("rejects a service record whose valid port answers only to a different token", async () => {
	const service = await fixture.launch();
	await writeFile(
		join(fixture.root, SERVICE_FILE),
		JSON.stringify({
			port: service.port,
			pid: process.pid,
			token: "stale-fixture-token",
			startedAt: "2000-01-01T00:00:00.000Z",
		}),
	);
	await expect(runningService(fixture.root)).resolves.toBeNull();
});

it("rejects a service record whose port another server now answers with 200", async () => {
	const other = createHttpServer((_request, response) =>
		response.end('{"ok":true}'),
	);
	await once(other.listen(0, "127.0.0.1"), "listening");
	try {
		const { port } = other.address() as AddressInfo;
		await writeFile(
			join(fixture.root, SERVICE_FILE),
			JSON.stringify({
				port,
				pid: process.pid,
				token: "stale-fixture-token",
				startedAt: "2000-01-01T00:00:00.000Z",
			}),
		);
		await expect(runningService(fixture.root)).resolves.toBeNull();
	} finally {
		other.closeAllConnections();
		other.close();
	}
});

it("stops the daemon through stopService and reports that it is no longer running", async () => {
	const service = await fixture.launch();
	await expect(
		stopService({ root: fixture.root, timeoutMs: 3000 }),
	).resolves.toBe(true);
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(0);
	expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		running: false,
	});
	await expect(stopService({ root: fixture.root })).resolves.toBe(false);
});

it("runService drains and removes its files after SIGTERM", async () => {
	const listeners = process.listenerCount("SIGTERM");
	const completion = runService({
		...fixture.options,
		logFile: fixture.logFile,
	});
	try {
		await expect
			.poll(() => process.listenerCount("SIGTERM"), { timeout: 3000 })
			.toBe(listeners + 1);
		expect(process.emit("SIGTERM")).toBe(true);
		await expect(
			deadline(completion, "termination signal shutdown"),
		).resolves.toBe(0);
		expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
		expect(process.listenerCount("SIGTERM")).toBe(listeners);
		for (const file of [SERVICE_FILE, LOCK_FILE])
			await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
				code: "ENOENT",
			});
		expect(await readFile(fixture.logFile, "utf8")).toContain(
			"service: stopped",
		);
	} finally {
		const current = await runningService(fixture.root);
		if (current) await ask(current, "/api/service/stop", { method: "POST" });
		await deadline(completion, "runService cleanup");
	}
});

it("reports the daemon and count of running environments without its token", async () => {
	const service = await fixture.launch();
	const summary = {
		id: "fixture-id",
		name: "Sample",
		memo: "",
		version: 1,
		createdAt: identity.exit.checkedAt,
		lastUsedAt: null,
		proxy: false,
		os: identity.os,
		exit: { ...identity.exit, ...exit },
	} as const;
	fixture.manager.list.mockResolvedValue({
		environments: [
			{ ...summary, state: "running" },
			{ ...summary, id: "other-fixture-id", state: "stopped" },
		],
		unreadable: [],
	});
	const status = await serviceStatus(fixture.root);
	expect(status).toEqual({
		running: true,
		port: service.port,
		pid: process.pid,
		environments: 1,
	});
	expect(JSON.stringify(status)).not.toContain(service.token);
});

it("opens the UI on loopback with the token only in the fragment", async () => {
	const service = await fixture.launch();
	const open = vi
		.fn<(url: string) => Promise<void>>()
		.mockResolvedValue(undefined);
	await expect(
		openUi({ root: fixture.root, logFile: fixture.logFile, open }),
	).resolves.toBe(service.port);
	expect(open).toHaveBeenCalledExactlyOnceWith(
		`http://127.0.0.1:${service.port}/#token=${service.token}`,
	);
	const [target] = open.mock.calls[0];
	const url = new URL(target);
	expect(url.search).toBe("");
	expect(url.hash).toBe(`#token=${service.token}`);
});

it("spawns the detached daemon without inheriting DEBUG", () => {
	const unref = vi.fn();
	const spawn = vi
		.spyOn(childProcess, "spawn")
		.mockReturnValue({ unref } as unknown as childProcess.ChildProcess);
	vi.spyOn(utils.utilsDeps, "environ").mockReturnValue({
		CAMOUWOLF_EXECUTABLE_PATH: BUNDLE_EXE,
	});
	vi.stubEnv("DEBUG", "pw:api");
	vi.stubEnv("CAMOUWOLF_SERVICE_TEST_VALUE", "untouched");

	spawnService(fixture.root, fixture.logFile);
	expect(spawn).toHaveBeenCalledTimes(1);
	expect(spawn.mock.calls[0]).toMatchObject([
		process.execPath,
		[
			expect.stringMatching(/cli\.js$/),
			"service",
			"run",
			"--root",
			fixture.root,
			"--log",
			fixture.logFile,
		],
		{
			detached: true,
			stdio: "ignore",
			env: { CAMOUWOLF_SERVICE_TEST_VALUE: "untouched" },
		},
	]);
	const options = spawn.mock.calls[0][2];
	expect(options?.env).not.toHaveProperty("DEBUG");
	expect(unref).toHaveBeenCalledTimes(1);
});
