import * as childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import * as fsSync from "node:fs";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import {
	createServer as createHttpServer,
	type ServerResponse,
} from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnvironmentError } from "../src/environment-manager.js";
import {
	LOCK_FILE,
	lockHeld,
	SERVICE_FILE,
	type Service,
	TOKEN_HEADER,
} from "../src/service.js";
import {
	ensureService,
	openUi,
	runService,
	type StartedService,
	serviceRequest,
	serviceStatus,
	spawnService,
	stopService,
} from "../src/service-cli.js";
import { BUNDLE_EXE, restoreDeps, utils } from "./launch-host.js";
import { ask, deadline, serviceFixture } from "./service-fixture.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs", async (importActual) => {
	const fs = await importActual<typeof import("node:fs")>();
	return { ...fs, openSync: vi.fn(fs.openSync) };
});

let fixture: Awaited<ReturnType<typeof serviceFixture>>;
beforeEach(async () => {
	fixture = await serviceFixture();
	vi.stubEnv("DEBUG", undefined);
	vi.stubEnv("NODE_DEBUG", undefined);
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	restoreDeps();
	await fixture.cleanup();
});

async function withHeldLock<T>(run: () => Promise<T>) {
	const fd = fsSync.openSync(
		join(fixture.root, LOCK_FILE),
		fsSync.constants.O_RDWR |
			fsSync.constants.O_CREAT |
			fsSync.constants.O_NONBLOCK |
			0x20,
		0o600,
	);
	try {
		return await run();
	} finally {
		fsSync.closeSync(fd);
	}
}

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
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "absent",
	});
	const results = await Promise.all(
		Array.from({ length: 6 }, () => fixture.start()),
	);
	const active = results.filter((service) => service !== null);
	expect(active).toHaveLength(1);
	expect(results.filter((service) => service === null)).toHaveLength(5);
	const [winner] = active;
	expect(winner.token).not.toBe(stale.token);
	await expect(serviceStatus(fixture.root)).resolves.toMatchObject({
		state: "running",
		service: { port: winner.port, token: winner.token, pid: process.pid },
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
		const abort = new AbortController();
		const attempt = gate.promise.then(() =>
			fixture.start({ signal: abort.signal }),
		);
		attempts.push(attempt);
		if (attempts.length === callers) gate.resolve();
		return {
			cancel: async () => {
				abort.abort();
				return (await attempt)
					? ("published" as const)
					: ("cancelled" as const);
			},
		};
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
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "unresponsive",
		pid: process.pid,
	});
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
		await withHeldLock(async () => {
			await expect(serviceStatus(fixture.root)).resolves.toEqual({
				state: "unresponsive",
				pid: process.pid,
			});
		});
	} finally {
		other.closeAllConnections();
		other.close();
	}
});

it("stops the daemon through stopService and reports that it is no longer running", async () => {
	const service = await fixture.launch();
	await expect(
		stopService({ root: fixture.root, timeoutMs: 3000 }),
	).resolves.toEqual({ ok: true, failed: [], filesLeft: [] });
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(0);
	expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "absent",
	});
	await expect(stopService({ root: fixture.root })).resolves.toBeNull();
});

it("runService drains and removes its files after SIGTERM", async () => {
	const listeners = process.listenerCount("SIGTERM");
	const completion = runService({
		...fixture.options,
		logFile: fixture.logFile,
	});
	try {
		await expect
			.poll(async () => (await serviceStatus(fixture.root)).state, {
				timeout: 3000,
			})
			.toBe("running");
		expect(process.listenerCount("SIGTERM")).toBe(listeners + 1);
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
		const current = await serviceStatus(fixture.root);
		if (current.state === "running")
			await ask(current.service, "/api/service/stop", { method: "POST" });
		await deadline(completion, "runService cleanup");
	}
});

it("reports the daemon and its running count from health without listing", async () => {
	const service = await fixture.launch();
	fixture.manager.runningCount.mockReturnValue(1);
	const status = await serviceStatus(fixture.root);
	expect(status).toMatchObject({
		state: "running",
		service: { port: service.port, pid: process.pid },
		health: { ok: true, pid: process.pid, environments: 1 },
	});
	if (status.state !== "running") throw new Error("Expected a running service");
	expect(status.health.startedAt).toBe(status.service.startedAt);
	expect(fixture.manager.list).not.toHaveBeenCalled();
});

