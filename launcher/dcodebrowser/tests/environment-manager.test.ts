import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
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
import * as localBrowser from "../src/local-browser.js";
import type { IdentityLaunch } from "../src/utils.js";
import {
	FakePersistentContext,
	sleepingProcess,
} from "./browser-process-fixture.js";
import { exit, identity, isolatedStore } from "./environment-fixture.js";
import {
	BUNDLE_EXE,
	BUNDLE_VERSION,
	MACOS_RECORD,
	quietly,
	restoreDeps,
	stubHost,
	utils,
} from "./launch-host.js";

vi.mock("node:fs/promises", { spy: true });

let executablePath: string;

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
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	fixture = await isolatedStore();
	executablePath = join(dirname(fixture.store.root), "DCodeBrowser");
	await fs.symlink(BUNDLE_EXE, executablePath);
	vi.spyOn(utils.utilsDeps, "environ").mockReturnValue({
		DCODEBROWSER_EXECUTABLE_PATH: executablePath,
	});
	vi.spyOn(utils.utilsDeps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(utils.utilsDeps, "generateFingerprint").mockImplementation(() =>
		structuredClone(MACOS_RECORD),
	);
	launch = vi
		.fn<LaunchEnvironment>()
		.mockImplementation(async () => asContext(await context()));
	logger = vi.fn();
	manager = new EnvironmentManager({
		store: fixture.store,
		launch,
		logger,
		executable_path: executablePath,
	});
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

async function create(proxy: Environment["proxy"] = false, name = "Example") {
	const { environment } = await fixture.store.create({
		name,
		memo: "",
		proxy,
		identity,
		canvasNoise: false,
	});
	return environment;
}

it("defaults the canvas switch off without storing or launching with a token", async () => {
	const summary = await manager.create({
		name: "Default canvas",
		proxy: false,
		os: "macos",
	});
	expect.soft(summary.canvasNoise).toBe(false);
	expect(
		JSON.parse(await fs.readFile(fixture.file(summary.id), "utf8")),
	).not.toHaveProperty("canvasToken");
	await manager.launch(summary.id);
	expect(launch.mock.lastCall?.[0]?.config).toBeUndefined();
});

it("keeps one private canvas token per environment across launches and toggles", async () => {
	const firstToken = "1".repeat(32);
	const secondToken = "2".repeat(32);
	vi.spyOn(utils.utilsDeps, "farblingToken")
		.mockReturnValueOnce(firstToken)
		.mockReturnValueOnce(secondToken);
	const first = await manager.create({
		name: "First",
		proxy: false,
		os: "macos",
		canvasNoise: true,
	});
	const initiallyOff = await manager.create({
		name: "Second",
		proxy: false,
		os: "macos",
	});
	expect(initiallyOff.canvasNoise).toBe(false);
	const second = await manager.update(initiallyOff.id, { canvasNoise: true });
	expect.soft(first.canvasNoise).toBe(true);
	expect.soft(second.canvasNoise).toBe(true);
	expect
		.soft(await fixture.store.read(first.id))
		.toMatchObject({ canvasNoise: true, canvasToken: firstToken });
	expect
		.soft(await fixture.store.read(second.id))
		.toMatchObject({ canvasNoise: true, canvasToken: secondToken });

	await manager.launch(first.id);
	expect
		.soft(launch.mock.lastCall?.[0]?.config?.["canvas:farblingToken"])
		.toBe(firstToken);
	await expect
		.soft(manager.update(first.id, { canvasNoise: false }))
		.rejects.toMatchObject({
			code: "state",
			message: expect.stringContaining("change its canvas"),
		});
	await manager.stop(first.id);
	const disabled = await manager.update(first.id, { canvasNoise: false });
	expect.soft(disabled.canvasNoise).toBe(false);
	expect
		.soft(await fixture.store.read(first.id))
		.toMatchObject({ canvasNoise: false, canvasToken: firstToken });
	await manager.launch(first.id);
	expect(launch.mock.lastCall?.[0]?.config).toBeUndefined();
	await manager.stop(first.id);

	const enabled = await manager.update(first.id, { canvasNoise: true });
	expect.soft(enabled.canvasNoise).toBe(true);
	await manager.launch(first.id);
	expect
		.soft(launch.mock.lastCall?.[0]?.config?.["canvas:farblingToken"])
		.toBe(firstToken);
	await manager.stop(first.id);
	for (const visible of [
		first,
		second,
		disabled,
		enabled,
		await manager.list(),
		events,
		logger.mock.calls,
	]) {
		const serialized = JSON.stringify(visible);
		expect(serialized).not.toMatch(/canvasToken|canvas:farblingToken/);
		expect(serialized).not.toContain(firstToken);
		expect(serialized).not.toContain(secondToken);
	}
});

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
	await expect(manager.delete(id)).resolves.toBe(
		join(fixture.store.trash, `Example-${id}`),
	);
	expect(events).toEqual([
		{ type: "environment", id, state: "starting" },
		{ type: "environment", id, ...running },
		{ type: "environment", id, state: "running", change: "updated" },
		{ type: "environment", id, state: "stopping" },
		{ type: "environment", id, state: "stopped" },
		{ type: "environment", id, state: "stopped", change: "deleted" },
	]);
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
	await expect.poll(() => manager.state(id)).toBe("stopped");
	expect(events.map(({ state }) => state)).toEqual([
		"starting",
		"running",
		"stopping",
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

async function namedBrowser(name = "DCodeBrowser") {
	const executable = join(fixture.store.root, name);
	await fs.symlink(process.execPath, executable);
	return executable;
}

it("refuses to launch or delete when a live local DCodeBrowser holds the profile", async () => {
	const { id } = await create();
	const profile = await fixture.store.userDataDir(id);
	const child = await processFixture({
		executable: await namedBrowser(),
		args: [`--user-data-dir=${profile}`],
	});
	await fs.symlink(
		`${hostname()}-${child.pid}`,
		join(profile, "SingletonLock"),
	);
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
		await fs.symlink(`${host}-${child.pid}`, join(profile, "SingletonLock"));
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
		manager.create({ name: "Invalid", proxy }),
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
		expect(manager.state(id)).toBe("stopping");
	} finally {
		write.reject(new Error("fixture write failed after close"));
	}
	await expect(starting).resolves.toEqual({ state: "stopping", exit });
	await expect.poll(() => manager.state(id)).toBe("stopped");
	expect(events.slice(2)).toEqual([
		{ type: "environment", id, state: "stopping" },
		{
			type: "environment",
			id,
			state: "stopping",
			warning: expect.stringContaining("fixture write failed"),
		},
		{ type: "environment", id, state: "stopped" },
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

it("drains a create accepted before stopAll and refuses new operations during shutdown", async () => {
	const { id } = await create();
	const entered = Promise.withResolvers<void>();
	const publish = Promise.withResolvers<void>();
	const write = fixture.store.create.bind(fixture.store);
	vi.spyOn(fixture.store, "create").mockImplementationOnce(async (fields) => {
		entered.resolve();
		await publish.promise;
		return write(fields);
	});
	const accepted = quietly(() =>
		manager.create({ name: "Before shutdown", proxy: false }),
	);
	let shutdownComplete = false;
	const shutdown = manager.stopAll().then(() => {
		shutdownComplete = true;
	});
	await entered.promise;
	try {
		expect
			.soft(shutdownComplete, "shutdown before the accepted create finished")
			.toBe(false);
		const refused = await Promise.allSettled([
			quietly(() => manager.create({ name: "Too late", proxy: false })),
			manager.update(id, { memo: "Too late" }),
			manager.check(id),
			manager.launch(id),
			manager.delete(id),
		]);
		expect.soft(refused).toMatchObject(
			Array.from({ length: 5 }, () => ({
				status: "rejected",
				reason: { code: "state" },
			})),
		);
		await expect(manager.stop(id)).resolves.toBeUndefined();
	} finally {
		publish.resolve();
		await Promise.all([accepted, shutdown]);
	}
	const result = await accepted;
	expect(result).toMatchObject({ name: "Before shutdown", state: "stopped" });
	expect((await fixture.store.read(result.id)).name).toBe(result.name);
	expect(shutdownComplete).toBe(true);
});

it("reaps a context that closed before subscription and drops its lifecycle", async () => {
	const { id } = await create();
	const browser = await context();
	vi.spyOn(browser, "isClosed").mockReturnValue(true);
	browser.emit("close");
	launch.mockResolvedValueOnce(asContext(browser));

	await expect(manager.launch(id)).resolves.toMatchObject({
		state: "stopping",
	});
	await expect.poll(() => manager.state(id)).toBe("stopped");
	// biome-ignore lint/complexity/useLiteralKeys: verify the idle lifecycle record is released.
	expect(manager["lifecycles"].size).toBe(0);
	expect(events.map(({ state }) => state)).toEqual([
		"starting",
		"stopping",
		"stopped",
	]);
	expect(() => process.kill(-browser.process.pid, 0)).toThrow(/ESRCH/);
});

it("enters stopping at an unsolicited close and reaps the still-live process group", async () => {
	const { id } = await create();
	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
	await manager.launch(id);

	expect(process.kill(-browser.process.pid, 0)).toBe(true);
	browser.emit("close");
	expect.soft(manager.state(id)).toBe("stopping");
	await expect.poll(() => manager.state(id)).toBe("stopped");
	expect(() => process.kill(-browser.process.pid, 0)).toThrow(/ESRCH/);
	expect(await browser.process.exited).toEqual([null, "SIGKILL"]);
});

it("reaps a failed launch that reported a PID but no identity outcome", async () => {
	const { id } = await create();
	const child = await processFixture();
	const browser = attachBrowserPid(new FakePersistentContext(child), child.pid);
	const close = vi
		.spyOn(browser, "close")
		.mockRejectedValue(new Error("fixture close failed"));
	launch.mockResolvedValueOnce(asContext(browser));

	await expect(manager.launch(id)).rejects.toMatchObject({
		code: "failed",
		message: expect.stringContaining("identity's exit"),
	});
	expect(close).toHaveBeenCalledTimes(1);
	expect(manager.state(id)).toBe("stopped");
	expect(() => process.kill(-child.pid, 0)).toThrow(/ESRCH/);
});

it("failed launch stays stopping when its known group cannot be reaped", async () => {
	const { id } = await create();
	const child = await processFixture();
	const browser = attachBrowserPid(new FakePersistentContext(child), child.pid);
	vi.spyOn(browser, "close").mockRejectedValue(
		new Error("fixture close failed"),
	);
	launch.mockResolvedValueOnce(asContext(browser));
	const kill = process.kill;
	const signals = vi
		.spyOn(process, "kill")
		.mockImplementation((pid, signal) => {
			if (pid === -child.pid && signal === "SIGKILL")
				throw Object.assign(new Error("fixture refusal"), { code: "EPERM" });
			return kill(pid, signal);
		});
	try {
		await expect(manager.launch(id)).rejects.toMatchObject({ code: "failed" });
		expect(process.kill(-child.pid, 0)).toBe(true);
		expect(manager.state(id)).toBe("stopping");
	} finally {
		signals.mockRestore();
	}
	await manager.stop(id);
	expect(manager.state(id)).toBe("stopped");
	expect(await child.exited).toEqual([null, "SIGKILL"]);
});

it("deletes profiles with corrupt locks or unreadable user-data into the Trash", async () => {
	for (const kind of [
		"regular lock",
		"garbage lock",
		"profile file",
		"missing profile",
	] as const) {
		const { id } = await create(false, kind);
		const profile = await fixture.store.userDataDir(id);
		if (kind === "regular lock") {
			await fs.writeFile(join(profile, "SingletonLock"), "not a symlink");
		} else if (kind === "garbage lock") {
			await fs.symlink("not-a-pid", join(profile, "SingletonLock"));
		} else {
			await fs.rmdir(profile);
			if (kind === "profile file")
				await fs.writeFile(profile, "unreadable profile");
			await expect(fixture.store.read(id)).rejects.toThrow("user-data");
		}
		const displayName =
			kind === "profile file" || kind === "missing profile"
				? "environment"
				: kind;
		const target = join(fixture.store.trash, `${displayName}-${id}`);
		const deleted = await manager.delete(id).catch((error: unknown) => error);
		expect.soft(deleted, kind).toBe(target);
		if (deleted === target)
			expect(
				JSON.parse(await fs.readFile(join(target, "environment.json"), "utf8"))
					.id,
			).toBe(id);
	}
});

it("matches holders to the manager's configured executable basename", async () => {
	const locked = await create(false, "Renamed");
	const stale = await create(false, "Stale");
	const executable_path = await namedBrowser("FixtureChromium");
	manager = new EnvironmentManager({
		store: fixture.store,
		launch,
		executable_path,
	});
	for (const [environment, program] of [
		[locked, executable_path],
		[stale, await namedBrowser()],
	] as const) {
		const profile = await fixture.store.userDataDir(environment.id);
		const child = await processFixture({ executable: program });
		await fs.symlink(
			`${hostname()}-${child.pid}`,
			join(profile, "SingletonLock"),
		);
	}
	await expect
		.soft(manager.launch(locked.id))
		.rejects.toMatchObject({ code: "in-use" });
	await expect
		.soft(manager.delete(locked.id))
		.rejects.toMatchObject({ code: "in-use" });
	await expect
		.soft(manager.launch(stale.id))
		.resolves.toMatchObject({ state: "running" });
	expect(launch).toHaveBeenLastCalledWith(
		expect.objectContaining({ executable_path }),
	);
});

it("keeps a published environment and announces a warning if the parent fsync fails", async () => {
	const actual = await vi.importActual<typeof fs>("node:fs/promises");
	const failure = new Error("fixture parent fsync failed");
	vi.spyOn(fs, "open").mockImplementation(
		async (...args: Parameters<typeof fs.open>) => {
			const handle = await actual.open(...args);
			if (args[0] === fixture.parent)
				vi.spyOn(handle, "sync").mockRejectedValueOnce(failure);
			return handle;
		},
	);
	const outcome = await Promise.allSettled([
		quietly(() => manager.create({ name: "Published", proxy: false })),
	]);
	const listed = await manager.list();
	expect(listed.environments).toHaveLength(1);
	const [environment] = listed.environments;
	expect(environment.name).toBe("Published");
	expect.soft(outcome).toEqual([{ status: "fulfilled", value: environment }]);
	expect(events).toEqual([
		{
			type: "environment",
			id: environment.id,
			state: "stopped",
			change: "created",
			warning: expect.stringContaining(failure.message),
		},
	]);
});

it("never prints a proxy password injected as a lower-layer error name", async () => {
	const proxy = {
		server: "http://proxy.invalid",
		password: "fixture-password-in-error-name",
	};
	const { id } = await create(proxy);
	const injected = Object.assign(new Error("fixture failure"), {
		name: proxy.password,
	});
	launch.mockRejectedValueOnce(injected);
	const error = await manager.launch(id).catch((error: unknown) => error);
	expect.soft(error).toMatchObject({
		code: "failed",
		message: "The browser did not start (Error).",
	});

	const browser = await context();
	launch.mockResolvedValueOnce(asContext(browser));
	vi.spyOn(browser, "close").mockRejectedValueOnce(injected);
	await manager.launch(id);
	await manager.stop(id);
	expect(
		inspect([error, events, logger.mock.calls], { depth: 6 }),
	).not.toContain(proxy.password);
});

it("stores only the supported proxy fields and lists them without the password", async () => {
	const proxy = {
		server: "http://fixture.invalid",
		username: "fixture-user",
		password: "fixture-pass",
		bypass: "localhost",
	};
	const summary = await quietly(() =>
		manager.create({
			name: "Proxy fields",
			proxy: { ...proxy, extra: "fixture-internal" } as typeof proxy,
		}),
	);
	const { password: _password, ...shown } = proxy;
	expect.soft((await fixture.store.read(summary.id)).proxy).toEqual(proxy);
	expect(summary.proxy).toEqual(shown);
	expect((await manager.list()).environments[0].proxy).toEqual(shown);
});

it("waits for a list accepted before stopAll and refuses the next list", async () => {
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<{ environments: []; unreadable: [] }>();
	const list = vi.spyOn(fixture.store, "list").mockImplementationOnce(() => {
		reading.resolve();
		return release.promise;
	});
	const inFlight = manager.list();
	await reading.promise;
	let drained = false;
	const stop = manager.stopAll().then(() => {
		drained = true;
	});
	try {
		await expect(manager.list()).rejects.toMatchObject({
			code: "state",
			message: "The manager is shutting down.",
		});
		expect(list).toHaveBeenCalledOnce();
		expect(drained).toBe(false);
	} finally {
		release.resolve({ environments: [], unreadable: [] });
		await inFlight;
		await stop;
	}
});

it("ignores an agent release that names the person's predecessor context", async () => {
	const { id } = await create();
	await manager.launch(id);
	const owned = manager.running(id)?.context;
	if (!owned) throw new Error("Expected the first launch's context");
	await manager.stop(id);
	await manager.launch(id);
	try {
		const replacement = manager.running(id)?.context;
		expect(replacement).toBeDefined();
		expect(replacement).not.toBe(owned);
		await manager.stop(id, { context: owned });
		expect(manager.running(id)?.context).toBe(replacement);
		expect(manager.state(id)).toBe("running");
	} finally {
		await manager.stop(id);
	}
});
