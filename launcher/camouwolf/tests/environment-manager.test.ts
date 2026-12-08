import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import type { BrowserContext } from "playwright-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Geolocation, Locale } from "../../core/src/locales.js";
import {
	type EnvironmentEvent,
	EnvironmentManager,
	type LaunchEnvironment,
} from "../src/environment-manager.js";
import type { Environment } from "../src/environment-store.js";
import { ExitMoved, IdentityDrift } from "../src/exceptions.js";
import type { IdentityLaunch } from "../src/utils.js";
import { exit, identity, isolatedStore } from "./environment-fixture.js";
import { BUNDLE_EXE, restoreDeps, stubHost, utils } from "./launch-host.js";

class FakeContext extends EventEmitter {
	async close() {
		this.emit("close");
	}
}

function context(outcome: IdentityLaunch = { verdict: "same", exit }) {
	return utils.attachIdentityLaunch(
		new FakeContext(),
		outcome,
	) as unknown as BrowserContext;
}

let fixture: Awaited<ReturnType<typeof isolatedStore>>;
let launch: ReturnType<typeof vi.fn<LaunchEnvironment>>;
let manager: EnvironmentManager;
let events: EnvironmentEvent[];
let logger: ReturnType<typeof vi.fn<(line: string) => void>>;

beforeEach(async () => {
	stubHost();
	fixture = await isolatedStore();
	launch = vi.fn<LaunchEnvironment>().mockImplementation(async () => context());
	logger = vi.fn();
	manager = new EnvironmentManager({ store: fixture.store, launch, logger });
	events = [];
	manager.on("environment", (event: EnvironmentEvent) => events.push(event));
});

afterEach(async () => {
	try {
		await manager.stopAll();
	} finally {
		vi.restoreAllMocks();
		restoreDeps();
		await fixture.cleanup();
	}
});

function create(proxy: Environment["proxy"] = false, name = "Example") {
	return fixture.store.create({ name, memo: "", proxy, identity });
}

it("emits the start and stop transitions and refuses destructive operations while running", async () => {
	const { id } = await create();
	expect(manager.state(id)).toBe("stopped");
	const running = { state: "running", exit };
	await expect(manager.launch(id)).resolves.toEqual(running);
	expect(manager.state(id)).toBe("running");
	await expect(manager.delete(id)).rejects.toMatchObject({ code: "state" });
	await expect(
		manager.update(id, { proxy: { server: "proxy.invalid" } }),
	).rejects.toMatchObject({ code: "state" });
	expect((await fixture.store.read(id)).proxy).toBe(false);
	await expect(
		manager.update(id, { memo: "can edit while running" }),
	).resolves.toMatchObject({ memo: "can edit while running" });

	await manager.stop(id);
	await manager.stop(id);
	expect(manager.state(id)).toBe("stopped");
	expect(events).toEqual([
		{ type: "environment", id, state: "starting" },
		{ type: "environment", id, ...running },
		{ type: "environment", id, state: "stopping" },
		{ type: "environment", id, state: "stopped" },
	]);
	await expect(manager.delete(id)).resolves.toBe(
		join(fixture.store.trash, `Example-${id}`),
	);
});

it("serializes operations per environment and starts concurrent launches only once", async () => {
	const { id } = await create();
	const other = await create(false, "Other");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<BrowserContext>();
	launch.mockImplementationOnce(() => {
		entered.resolve();
		return release.promise;
	});
	const first = manager.launch(id);
	await entered.promise;
	const repeated = manager.launch(id);
	const edit = manager.update(id, { memo: "serialized edit" });
	try {
		await expect(manager.launch(other.id)).resolves.toMatchObject({
			state: "running",
		});
		expect(manager.state(id)).toBe("starting");
		expect(launch).toHaveBeenCalledTimes(2);
		expect((await fixture.store.read(id)).memo).toBe("");
	} finally {
		release.resolve(context());
		await Promise.allSettled([first, repeated, edit]);
	}
	await expect(first).resolves.toEqual({ state: "running", exit });
	await expect(repeated).resolves.toEqual({ state: "running", exit });
	await expect(edit).resolves.toMatchObject({
		memo: "serialized edit",
		state: "running",
	});
	expect(launch).toHaveBeenCalledTimes(2);
	expect((await fixture.store.read(id)).lastUsedAt).not.toBeNull();
});

