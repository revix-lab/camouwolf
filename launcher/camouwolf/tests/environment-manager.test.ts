import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, symlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import type { BrowserContext } from "playwright-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Geolocation, Locale } from "../../core/src/locales.js";
import { attachBrowserPid } from "../src/browser-process.js";
import {
	type EnvironmentEvent,
	EnvironmentManager,
	type LaunchEnvironment,
} from "../src/environment-manager.js";
import type { Environment } from "../src/environment-store.js";
import { ExitMoved, IdentityDrift, InvalidIP } from "../src/exceptions.js";
import type { IdentityLaunch } from "../src/utils.js";
import {
	FakePersistentContext,
	sleepingProcess,
} from "./browser-process-fixture.js";
import { exit, identity, isolatedStore } from "./environment-fixture.js";
import { BUNDLE_EXE, restoreDeps, stubHost, utils } from "./launch-host.js";

const children: Awaited<ReturnType<typeof sleepingProcess>>[] = [];

async function processFixture(options?: Parameters<typeof sleepingProcess>[0]) {
	const child = await sleepingProcess(options);
	children.push(child);
	return child;
}

async function context(outcome: IdentityLaunch = { verdict: "same", exit }) {
	const child = await processFixture();
	return attachBrowserPid(
		utils.attachIdentityLaunch(new FakePersistentContext(child), outcome),
		child.pid,
	);
}

function asContext(browser: FakePersistentContext) {
	return browser as unknown as BrowserContext;
}

let fixture: Awaited<ReturnType<typeof isolatedStore>>;
let launch: ReturnType<typeof vi.fn<LaunchEnvironment>>;
let manager: EnvironmentManager;
let events: EnvironmentEvent[];
let logger: ReturnType<typeof vi.fn<(line: string) => void>>;

beforeEach(async () => {
	stubHost();
	fixture = await isolatedStore();
	launch = vi
		.fn<LaunchEnvironment>()
		.mockImplementation(async () => asContext(await context()));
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
		await Promise.all(children.splice(0).map((child) => child.close()));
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

it("serializes operations per environment and refuses a second concurrent launch", async () => {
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
	void repeated.catch(() => undefined);
	const edit = manager.update(id, { memo: "serialized edit" });
	try {
		await expect(manager.launch(other.id)).resolves.toMatchObject({
			state: "running",
		});
		expect(manager.state(id)).toBe("starting");
		expect(launch).toHaveBeenCalledTimes(2);
		expect((await fixture.store.read(id)).memo).toBe("");
	} finally {
		release.resolve(context().then(asContext));
		await Promise.allSettled([first, repeated, edit]);
	}
	await expect(first).resolves.toEqual({ state: "running", exit });
	await expect(repeated).rejects.toMatchObject({ code: "state" });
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

const storedProxy = {
	server: "http://proxy.invalid:8080",
	username: "same-fixture-account",
	password: "stored-fixture-password",
};

it.each([
	["host", { server: "http://other.invalid:8080" }],
	["port", { server: "http://proxy.invalid:8081" }],
	["scheme", { server: "https://proxy.invalid:8080" }],
	["username", { username: "other-fixture-account" }],
] as const)("never sends a saved proxy password to a different %s", async (_, patch) => {
	const { id } = await create(storedProxy);
	const { password: _password, ...account } = storedProxy;
	const next = { ...account, ...patch };
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	await manager.update(id, { proxy: next });
	expect(fresh).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ password: "" }),
		4,
	);
	expect((await fixture.store.read(id)).proxy).toEqual(next);
});

it.each([
	"http://proxy.invalid:8080",
	"https://proxy.invalid:8080",
	"socks5://proxy.invalid:1080",
])("switches from an authenticated %s proxy to an unauthenticated SOCKS5 one", async (server) => {
	const { id } = await create({ ...storedProxy, server });
	const next = { server: "socks5://127.0.0.1:1080" };
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	await manager.update(id, { proxy: next });
	expect(fresh).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ scheme: "socks5", username: "", password: "" }),
		4,
	);
	expect((await fixture.store.read(id)).proxy).toEqual(next);
});

