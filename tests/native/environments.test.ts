import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Camouwolf } from "camouwolf";
import { browserPidOf } from "camouwolf/camouwolf/browser-process.js";
import { EnvironmentManager } from "camouwolf/camouwolf/environment-manager.js";
import { EnvironmentStore } from "camouwolf/camouwolf/environment-store.js";
import { utilsDeps } from "camouwolf/camouwolf/utils.js";
import { Geolocation, Locale } from "camouwolf/locales.js";
import type { BrowserContext } from "playwright-core";
import { afterEach, expect, vi } from "vitest";
import { type BrowserRun, test, withIdentitySeed } from "../browser.js";

afterEach(() => vi.restoreAllMocks());

function browserPids(executable: string): number[] {
	const program = realpathSync(executable);
	const bin = dirname(program);
	const contents = dirname(bin);
	const app = basename(bin) === "MacOS" && basename(contents) === "Contents";
	return execFileSync("/bin/ps", ["-axww", "-o", "pid=,comm="], {
		encoding: "utf8",
	})
		.split("\n")
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(.*)$/.exec(line);
			if (!match) return [];
			return match[2] === program ||
				(app && match[2].startsWith(`${contents}/`))
				? [Number(match[1])]
				: [];
		});
}

async function saveEnvironment(run: BrowserRun, closeTimeoutMs?: number) {
	const { os: _os, env, ...options } = run.options();
	const executable = options.executable_path;
	if (!executable)
		throw new Error("The browser test harness must provide an executable");
	const root = join(run.directory, "config");
	const trash = join(run.directory, "trash");
	await mkdir(trash);
	const store = new EnvironmentStore({ root, trash });
	let context: BrowserContext | undefined;
	const manager = new EnvironmentManager({
		store,
		closeTimeoutMs,
		launch: async (launch) => {
			context = await Camouwolf({ ...options, ...launch, env });
			return context;
		},
	});
	const place = new Geolocation(
		new Locale("fr", "FR", "Latn"),
		2.35,
		48.85,
		"Europe/Paris",
	);
	vi.spyOn(utilsDeps, "freshPublicIp").mockResolvedValue("203.0.113.7");
	vi.spyOn(utilsDeps, "getGeolocation").mockResolvedValue(place);
	vi.spyOn(utilsDeps, "geoipAllowed").mockImplementation(() => {});
	vi.spyOn(utilsDeps, "publicIpv6").mockResolvedValue(null);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(
		new Error(
			"Install the cached fpgen model before running environment tests",
		),
	);

	const baseline = new Set(browserPids(executable));
	const environment = await withIdentitySeed(4, () =>
		manager.create({
			name: "Session",
			proxy: false,
			executable_path: executable,
		}),
	);
	return {
		manager,
		environment,
		root,
		trash,
		env,
		options,
		newPids: () => browserPids(executable).filter((pid) => !baseline.has(pid)),
		context() {
			if (!context)
				throw new Error("Expected the manager to launch a browser context");
			return context;
		},
	};
}

test("keeps a cookie across environment relaunch and leaves no new browser processes after stop", async ({
	run,
}) => {
	const fixture = await saveEnvironment(run);
	const { id } = fixture.environment;
	const server = createServer((request, response) => {
		if (request.url === "/set")
			response.setHeader("Set-Cookie", "session=saved; Max-Age=3600; Path=/");
		response.end(request.headers.cookie ?? "");
	});
	try {
		await once(server.listen(0, "127.0.0.1"), "listening");
		const { port } = server.address() as AddressInfo;
		const origin = `http://127.0.0.1:${port}`;
		await fixture.manager.launch(id);
		const page = await fixture.context().newPage();
		await page.goto(`${origin}/set`);
		expect(await fixture.context().cookies(origin)).toEqual([
			expect.objectContaining({ name: "session", value: "saved" }),
		]);
		expect(fixture.newPids().length).toBeGreaterThan(0);

		await fixture.manager.stop(id);
		await expect.poll(fixture.newPids, { timeout: 5000 }).toEqual([]);

		await fixture.manager.launch(id);
		const next = await fixture.context().newPage();
		const response = await next.goto(`${origin}/read`);
		expect(await response?.text()).toBe("session=saved");
		await fixture.manager.stop(id);
		await expect.poll(fixture.newPids, { timeout: 5000 }).toEqual([]);
	} finally {
		server.closeAllConnections();
		server.close();
		await fixture.manager.stopAll();
	}
});

test("ends the environment browser within five seconds if its manager is killed", async ({
	run,
}) => {
	const fixture = await saveEnvironment(run);
	const child = fork(
		fileURLToPath(new URL("./environment-manager-child.mjs", import.meta.url)),
		[fixture.root, fixture.trash, fixture.environment.id],
		{
			env: {
				...fixture.env,
				CAMOUWOLF_TEST_LAUNCH_OPTIONS: JSON.stringify(fixture.options),
			},
			execArgv: [],
			stdio: ["ignore", "inherit", "inherit", "ipc"],
		},
	);
	const exited = once(child, "exit");
	try {
		const [result] = await Promise.race([
			once(child, "message", { signal: AbortSignal.timeout(15_000) }),
			exited.then(([code, signal]) => {
				throw new Error(
					`Environment manager exited before reporting a launch (${code ?? signal})`,
				);
			}),
		]);
		expect(result).toMatchObject({ state: "running" });
		expect(run.processes().roots).toHaveLength(1);
		expect(fixture.newPids().length).toBeGreaterThan(0);
		expect(child.kill("SIGKILL")).toBe(true);
		await expect.poll(fixture.newPids, { timeout: 5000 }).toEqual([]);
		expect(await exited).toEqual([null, "SIGKILL"]);
	} finally {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await exited;
	}
});

test("ends the browser group and its Crashpad handlers when graceful close hangs", async ({
	run,
}) => {
	const fixture = await saveEnvironment(run, 50);
	const { id } = fixture.environment;
	try {
		await fixture.manager.launch(id);
		const context = fixture.context();
		const page = await context.newPage();
		await page.goto("data:text/html,Environment");
		const { roots } = run.processes();
		expect(roots).toHaveLength(1);
		expect.soft(browserPidOf(context)).toBe(roots[0]);
		expect(fixture.newPids().length).toBeGreaterThan(0);

		const close = vi
			.spyOn(context, "close")
			.mockImplementation(() => new Promise<never>(() => {}));
		try {
			const stopping = fixture.manager.stop(id);
			void stopping.catch(() => undefined);
			await expect.poll(fixture.newPids, { timeout: 5000 }).toEqual([]);
			await stopping;
			expect(close).toHaveBeenCalledTimes(1);
			expect(fixture.manager.state(id)).toBe("stopped");
		} finally {
			close.mockRestore();
		}
	} finally {
		await fixture.manager.stopAll();
	}
});