const keys = ["navigator.hardwareConcurrency", "fonts"];
const digest = {
	"navigator.hardwareConcurrency": "accepted-cpu",
	fonts: "accepted-fonts",
};

it("confirms the exact changed keys and relaunches with the launcher's digest", async () => {
	const { id } = await create();
	launch.mockRejectedValueOnce(new IdentityDrift(keys, digest));
	const request = {
		confirmDrift: [...keys].reverse(),
		digest: { fonts: "caller-digest" },
	};
	await expect(manager.launch(id, request)).resolves.toEqual({
		state: "running",
		exit,
	});
	expect(launch).toHaveBeenCalledTimes(2);
	expect(launch.mock.calls[1][0].identity?.configDigest).toEqual(digest);
	expect((await fixture.store.read(id)).identity.configDigest).toEqual(digest);
});

it.each([
	["absent", undefined],
	["different", ["fonts", "timezone"]],
	["partial", ["fonts"]],
] as const)("asks for confirmation without saving when the confirmed keys are %s", async (_, confirmed) => {
	const environment = await create();
	launch.mockRejectedValueOnce(new IdentityDrift(keys, digest));
	await expect(
		manager.launch(
			environment.id,
			confirmed ? { confirmDrift: [...confirmed] } : {},
		),
	).resolves.toEqual({ needsConfirm: keys });
	expect(launch).toHaveBeenCalledTimes(1);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
	expect(events.map(({ state }) => state)).toEqual(["starting", "stopped"]);
});

it("reports a moved exit and goes back to stopped without saving", async () => {
	const environment = await create();
	launch.mockRejectedValueOnce(
		new ExitMoved(
			{ country: exit.country, timezone: exit.timezone },
			{ country: "FR", timezone: "Europe/Paris" },
		),
	);
	await expect(manager.launch(environment.id)).rejects.toMatchObject({
		code: "moved",
	});
	expect(events.map(({ state }) => state)).toEqual(["starting", "stopped"]);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
});

it("keeps an omitted proxy password, accepts a replacement and allows direct", async () => {
	const { id } = await create({
		server: "http://old.invalid",
		username: "fixture-account",
		password: "original-fixture",
	});
	const next = {
		server: "http://new.invalid",
		username: "next-fixture-account",
	};
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	await manager.update(id, { proxy: next });
	expect((await fixture.store.read(id)).proxy).toEqual({
		...next,
		password: "original-fixture",
	});
	expect(fresh.mock.lastCall).toEqual([
		expect.objectContaining({
			host: "new.invalid",
			password: "original-fixture",
		}),
		4,
	]);
	await manager.update(id, { proxy: { ...next, password: "new-fixture" } });
	expect((await fixture.store.read(id)).proxy).toEqual({
		...next,
		password: "new-fixture",
	});
	await manager.update(id, { proxy: false });
	expect((await fixture.store.read(id)).proxy).toBe(false);
	expect(fresh.mock.lastCall).toEqual([undefined, 4]);
});

it("refuses a null or moved proxy update and leaves the entire record intact", async () => {
	const environment = await create();
	await expect(
		manager.update(environment.id, { proxy: null as unknown as false }),
	).rejects.toMatchObject({ code: "invalid" });
	expect(await fixture.store.read(environment.id)).toEqual(environment);
	vi.spyOn(utils.utilsDeps, "getGeolocation").mockResolvedValue(
		new Geolocation(new Locale("fr", "FR"), 2.35, 48.85, "Europe/Paris"),
	);
	await expect(
		manager.update(environment.id, {
			name: "not saved",
			memo: "not saved",
			proxy: { server: "http://moved.invalid" },
		}),
	).rejects.toMatchObject({ code: "moved" });
	expect(await fixture.store.read(environment.id)).toEqual(environment);
});