it("keeps the same account's omitted password, accepts a replacement and allows direct", async () => {
	const { id } = await create(storedProxy);
	const next = {
		server: "http://PROXY.invalid:8080",
		username: storedProxy.username,
	};
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	await manager.update(id, { proxy: next });
	expect((await fixture.store.read(id)).proxy).toEqual({
		...next,
		password: storedProxy.password,
	});
	expect(fresh.mock.lastCall).toEqual([
		expect.objectContaining({
			host: "proxy.invalid",
			password: storedProxy.password,
		}),
		4,
	]);
	await manager.update(id, {
		proxy: { ...next, password: "replace-fixture-password" },
	});
	expect((await fixture.store.read(id)).proxy).toEqual({
		...next,
		password: "replace-fixture-password",
	});
	await manager.update(id, { proxy: false });
	expect((await fixture.store.read(id)).proxy).toBe(false);
	expect(fresh.mock.lastCall).toEqual([undefined, 4]);
});

it("merges the same SOCKS5 account's password before validating the edit", async () => {
	const { password, ...account } = {
		...storedProxy,
		server: "socks5://proxy.invalid:1080",
	};
	const { id } = await create({ ...account, password });
	const fresh = vi.spyOn(utils.utilsDeps, "freshPublicIp");
	await manager.update(id, { proxy: account });
	expect(fresh).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ scheme: "socks5", password }),
		4,
	);
	expect((await fixture.store.read(id)).proxy).toEqual({
		...account,
		password,
	});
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
		if (success)
			release.resolve(
				context({ verdict: "same", exit, digest }).then(asContext),
			);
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
	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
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

it.each([
	[
		"mixed-case DNS",
		"http://Proxy.MyCorp.Invalid:8080",
		["Proxy.MyCorp.Invalid", "proxy.mycorp.invalid"],
	],
	[
		"expanded and compressed IPv6",
		"http://[2001:db8::1]:8080",
		["2001:0db8:0:0:0:0:0:1", "2001:db8::1"],
	],
] as const)("keeps proxy diagnostics secret with %s endpoints and encoded credentials", async (_, server, hosts) => {
	const username = "private-fixture@account";
	const password = "unique-fixture:/# password";
	const encoded = [username, password].map(encodeURIComponent);
	const environment = await create({ server, username, password });
	const privateText = `spawn --proxy-server=${server} ${hosts.join(" ")} ${encoded.join(":")} ${username} ${password}`;
	launch.mockRejectedValueOnce(new Error(privateText));
	vi.spyOn(utils.utilsDeps, "freshPublicIp").mockRejectedValue(
		new InvalidIP(privateText),
	);

	const errors = await Promise.all(
		[
			manager.launch(environment.id),
			manager.check(environment.id),
			manager.create({
				name: "Proxied",
				proxy: { server, username, password },
				executable_path: BUNDLE_EXE,
			}),
		].map((operation) => operation.catch((error: unknown) => error)),
	);
	expect.soft(errors).toMatchObject([
		{ code: "failed", message: "The browser did not start (Error)." },
		{ code: "failed", message: "Could not look up the exit (InvalidIP)." },
		{ code: "failed", message: "Could not create the identity (InvalidIP)." },
	]);
	const diagnostics = JSON.stringify({
		errors: inspect(errors, { depth: 8 }),
		events,
		logs: logger.mock.calls,
	});
	for (const secret of [...hosts, username, password, ...encoded])
		expect(diagnostics).not.toContain(secret);
	const summary = (await manager.list()).environments[0];
	expect(summary.proxy).toEqual({ server, username });
	for (const secret of [password, encoded[1]])
		expect(JSON.stringify(summary)).not.toContain(secret);
	const direct = await create(false, "Direct");
	launch.mockRejectedValueOnce(new Error("fixture launch detail"));
	await expect(manager.launch(direct.id)).rejects.toMatchObject({
		code: "failed",
		message: expect.stringContaining("fixture launch detail"),
	});
});

async function namedBrowser() {
	const executable = join(fixture.store.root, "Camouwolf");
	await copyFile(process.execPath, executable, constants.COPYFILE_FICLONE);
	return executable;
}