it("opens the UI on loopback with a one-time code and no token in the URL", async () => {
	const service = await fixture.launch();
	const open = vi
		.fn<(url: string) => Promise<void>>()
		.mockResolvedValue(undefined);
	await expect(
		openUi({ root: fixture.root, logFile: fixture.logFile, open }),
	).resolves.toBe(service.port);
	expect(open).toHaveBeenCalledTimes(1);
	const [target] = open.mock.calls[0];
	const url = new URL(target);
	expect(url.origin).toBe(`http://127.0.0.1:${service.port}`);
	expect(url.pathname).toBe("/");
	expect(url.search).toBe("");
	expect(url.hash).toMatch(/^#code=[A-Za-z0-9_-]+$/);
	expect(target).not.toContain(service.token);
});

it.each([
	"published",
	"failed",
] as const)("spawns without debug output and accepts the %s IPC answer", async (answer) => {
	const child = Object.assign(new EventEmitter(), {
		connected: true,
		unref: vi.fn(),
		kill: vi.fn(),
		send: vi.fn(),
		disconnect: vi.fn(() => {
			child.connected = false;
		}),
	});
	const spawn = vi
		.spyOn(childProcess, "spawn")
		.mockClear()
		.mockReturnValue(child as unknown as childProcess.ChildProcess);
	vi.spyOn(utils.utilsDeps, "environ").mockReturnValue({
		DCODEBROWSER_EXECUTABLE_PATH: BUNDLE_EXE,
	});
	vi.stubEnv("DEBUG", "pw:api");
	vi.stubEnv("NODE_DEBUG", "child_process");
	vi.stubEnv("DCODEBROWSER_SERVICE_TEST_VALUE", "untouched");

	const owned = spawnService(fixture.root, fixture.logFile);
	expect(spawn).toHaveBeenCalledTimes(1);
	expect(spawn.mock.calls[0]).toMatchObject([
		process.execPath,
		[
			expect.stringMatching(/cli\.js$/),
			"service",
			"run",
			"--client",
			"--root",
			fixture.root,
			"--log",
			fixture.logFile,
		],
		{
			detached: true,
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			env: { DCODEBROWSER_SERVICE_TEST_VALUE: "untouched" },
		},
	]);
	const options = spawn.mock.calls[0][2];
	expect(options?.env).not.toHaveProperty("DEBUG");
	expect(options?.env).not.toHaveProperty("NODE_DEBUG");
	expect(child.unref).toHaveBeenCalledTimes(1);
	const cancelled = owned.cancel(500);
	expect(child.send).toHaveBeenCalledExactlyOnceWith(
		"cancel",
		expect.any(Function),
	);
	child.emit("message", answer);
	await expect(cancelled).resolves.toBe(answer);
	expect(child.disconnect).toHaveBeenCalledOnce();
	expect(child.kill).not.toHaveBeenCalled();
});

it("reports absent for a free lock even when a stale service record exists", async () => {
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "absent",
	});
	await staleState();
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "absent",
	});
});

it("reports unresponsive for a held lock with no healthy server", async () => {
	const stale = await staleState();
	await withHeldLock(async () => {
		await expect(serviceStatus(fixture.root)).resolves.toEqual({
			state: "unresponsive",
			pid: stale.pid,
		});
	});
});

it("waits out a draining service before starting a replacement", async () => {
	const old = await fixture.launch();
	const previous = await serviceStatus(fixture.root);
	expect(previous.state).toBe("running");
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		entered.resolve();
		return gate.promise;
	});
	const shutdown = old.shutdown();
	await entered.promise;
	let attempt: Promise<Service | null> | undefined;
	const start = vi.fn(() => {
		expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
		attempt = fixture.start();
		return { cancel: async () => "published" as const };
	});
	const client = ensureService({
		root: fixture.root,
		logFile: fixture.logFile,
		start,
		timeoutMs: 4000,
	});
	void client.catch(() => undefined);
	try {
		expect(start).not.toHaveBeenCalled();
		await expect(serviceStatus(fixture.root)).resolves.toMatchObject({
			state: "unresponsive",
		});
		expect(start).not.toHaveBeenCalled();
	} finally {
		gate.resolve();
		await shutdown;
	}
	try {
		const replacement = await client;
		expect(start).toHaveBeenCalledTimes(1);
		expect(replacement.token).not.toBe(old.token);
		expect(replacement).toMatchObject({ token: (await attempt)?.token });
	} finally {
		await attempt;
	}
});

it("times out a held service lock without trying to start another service", async () => {
	await staleState();
	const start = vi.fn();
	await withHeldLock(async () => {
		await expect(
			ensureService({
				root: fixture.root,
				logFile: fixture.logFile,
				start,
				timeoutMs: 100,
			}),
		).rejects.toThrow("holds the lock and does not answer");
	});
	expect(start).not.toHaveBeenCalled();
});

it("does not lose a starter when a client briefly holds and repeatedly probes the lock", async () => {
	const file = join(fixture.root, LOCK_FILE);
	const actual = await vi.importActual<typeof fsSync>("node:fs");
	const probe = actual.openSync(
		file,
		actual.constants.O_RDWR | actual.constants.O_CREAT | 0x20,
		0o600,
	);
	let released = false;
	let contention = 0;
	function release() {
		if (!released) {
			released = true;
			actual.closeSync(probe);
		}
	}
	vi.spyOn(fsSync, "openSync").mockImplementation((filename, flags, mode) => {
		try {
			return actual.openSync(filename, flags, mode);
		} catch (error) {
			if (
				filename === file &&
				typeof flags === "number" &&
				(flags & actual.constants.O_RDWR) !== 0 &&
				(error as NodeJS.ErrnoException).code === "EAGAIN"
			) {
				contention++;
				release();
			}
			throw error;
		}
	});
	let observations = 0;
	const checking = setInterval(() => {
		for (let i = 0; i < 20; i++) {
			lockHeld(file);
			observations++;
		}
	}, 1);
	try {
		await expect(fixture.start({ lockWaitMs: 750 })).resolves.not.toBeNull();
		expect(contention).toBe(1);
		expect(observations).toBeGreaterThan(0);
	} finally {
		clearInterval(checking);
		release();
	}
});