it.each([
	true,
	false,
])("saves a version-only digest only after a successful launch (%s)", async (success) => {
	const environment = await create();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<BrowserContext>();
	launch.mockImplementationOnce(() => {
		entered.resolve();
		return release.promise;
	});
	const result = manager.launch(environment.id);
	const observed = result.catch((error: unknown) => error);
	await entered.promise;
	try {
		expect(await fixture.store.read(environment.id)).toEqual(environment);
	} finally {
		if (success) release.resolve(context({ verdict: "same", exit, digest }));
		else release.reject(new Error("fixture launch failed"));
		await observed;
	}
	if (success) {
		await expect(result).resolves.toMatchObject({ state: "running" });
		expect(
			(await fixture.store.read(environment.id)).identity.configDigest,
		).toEqual(digest);
	} else {
		await expect(result).rejects.toMatchObject({ code: "failed" });
		expect(await fixture.store.read(environment.id)).toEqual(environment);
	}
});

it("becomes stopped when the window closes on its own", async () => {
	const { id } = await create();
	const browser = context();
	launch.mockResolvedValueOnce(browser);
	await manager.launch(id);
	await browser.close();
	expect(manager.state(id)).toBe("stopped");
	expect(events.map(({ state }) => state)).toEqual([
		"starting",
		"running",
		"stopped",
	]);
	expect((await manager.list()).environments[0].state).toBe("stopped");
});

it("warns on the second running environment that shares an exit IP", async () => {
	const first = await create();
	const second = await create();
	await manager.launch(first.id);
	await manager.launch(second.id);
	const running = events.filter(({ state }) => state === "running");
	expect(running[0].warning).toBeUndefined();
	expect(running[1]).toMatchObject({
		id: second.id,
		exit,
		warning: expect.stringContaining(first.id),
	});
	expect(running[1].warning).toContain("same IP");
});

it("redacts the proxy from errors and diagnostics and keeps passwords out of list", async () => {
	const host = "private-fixture-endpoint.invalid";
	const username = "private-fixture@account";
	const password = "unique-fixture:/# password";
	const server = `http://${host}:8080`;
	const encoded = [username, password].map(encodeURIComponent);
	const environment = await create({ server, username, password });
	launch.mockRejectedValueOnce(
		new Error(
			`spawn --proxy-server=${server} http://${encoded.join(":")}@${host}:8080 ${username} ${password}`,
		),
	);
	const error = await manager
		.launch(environment.id)
		.catch((error: unknown) => error);
	expect(error).toMatchObject({
		code: "failed",
		message: expect.stringContaining("<proxy>"),
	});
	const diagnostics = JSON.stringify({
		error: inspect(error, { depth: 8 }),
		event: events,
		logs: logger.mock.calls,
	});
	for (const secret of [host, username, password, ...encoded])
		expect(diagnostics).not.toContain(secret);
	const summary = (await manager.list()).environments[0];
	expect(summary.proxy).toEqual({ server, username });
	for (const secret of [password, encoded[1]])
		expect(JSON.stringify(summary)).not.toContain(secret);
});

async function withProfileProcess(
	args: string[],
	run: (pid: number, exited: Promise<unknown[]>) => Promise<void>,
) {
	const child = spawn(
		process.execPath,
		["-e", "setInterval(() => {}, 1000)", "--", ...args],
		{
			stdio: "ignore",
		},
	);
	const exited = once(child, "exit");
	try {
		await once(child, "spawn");
		if (!child.pid) throw new Error("Fixture process has no PID");
		await run(child.pid, exited);
	} finally {
		child.kill("SIGKILL");
		await exited;
	}
}

it("refuses a profile whose SingletonLock names a live process using its exact flag", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	await withProfileProcess([`--user-data-dir=${profile}`], async (pid) => {
		await symlink(`host-${pid}`, join(profile, "SingletonLock"));
		await expect(manager.launch(id)).rejects.toMatchObject({ code: "in-use" });
		expect(launch).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});
});

it("ignores other processes with profile paths or longer flag values in their argv", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	const realProfile = await realpath(profile);
	await withProfileProcess(
		[
			join(profile, "x"),
			`--user-data-dir=${profile}/x`,
			`--database=${realProfile}/Crashpad-extra`,
		],
		async (pid) => {
			await symlink(`host-${pid}`, join(profile, "SingletonLock"));
			await expect(manager.launch(id)).resolves.toMatchObject({
				state: "running",
			});
			await manager.stop(id);
			expect(() => process.kill(pid, 0)).not.toThrow();
		},
	);
});