it("refuses to launch or delete when a live local Camouwolf holds the profile", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	const child = await processFixture({
		executable: await namedBrowser(),
		args: [`--user-data-dir=${profile}`],
	});
	await symlink(`${hostname()}-${child.pid}`, join(profile, "SingletonLock"));
	await expect(manager.launch(id)).rejects.toMatchObject({ code: "in-use" });
	await expect(manager.delete(id)).rejects.toMatchObject({ code: "in-use" });
	expect(launch).not.toHaveBeenCalled();
	expect(await fixture.store.read(id)).toHaveProperty("id", id);
});

it("allows launch and delete with stale locks from another host, a dead pid or another executable", async () => {
	const environments = await Promise.all([
		create(false, "foreign"),
		create(false, "dead"),
		create(false, "other executable"),
	]);
	const browserExecutable = await namedBrowser();
	for (const { id, name } of environments) {
		const profile = await fixture.store.userDataDir(id);
		const child = await processFixture({
			executable: name === "foreign" ? browserExecutable : process.execPath,
			args: [`--user-data-dir=${profile}`],
		});
		if (name === "dead") await child.close();
		const host = name === "foreign" ? `different-${hostname()}` : hostname();
		await symlink(`${host}-${child.pid}`, join(profile, "SingletonLock"));
		await expect
			.soft(manager.launch(id), name)
			.resolves.toMatchObject({ state: "running" });
		await manager.stop(id);
		await expect
			.soft(manager.delete(id), name)
			.resolves.toBe(join(fixture.store.trash, `${name}-${id}`));
	}
});

it("never stops a decoy that names the profile but belongs to another process group", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	const decoy = await processFixture({ args: [`--user-data-dir=${profile}`] });
	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
	await manager.launch(id);
	await manager.stop(id);
	expect(await browser.process.exited).toEqual([null, "SIGKILL"]);
	expect(() => process.kill(decoy.pid, 0)).not.toThrow();
});