it("waits to return a stop result while the manager drains and refuses a second stop", async () => {
	const service = await fixture.launch();
	const opened = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		opened.resolve();
		return gate.promise;
	});
	let finished = false;
	const stop = stopService({ root: fixture.root, timeoutMs: 3000 }).then(
		(result) => {
			finished = true;
			return result;
		},
	);
	void stop.catch(() => undefined);
	try {
		await deadline(opened.promise, "manager drain");
		await expect(serviceStatus(fixture.root)).resolves.toEqual({
			state: "unresponsive",
			pid: process.pid,
		});
		expect(finished).toBe(false);
		await expect(stopService({ root: fixture.root })).rejects.toThrow(
			/does not answer.*stopping, or stuck/,
		);
		expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(true);
	} finally {
		gate.resolve();
	}
	await expect(stop).resolves.toEqual({
		ok: true,
		failed: [],
		filesLeft: [],
	});
	await expect(service.closed).resolves.toBe(0);
	expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
});

it.each([
	"pid",
	"startedAt",
] as const)("returns a stopped instance's outcome when the locked record has a new %s", async (field) => {
	const header = TOKEN_HEADER.toLowerCase();
	const state = {
		port: 0,
		pid: process.pid,
		token: "fixture-token",
		startedAt: "2000-01-01T00:00:00.000Z",
	};
	const file = join(fixture.root, SERVICE_FILE);
	const lock = join(fixture.root, LOCK_FILE);
	const replied = Promise.withResolvers<void>();
	const observed = Promise.withResolvers<void>();
	let sent = false;
	const server = createHttpServer((request, response) => {
		if (request.headers[header] !== state.token) {
			response.writeHead(401).end();
			return;
		}
		if (request.url === "/api/health") {
			response.end(
				JSON.stringify({
					ok: true,
					pid: state.pid,
					startedAt: state.startedAt,
					environments: 0,
				}),
			);
		} else {
			response.once("finish", () => {
				sent = true;
				replied.resolve();
			});
			response.end('{"ok":true,"failed":[],"filesLeft":[]}');
		}
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	state.port = (server.address() as AddressInfo).port;
	try {
		await writeFile(file, JSON.stringify(state));
		await withHeldLock(async () => {
			const actual = await vi.importActual<typeof fsSync>("node:fs");
			vi.spyOn(fsSync, "openSync").mockImplementation(
				(filename, flags, mode) => {
					if (filename === lock && sent) observed.resolve();
					return actual.openSync(filename, flags, mode);
				},
			);
			let ended = false;
			const stop = stopService({ root: fixture.root, timeoutMs: 2000 }).then(
				(value) => {
					ended = true;
					return value;
				},
			);
			void stop.catch(() => undefined);
			await deadline(replied.promise, "mock stop response");
			await deadline(observed.promise, "client checking the old lock");
			expect(ended).toBe(false);
			await writeFile(
				file,
				JSON.stringify({
					...state,
					[field]: field === "pid" ? state.pid + 1 : "2000-01-02T00:00:00.000Z",
				}),
			);
			await expect(stop).resolves.toEqual({
				ok: true,
				failed: [],
				filesLeft: [],
			});
			expect(lockHeld(lock)).toBe(true);
		});
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it.each([
	[true, ["id-a"]],
	[false, []],
] as const)("returns the failure outcome through stopService (identified ids: %s)", async (identified, ids) => {
	const service = await fixture.launch();
	fixture.manager.stopAll.mockRejectedValueOnce(
		identified
			? new EnvironmentError("Fixture did not stop.", "failed", [...ids])
			: new Error("Unexpected fixture error"),
	);
	await expect(
		stopService({ root: fixture.root, timeoutMs: 3000 }),
	).resolves.toEqual({ ok: false, failed: ids, filesLeft: [] });
	await expect(service.closed).resolves.toBe(1);
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
});

it("hides the sign-in code and token when the opener error quotes its URL", async () => {
	const service = await fixture.launch();
	const open = vi.fn(async (url: string) => {
		throw new Error(`opener failed: ${url}`);
	});
	const problem = await openUi({
		root: fixture.root,
		logFile: fixture.logFile,
		open,
	}).catch((error: unknown) => error);
	expect(open).toHaveBeenCalledTimes(1);
	const [target] = open.mock.calls[0];
	const code = new URLSearchParams(new URL(target).hash.slice(1)).get("code");
	expect(code).toEqual(expect.any(String));
	expect(problem).toHaveProperty(
		"message",
		"Could not open the page in the default browser.",
	);
	expect(String(problem)).not.toContain(code);
	expect(String(problem)).not.toContain(service.token);
});

it("does not follow a health redirect or forward its token", async () => {
	const hits = vi.fn();
	const target = createHttpServer((request, response) => {
		hits(request.headers[TOKEN_HEADER.toLowerCase()]);
		response.end("{}");
	});
	await once(target.listen(0, "127.0.0.1"), "listening");
	const targetPort = (target.address() as AddressInfo).port;
	const first = vi.fn();
	const redirect = createHttpServer((request, response) => {
		first(request.headers[TOKEN_HEADER.toLowerCase()]);
		response
			.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/moved` })
			.end("{}");
	});
	try {
		await once(redirect.listen(0, "127.0.0.1"), "listening");
		const state = {
			port: (redirect.address() as AddressInfo).port,
			token: "fixture-token",
			pid: process.pid,
			startedAt: "2000-01-01T00:00:00.000Z",
		};
		await writeFile(join(fixture.root, SERVICE_FILE), JSON.stringify(state));
		await withHeldLock(async () => {
			await expect(serviceStatus(fixture.root)).resolves.toEqual({
				state: "unresponsive",
				pid: state.pid,
			});
			expect(first).toHaveBeenCalledExactlyOnceWith(state.token);
			expect(hits).not.toHaveBeenCalled();
		});
	} finally {
		redirect.closeAllConnections();
		redirect.close();
		target.closeAllConnections();
		target.close();
	}
});

it("rejects a health answer larger than 64 KiB even if it is valid JSON", async () => {
	const state = {
		port: 0,
		token: "fixture-token",
		pid: process.pid,
		startedAt: "2000-01-01T00:00:00.000Z",
	};
	const server = createHttpServer((_request, response) =>
		response.end(
			JSON.stringify({
				ok: true,
				pid: state.pid,
				startedAt: state.startedAt,
				environments: 0,
			}) + " ".repeat(64 * 1024),
		),
	);
	await once(server.listen(0, "127.0.0.1"), "listening");
	try {
		state.port = (server.address() as AddressInfo).port;
		await writeFile(join(fixture.root, SERVICE_FILE), JSON.stringify(state));
		await withHeldLock(async () => {
			await expect(serviceRequest(state, "GET", "/api/health")).rejects.toThrow(
				"answer is too large",
			);
			await expect(serviceStatus(fixture.root)).resolves.toEqual({
				state: "unresponsive",
				pid: state.pid,
			});
		});
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it("reaches the service directly with Node's environment HTTP proxy enabled", async () => {
	const service = await fixture.launch();
	const seen = vi.fn();
	const proxy = createHttpServer((request, response) => {
		seen(request.url);
		response.writeHead(502).end();
	});
	await once(proxy.listen(0, "127.0.0.1"), "listening");
	try {
		const endpoint = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
		const { stdout } = await promisify(childProcess.execFile)(
			process.execPath,
			[
				fileURLToPath(new URL("./service-status-child.mjs", import.meta.url)),
				fixture.root,
			],
			{
				timeout: 5000,
				env: {
					...process.env,
					NODE_USE_ENV_PROXY: "1",
					HTTP_PROXY: endpoint,
					http_proxy: endpoint,
					NO_PROXY: "",
					no_proxy: "",
				},
			},
		);
		expect(JSON.parse(stdout)).toEqual({
			state: "running",
			port: service.port,
		});
		expect(seen).not.toHaveBeenCalled();
	} finally {
		proxy.closeAllConnections();
		proxy.close();
	}
});

it("reports an unwritable log once and continues serving until stopped", async () => {
	await mkdir(fixture.logFile);
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const completion = runService({
		...fixture.options,
		logFile: fixture.logFile,
	});
	try {
		await expect
			.poll(() => serviceStatus(fixture.root), { timeout: 3000 })
			.toMatchObject({ state: "running" });
		expect(
			stderr.mock.calls.filter(([line]) =>
				String(line).includes("logging stopped"),
			),
		).toHaveLength(1);
		await expect(
			stopService({ root: fixture.root, timeoutMs: 3000 }),
		).resolves.toEqual({ ok: true, failed: [], filesLeft: [] });
		await expect(deadline(completion, "log failure shutdown")).resolves.toBe(0);
	} finally {
		stderr.mockRestore();
		const current = await serviceStatus(fixture.root);
		if (current.state === "running")
			await ask(current.service, "/api/service/stop", { method: "POST" });
		await deadline(completion, "runService cleanup").catch(() => undefined);
	}
});

it.each([
	["DEBUG", "pw:api"],
	["NODE_DEBUG", "child_process"],
])("refuses %s before creating the service lock or log", async (name, value) => {
	vi.stubEnv(name, value);
	const completion = runService({
		...fixture.options,
		logFile: fixture.logFile,
	});
	try {
		await expect(deadline(completion, `${name} refusal`, 750)).rejects.toThrow(
			`Unset ${name}`,
		);
		for (const path of [fixture.logFile, join(fixture.root, LOCK_FILE)])
			await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		const current = await serviceStatus(fixture.root);
		if (current.state === "running")
			await ask(current.service, "/api/service/stop", { method: "POST" });
		await completion.catch(() => undefined);
	}
});

it("retries when the first detached start loses the service lock", async () => {
	await staleState();
	const attempts: Promise<Service | null>[] = [];
	const lost = Promise.withResolvers<Service | null>();
	const firstCancel = vi.fn(async () => "cancelled" as const);
	const winnerCancel = vi.fn(async () => "published" as const);
	const start = vi.fn(() => {
		const first = attempts.length === 0;
		const attempt = first
			? withHeldLock(() => fixture.start({ lockWaitMs: 10 })).then(
					(service) => {
						lost.resolve(service);
						return service;
					},
				)
			: fixture.start();
		attempts.push(attempt);
		return first ? { cancel: firstCancel } : { cancel: winnerCancel };
	});
	try {
		const current = await ensureService({
			root: fixture.root,
			logFile: fixture.logFile,
			start,
			timeoutMs: 2200,
		});
		await expect(
			deadline(lost.promise, "first start outcome"),
		).resolves.toBeNull();
		expect(start).toHaveBeenCalledTimes(2);
		expect(firstCancel).toHaveBeenCalledExactlyOnceWith(2000);
		expect(winnerCancel).toHaveBeenCalledExactlyOnceWith(2000);
		await expect(serviceStatus(fixture.root)).resolves.toMatchObject({
			state: "running",
			service: current,
		});
	} finally {
		await Promise.all(attempts);
	}
});

it.each([
	"request",
	"ensureService",
] as const)("enforces an elapsed deadline for %s despite a trickling response", async (operation) => {
	const server = createHttpServer((_request, response) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.write("{");
		const trickle = setInterval(() => response.write(" "), 100);
		response.once("close", () => clearInterval(trickle));
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const state = {
		port: (server.address() as AddressInfo).port,
		pid: process.pid,
		startedAt: "2000-01-01T00:00:00.000Z",
		token: "trickle-fixture",
	};
	try {
		await writeFile(join(fixture.root, SERVICE_FILE), JSON.stringify(state));
		await withHeldLock(async () => {
			const start = vi.fn();
			const client =
				operation === "request"
					? serviceRequest(state, "GET", "/api/health", 500)
					: ensureService({
							root: fixture.root,
							logFile: fixture.logFile,
							start,
							timeoutMs: 1000,
						});
			await expect(
				deadline<unknown>(client, "elapsed client deadline", 2000),
			).rejects.toThrow(
				operation === "request"
					? "The service did not answer in time."
					: "holds the lock and does not answer",
			);
			expect(start).not.toHaveBeenCalled();
		});
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

it("cancels a delayed child so it cannot publish after the service is stopped", async () => {
	const spawned = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const attempts: Promise<Service | null>[] = [];
	let cancelled = false;
	const cancel = vi.fn(async () => {
		cancelled = true;
		return "cancelled" as const;
	});
	const start = vi.fn(() => {
		attempts.push(
			release.promise.then(() => (cancelled ? null : fixture.start())),
		);
		spawned.resolve();
		return { cancel };
	});
	const client = ensureService({
		root: fixture.root,
		logFile: fixture.logFile,
		start,
		timeoutMs: 2000,
	});
	void client.catch(() => undefined);
	try {
		await deadline(spawned.promise, "delayed child to be started");
		const winner = await fixture.launch();
		expect((await client).port).toBe(winner.port);
		await expect(stopService({ root: fixture.root })).resolves.toMatchObject({
			ok: true,
		});
		release.resolve();
		expect(
			(await Promise.all(attempts)).map((service) => service === null),
		).toEqual([true]);
		expect(cancel).toHaveBeenCalledExactlyOnceWith(2000);
		await expectServiceAbsent();
	} finally {
		release.resolve();
		await Promise.allSettled([client, ...attempts]);
	}
});

it("cancels every child on the start deadline and reports failed or silent cancellations", async () => {
	const release = Promise.withResolvers<void>();
	const children: StartedService[] = [];
	const attempts: Promise<Service | null>[] = [];
	const start = vi.fn(() => {
		const abort = new AbortController();
		attempts.push(
			release.promise.then(() => fixture.start({ signal: abort.signal })),
		);
		const answer = children.length === 0 ? "failed" : "silent";
		const child = {
			cancel: vi.fn(async () => {
				abort.abort();
				return answer;
			}),
		};
		children.push(child);
		return child;
	});
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		await expect(
			ensureService({
				root: fixture.root,
				logFile: fixture.logFile,
				start,
				timeoutMs: 1900,
			}),
		).rejects.toThrow("The service did not start within 1.9 s");
		expect(children).toHaveLength(2);
		release.resolve();
		expect(
			(await Promise.all(attempts)).map((service) => service === null),
		).toEqual([true, true]);
		for (const child of children)
			expect(child.cancel).toHaveBeenCalledExactlyOnceWith(2000);
		expect(stderr.mock.calls).toEqual([
			[
				expect.stringContaining(
					"1 service process(es) did not answer a cancel within 2 s",
				),
			],
			[
				expect.stringContaining(
					`1 service process(es) failed to start or to remove their files; ${fixture.logFile} has why.`,
				),
			],
		]);
		await expectServiceAbsent();
	} finally {
		release.resolve();
		await Promise.allSettled(attempts);
	}
});

it("does not start a child when the deadline has already expired", async () => {
	const start = vi.fn(() => ({
		cancel: vi.fn(async () => "cancelled" as const),
	}));
	await expect(
		ensureService({
			root: fixture.root,
			logFile: fixture.logFile,
			start,
			timeoutMs: 0,
		}),
	).rejects.toThrow("The service did not start within 0 s");
	expect(start).not.toHaveBeenCalled();
	await expectServiceAbsent();
});

async function expectServiceAbsent() {
	await expect(serviceStatus(fixture.root)).resolves.toEqual({
		state: "absent",
	});
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
}

const cli = fileURLToPath(
	new URL("../../dist/dcodebrowser/src/cli.js", import.meta.url),
);
const preload = new URL("./service-process-preload.mjs", import.meta.url).href;

function cliArgs(command: string, instrumented = false) {
	return [
		...(instrumented ? ["--import", preload] : []),
		cli,
		"service",
		command,
		"--root",
		fixture.root,
		"--log",
		fixture.logFile,
	];
}

function cliEnv() {
	const {
		DEBUG: _debug,
		NODE_DEBUG: _nodeDebug,
		NODE_OPTIONS: _nodeOptions,
		...env
	} = process.env;
	return {
		...env,
		HOME: fixture.sandbox,
		DCODEBROWSER_EXECUTABLE_PATH: BUNDLE_EXE,
	};
}

function pidIsAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function readDaemonPids(gate: string) {
	return (await readFile(join(gate, "pids"), "utf8"))
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.map(Number);
}

function killFixtureChild(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

it("leaves no daemon after concurrent CLI starts followed by immediate stop", async () => {
	const gate = join(fixture.sandbox, "start-gate");
	await mkdir(gate);
	await writeFile(join(gate, "pids"), "");
	const exec = promisify(childProcess.execFile);
	const env = {
		...cliEnv(),
		NODE_OPTIONS: `--import=${preload}`,
		DCODEBROWSER_TEST_SERVICE_GATE: gate,
	};
	const starts = Array.from({ length: 6 }, () =>
		exec(process.execPath, cliArgs("start"), { env, timeout: 8000 }),
	);
	const started = Promise.all(starts);
	void started.catch(() => undefined);
	try {
		await expect
			.poll(async () => (await readDaemonPids(gate)).length, { timeout: 4000 })
			.toBeGreaterThanOrEqual(starts.length);
		await writeFile(join(gate, "publish"), "");
		const outputs = await started;
		expect(new Set(outputs.map(({ stdout }) => stdout)).size).toBe(1);
		expect(outputs[0].stdout).toMatch(/The service is running on port \d+/);
		const stopped = await exec(process.execPath, cliArgs("stop"), {
			env,
			timeout: 5000,
		});
		expect(stopped.stdout).toContain("The service has stopped.");
		await writeFile(join(gate, "release"), "");
		const owned = await readDaemonPids(gate);
		await expect
			.poll(() => owned.filter(pidIsAlive), { timeout: 3000 })
			.toEqual([]);
		const status = await exec(process.execPath, cliArgs("status"), {
			env,
			timeout: 5000,
		});
		expect(status.stdout).toContain("The service is not running.");
		await expectServiceAbsent();
	} finally {
		await writeFile(join(gate, "publish"), "");
		await writeFile(join(gate, "release"), "");
		await Promise.allSettled(starts);
		const owned = await readDaemonPids(gate);
		for (const pid of owned) killFixtureChild(pid);
		await expect
			.poll(() => owned.filter(pidIsAlive), { timeout: 3000 })
			.toEqual([]);
	}
});

it.each([
	"stopService",
	"CLI",
] as const)("reports read-only shutdown cleanup through %s", async (client) => {
	const service = await fixture.launch();
	await chmod(fixture.root, 0o500);
	try {
		if (client === "CLI") {
			await expect(
				promisify(childProcess.execFile)(process.execPath, cliArgs("stop"), {
					env: cliEnv(),
					timeout: 5000,
				}),
			).rejects.toMatchObject({
				code: 1,
				stderr: expect.stringContaining(
					"The service could not remove service.json and service.lock; its log has why.",
				),
			});
		} else {
			await expect(stopService({ root: fixture.root })).resolves.toEqual({
				ok: false,
				failed: [],
				filesLeft: [SERVICE_FILE, LOCK_FILE],
			});
		}
		await expect(
			deadline(service.closed, "read-only service shutdown"),
		).resolves.toBe(1);
		for (const file of [SERVICE_FILE, LOCK_FILE]) {
			const path = join(fixture.root, file);
			await expect(lstat(path)).resolves.toBeDefined();
			expect(fixture.logger).toHaveBeenCalledWith(
				`service: could not remove ${path}: EACCES`,
			);
		}
		expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
		await expect(serviceStatus(fixture.root)).resolves.toEqual({
			state: "absent",
		});
	} finally {
		await chmod(fixture.root, 0o700);
	}
});

it("handles SIGTERM while startup is waiting to take the lock", async () => {
	const actual =
		await vi.importActual<typeof childProcess>("node:child_process");
	let child: childProcess.ChildProcess | undefined;
	let exited: Promise<unknown[]> | undefined;
	const lock = join(fixture.root, LOCK_FILE);
	let inode: number | undefined;
	try {
		await withHeldLock(async () => {
			inode = (await lstat(lock)).ino;
			child = actual.spawn(process.execPath, cliArgs("run", true), {
				env: cliEnv(),
				stdio: ["ignore", "ignore", "ignore", "ipc"],
			});
			exited = once(child, "exit");
			void exited.catch(() => undefined);
			const signal = once(child, "message");
			void signal.catch(() => undefined);
			await expect
				.poll(
					async () =>
						(await lstat(fixture.logFile).catch(() => null))?.isFile(),
					{ timeout: 3000 },
				)
				.toBe(true);
			expect(child.kill("SIGTERM")).toBe(true);
			await expect(
				deadline(signal, "daemon receiving SIGTERM"),
			).resolves.toEqual(["SIGTERM received", undefined]);
		});
		if (!exited) throw new Error("The service process was not started");
		await expect(
			deadline(exited, "startup signal shutdown", 3000),
		).resolves.toEqual([0, null]);
		await expect(serviceStatus(fixture.root)).resolves.toEqual({
			state: "absent",
		});
		await expect(lstat(join(fixture.root, SERVICE_FILE))).rejects.toMatchObject(
			{ code: "ENOENT" },
		);
		expect(inode).toBeDefined();
		await expect(lstat(lock)).resolves.toMatchObject({ ino: inode });
		const log = await readFile(fixture.logFile, "utf8");
		expect(log).toContain("service: cancelled");
		expect(log).not.toContain("service: stopping");
		expect(log).not.toContain("service: stopped");
	} finally {
		if (child && child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exited;
	}
});

it("preserves the daemon another client adopted when its owner times out", async () => {
	const probe = Promise.withResolvers<ServerResponse>();
	const server = createHttpServer((_request, response) =>
		probe.resolve(response),
	);
	const release = Promise.withResolvers<void>();
	await once(server.listen(0, "127.0.0.1"), "listening");
	const timeoutMs = 5000;
	let held: Promise<void> | undefined;
	let owner: ReturnType<typeof ensureService> | undefined;
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		await writeFile(
			join(fixture.root, SERVICE_FILE),
			JSON.stringify({
				port: (server.address() as AddressInfo).port,
				pid: process.pid,
				startedAt: "2000-01-01T00:00:00.000Z",
				token: "pending-fixture",
			}),
		);
		const startedAt = Date.now();
		const cancel = vi.fn(async () => "published" as const);
		const start = vi.fn(() => {
			held = withHeldLock(() => release.promise);
			return { cancel };
		});
		owner = ensureService({
			root: fixture.root,
			logFile: fixture.logFile,
			timeoutMs,
			start,
		});
		void owner.catch(() => undefined);
		const response = await deadline(
			probe.promise,
			"owner probing the pending child",
		);
		release.resolve();
		await held;
		const published = await fixture.launch();
		const secondStart = vi.fn(() => {
			throw new Error("Expected to adopt the published service");
		});
		expect(
			(await ensureService({ root: fixture.root, start: secondStart })).port,
		).toBe(published.port);
		expect(secondStart).not.toHaveBeenCalled();

		vi.setSystemTime(startedAt + timeoutMs + 1);
		response.writeHead(503).end("{}");
		await expect(owner).rejects.toThrow("holds the lock and does not answer");
		const after = await serviceStatus(fixture.root);
		expect(after.state).toBe("running");
		if (after.state === "running")
			expect(after.service.port).toBe(published.port);
		expect(cancel).toHaveBeenCalledExactlyOnceWith(2000);
	} finally {
		release.resolve();
		server.closeAllConnections();
		server.close();
		await Promise.allSettled([held, owner]);
		vi.useRealTimers();
	}
});

it.each([
	"before",
	"after",
] as const)("kills the CLI client %s publication without a late or lost daemon", async (phase) => {
	const gate = join(fixture.sandbox, "start-gate");
	await mkdir(gate);
	await writeFile(join(gate, "pids"), "");
	const actual =
		await vi.importActual<typeof childProcess>("node:child_process");
	const child = actual.spawn(process.execPath, cliArgs("start"), {
		env: {
			...cliEnv(),
			NODE_OPTIONS: `--import=${preload}`,
			DCODEBROWSER_TEST_SERVICE_GATE: gate,
			DCODEBROWSER_TEST_HOLD_SERVICE_CHANNEL: phase === "after" ? "1" : "",
		},
		stdio: "ignore",
	});
	const exited = once(child, "exit");
	void exited.catch(() => undefined);
	try {
		const winner = join(gate, "winner");
		await expect
			.poll(() => readFile(winner, "utf8").catch(() => ""), { timeout: 3000 })
			.toMatch(/^\d+$/);
		const daemonPid = Number(await readFile(winner, "utf8"));
		if (phase === "after") {
			expect(child.kill("SIGSTOP")).toBe(true);
			await writeFile(join(gate, "publish"), "");
			await expect
				.poll(async () => (await serviceStatus(fixture.root)).state, {
					timeout: 3000,
				})
				.toBe("running");
			await expect
				.poll(
					async () =>
						(
							await lstat(join(gate, "disconnect-deferred")).catch(() => null)
						)?.isFile(),
					{ timeout: 3000 },
				)
				.toBe(true);
		} else {
			expect((await serviceStatus(fixture.root)).state).toBe("absent");
		}
		expect(child.kill("SIGINT")).toBe(true);
		if (phase === "after") child.kill("SIGCONT");
		await expect(deadline(exited, "CLI SIGINT exit")).resolves.toEqual([
			null,
			"SIGINT",
		]);
		if (phase === "before") {
			await writeFile(join(gate, "publish"), "");
			await writeFile(join(gate, "release"), "");
			await expect
				.poll(async () => (await readDaemonPids(gate)).filter(pidIsAlive), {
					timeout: 3000,
				})
				.toEqual([]);
			expect(await readFile(fixture.logFile, "utf8")).toContain(
				"service: cancelled",
			);
			await expectServiceAbsent();
		} else {
			await expect
				.poll(
					async () =>
						(
							await lstat(join(gate, "disconnected")).catch(() => null)
						)?.isFile(),
					{ timeout: 3000 },
				)
				.toBe(true);
			const status = await serviceStatus(fixture.root);
			expect(status.state).toBe("running");
			if (status.state === "running")
				expect(status.service.pid).toBe(daemonPid);
			expect(pidIsAlive(daemonPid)).toBe(true);
			await expect(stopService({ root: fixture.root })).resolves.toEqual({
				ok: true,
				failed: [],
				filesLeft: [],
			});
			await expect
				.poll(() => pidIsAlive(daemonPid), { timeout: 3000 })
				.toBe(false);
			await expectServiceAbsent();
		}
	} finally {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exited;
		const ids = await readDaemonPids(gate);
		for (const pid of ids) killFixtureChild(pid);
		await expect
			.poll(() => ids.filter(pidIsAlive), { timeout: 3000 })
			.toEqual([]);
	}
});

it.each([
	"stopService",
	"CLI",
] as const)("reports only an immutable service.lock through %s", async (client) => {
	const service = await fixture.launch();
	const lock = join(fixture.root, LOCK_FILE);
	const exec = promisify(childProcess.execFile);
	try {
		await exec("chflags", ["uchg", lock]);
		if (client === "CLI") {
			await expect(
				exec(process.execPath, cliArgs("stop"), {
					env: cliEnv(),
					timeout: 5000,
				}),
			).rejects.toMatchObject({
				code: 1,
				stderr: expect.stringContaining(
					"The service could not remove service.lock; its log has why.",
				),
			});
		} else {
			await expect(stopService({ root: fixture.root })).resolves.toEqual({
				ok: false,
				failed: [],
				filesLeft: [LOCK_FILE],
			});
		}
		await expect(service.closed).resolves.toBe(1);
		await expect(lstat(join(fixture.root, SERVICE_FILE))).rejects.toMatchObject(
			{ code: "ENOENT" },
		);
		await expect(lstat(lock)).resolves.toBeDefined();
		expect(lockHeld(lock)).toBe(false);
		expect(fixture.logger).toHaveBeenCalledWith(
			`service: could not remove ${lock}: EPERM`,
		);
	} finally {
		await exec("chflags", ["nouchg", lock]);
	}
});

it("cancels on SIGTERM before taking the lock without draining the manager", async () => {
	let completion: Promise<number> | undefined;
	try {
		await withHeldLock(async () => {
			completion = runService({ ...fixture.options, logFile: fixture.logFile });
			expect(process.emit("SIGTERM")).toBe(true);
			await expect(
				deadline(completion, "waiting starter to cancel", 1000),
			).resolves.toBe(0);
			expect(fixture.manager.stopAll).not.toHaveBeenCalled();
			await expect(
				lstat(join(fixture.root, SERVICE_FILE)),
			).rejects.toMatchObject({ code: "ENOENT" });
			expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(true);
		});
	} finally {
		await completion;
	}
});

it("reports failure over IPC when a cancelled publish cannot clean up its files", async () => {
	const gate = join(fixture.sandbox, "publication");
	await mkdir(gate);
	const actual =
		await vi.importActual<typeof childProcess>("node:child_process");
	const child = actual.spawn(
		process.execPath,
		[...cliArgs("run", true), "--client"],
		{
			env: { ...cliEnv(), DCODEBROWSER_TEST_PAUSE_PUBLICATION: gate },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		},
	);
	const exited = once(child, "exit");
	const disconnected = once(child, "disconnect");
	const finished = Promise.all([exited, disconnected]);
	void finished.catch(() => undefined);
	const answers: unknown[] = [];
	child.on("message", (answer) => answers.push(answer));
	try {
		await expect
			.poll(
				async () =>
					(await lstat(join(gate, "recorded")).catch(() => null))?.isFile(),
				{ timeout: 3000 },
			)
			.toBe(true);
		await chmod(fixture.root, 0o500);
		await new Promise<void>((resolve, reject) =>
			child.send("cancel", (error) => (error ? reject(error) : resolve())),
		);
		await expect
			.poll(
				async () =>
					(
						await lstat(join(gate, "cancel-received")).catch(() => null)
					)?.isFile(),
				{ timeout: 3000 },
			)
			.toBe(true);
		await writeFile(join(gate, "resume"), "");
		const [exit] = await deadline(
			finished,
			"failed cancellation exit and IPC disconnect",
		);
		expect.soft(exit).toEqual([1, null]);
		expect.soft(answers).toEqual(["failed"]);
		const log = await readFile(fixture.logFile, "utf8");
		for (const file of [SERVICE_FILE, LOCK_FILE]) {
			const path = join(fixture.root, file);
			expect(log).toContain(`service: could not remove ${path}: EACCES`);
			await expect(lstat(path)).resolves.toBeDefined();
		}
		expect
			.soft(log)
			.toContain(
				"The start was cancelled, and the service's files could not all be removed.",
			);
		expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
	} finally {
		await chmod(fixture.root, 0o700);
		await writeFile(join(gate, "resume"), "");
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await finished;
	}
});