it("keeps a failed stop in stopping and retries cleanup without re-closing", async () => {
	const { id } = await create();
	const profile = await realpath(await fixture.store.userDataDir(id));
	const browser = context();
	const close = vi.spyOn(browser, "close");
	launch.mockResolvedValueOnce(browser);
	await manager.launch(id);

	await withProfileProcess(
		[`--database=${profile}/Crashpad`, "extra"],
		async (pid, exited) => {
			let now = Date.now();
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
			const kill = process.kill;
			const signals = vi
				.spyOn(process, "kill")
				.mockImplementation((target, signal) => {
					if (target !== pid || signal !== "SIGKILL")
						return kill(target, signal);
					now += 6_000;
					return true;
				});
			try {
				await expect(manager.stop(id)).rejects.toMatchObject({
					code: "failed",
					message: expect.stringContaining("did not end"),
				});
				expect(signals).toHaveBeenCalledWith(pid, "SIGKILL");
				expect(manager.state(id)).toBe("stopping");
			} finally {
				signals.mockRestore();
				clock.mockRestore();
			}

			await manager.stop(id);
			expect(manager.state(id)).toBe("stopped");
			expect(close).toHaveBeenCalledTimes(1);
			expect(await exited).toEqual([null, "SIGKILL"]);
		},
	);
});

it("waits for a starting environment and stops it in stopAll", async () => {
	const { id } = await create();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<BrowserContext>();
	launch.mockImplementationOnce(() => {
		entered.resolve();
		return release.promise;
	});
	const running = manager.launch(id);
	await entered.promise;

	const stopping = manager.stopAll();
	release.resolve(context());
	await Promise.all([stopping, running]);
	expect(manager.state(id)).toBe("stopped");
	expect(events.map(({ state }) => state)).toEqual([
		"starting",
		"running",
		"stopping",
		"stopped",
	]);
});

it("asks again if the host drifts after a confirmed relaunch", async () => {
	const { id } = await create();
	const laterKeys = ["timezone"];
	launch.mockRejectedValueOnce(new IdentityDrift(keys, digest));
	launch.mockRejectedValueOnce(
		new IdentityDrift(laterKeys, { timezone: "new-drift" }),
	);
	await expect(manager.launch(id, { confirmDrift: keys })).resolves.toEqual({
		needsConfirm: laterKeys,
	});
	expect(launch).toHaveBeenCalledTimes(2);
	expect((await fixture.store.read(id)).identity.configDigest).toEqual(digest);
	expect(events.map(({ state }) => state)).toEqual(["starting", "stopped"]);
});

it("stays running and emits a warning when the post-launch write fails", async () => {
	const environment = await create();
	vi.spyOn(fixture.store, "write").mockRejectedValueOnce(
		new Error("fixture write failure"),
	);
	await expect(manager.launch(environment.id)).resolves.toEqual({
		state: "running",
		exit,
	});
	expect(manager.state(environment.id)).toBe("running");
	expect(events).toEqual([
		{ type: "environment", id: environment.id, state: "starting" },
		{ type: "environment", id: environment.id, state: "running", exit },
		{
			type: "environment",
			id: environment.id,
			state: "running",
			exit,
			warning: expect.stringContaining("fixture write failure"),
		},
	]);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
});

it("refuses an unparseable proxy before creating or updating an environment", async () => {
	const proxy = { server: "ftp://invalid-proxy.invalid" };
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	const geolocation = vi.spyOn(utils.utilsDeps, "getGeolocation");
	await expect(
		manager.create({ name: "Invalid", proxy, executable_path: BUNDLE_EXE }),
	).rejects.toMatchObject({ code: "invalid" });
	expect(await manager.list()).toEqual({ environments: [], unreadable: [] });
	const environment = await create();
	await expect(manager.update(environment.id, { proxy })).rejects.toMatchObject(
		{ code: "invalid" },
	);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
	expect(fresh).not.toHaveBeenCalled();
	expect(geolocation).not.toHaveBeenCalled();
});