it("keeps a failed stop in stopping, refuses launch, and retries the same process group", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	const child = await processFixture({ args: [`--user-data-dir=${profile}`] });
	const browser = attachBrowserPid(
		utils.attachIdentityLaunch(new FakePersistentContext(child), {
			verdict: "same",
			exit,
		}),
		child.pid,
	);
	vi.spyOn(browser, "close").mockResolvedValue(undefined);
	launch.mockResolvedValueOnce(asContext(browser));
	await manager.launch(id);

	let now = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
	const kill = process.kill;
	const signals = vi
		.spyOn(process, "kill")
		.mockImplementation((pid, signal) => {
			if (Math.abs(pid) !== child.pid || signal !== "SIGKILL")
				return kill(pid, signal);
			now += 6_000;
			return true;
		});
	try {
		await expect(manager.stop(id)).rejects.toThrow("did not end");
		expect(manager.state(id)).toBe("stopping");
	} finally {
		signals.mockRestore();
		clock.mockRestore();
	}
	await expect
		.soft(manager.launch(id))
		.rejects.toMatchObject({ code: "state" });
	expect(launch).toHaveBeenCalledTimes(1);
	await manager.stop(id);
	expect(manager.state(id)).toBe("stopped");
	expect(await child.exited).toEqual([null, "SIGKILL"]);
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
	release.resolve(context().then(asContext));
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

it("stops a launch accepted behind a queued update and refuses launches after stopAll", async () => {
	const { id } = await create();
	const entered = Promise.withResolvers<void>();
	const unblock = Promise.withResolvers<void>();
	const original = fixture.store.write.bind(fixture.store);
	vi.spyOn(fixture.store, "write").mockImplementationOnce(async (record) => {
		entered.resolve();
		await unblock.promise;
		await original(record);
	});
	const edit = manager.update(id, { memo: "queued before launch" });
	await entered.promise;
	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
	const starting = manager.launch(id);
	const stateAtAcceptance = manager.state(id);
	const stopping = manager.stopAll();
	unblock.resolve();
	await Promise.all([edit, starting, stopping]);

	expect.soft(stateAtAcceptance).toBe("starting");
	expect.soft(manager.state(id)).toBe("stopped");
	expect.soft(launch).toHaveBeenCalledTimes(1);
	if (manager.state(id) === "stopped")
		expect(await browser.process.exited).toEqual([null, "SIGKILL"]);
	await expect(manager.launch(id)).rejects.toMatchObject({ code: "state" });
});

it("reentrant stopAll observes the accepted launch from the starting event", async () => {
	const { id } = await create();
	let shutdown: Promise<void> | undefined;
	manager.once("environment", (event: EnvironmentEvent) => {
		if (event.state === "starting") shutdown = manager.stopAll();
	});
	const started = manager.launch(id);
	await Promise.all([started, shutdown]);
	expect(manager.state(id)).toBe("stopped");
});

it("keeps a close final even when the post-start write then fails", async () => {
	const { id } = await create();
	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
	const entered = Promise.withResolvers<void>();
	const write = Promise.withResolvers<void>();
	vi.spyOn(fixture.store, "write").mockImplementationOnce(() => {
		entered.resolve();
		return write.promise;
	});
	const starting = manager.launch(id);
	await entered.promise;
	try {
		await browser.close();
		expect(manager.state(id)).toBe("stopped");
	} finally {
		write.reject(new Error("fixture write failed after close"));
	}
	await expect.soft(starting).resolves.toEqual({ state: "stopped", exit });
	expect(manager.state(id)).toBe("stopped");
	expect(events.slice(2)).toEqual([
		{ type: "environment", id, state: "stopped" },
		{
			type: "environment",
			id,
			state: "stopped",
			warning: expect.stringContaining("fixture write failed"),
		},
	]);
});

it("drops lifecycle records after operations on unknown ids", async () => {
	const id = randomUUID();
	await expect(manager.check(id)).rejects.toThrow();
	await expect(manager.launch(id)).rejects.toThrow();
	await expect(manager.update(id, { memo: "unwritten" })).rejects.toThrow();
	await expect(manager.delete(id)).rejects.toThrow();
	await manager.stop(id);
	await new Promise<void>((resolve) => setImmediate(resolve));
	// biome-ignore lint/complexity/useLiteralKeys: the records are private.
	expect(manager["lifecycles"]?.size, "retained lifecycle records").toBe(0);
});

it("warns when two running exits have equivalent IPv6 addresses", async () => {
	const first = await create();
	const second = await create();
	const a = { ...exit, ip: "2001:db8::1" };
	const b = { ...exit, ip: "2001:0db8:0:0:0:0:0:1" };
	launch.mockResolvedValueOnce(
		asContext(await context({ verdict: "same", exit: a })),
	);
	launch.mockResolvedValueOnce(
		asContext(await context({ verdict: "same", exit: b })),
	);
	await manager.launch(first.id);
	await manager.launch(second.id);
	const [firstRunning, secondRunning] = events.filter(
		({ state }) => state === "running",
	);
	expect(firstRunning.warning).toBeUndefined();
	expect(secondRunning).toMatchObject({
		id: second.id,
		exit: b,
		warning: expect.stringContaining(first.id),
	});
});

it("waits for every stop and reports the ids whose process groups did not end", async () => {
	const failed = await create();
	const other = await create(false, "Other");
	const bad = await context();
	const good = await context();
	launch
		.mockResolvedValueOnce(asContext(bad))
		.mockResolvedValueOnce(asContext(good));
	await manager.launch(failed.id);
	await manager.launch(other.id);
	const kill = process.kill;
	const signals = vi
		.spyOn(process, "kill")
		.mockImplementation((pid, signal) => {
			if (pid === -bad.process.pid)
				throw Object.assign(new Error("fixture refusal"), { code: "EPERM" });
			return kill(pid, signal);
		});
	try {
		await expect(manager.stopAll()).rejects.toMatchObject({
			code: "failed",
			message: `Environments ${failed.id} did not stop.`,
		});
		expect(manager.state(other.id)).toBe("stopped");
		expect(manager.state(failed.id)).toBe("stopping");
	} finally {
		signals.mockRestore();
	}
});
