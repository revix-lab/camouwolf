import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	setImmediate as nextTurn,
	setTimeout as sleep,
} from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js";
import { type BrowserContext, chromium } from "playwright-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as mcp from "../../core/src/mcp/server.js";
import * as fake from "../../core/tests/mcp/fake-launcher.mjs";
import { attachBrowserPid } from "../src/browser-process.js";
import {
	EnvironmentError,
	EnvironmentManager,
	type EnvironmentState,
} from "../src/environment-manager.js";
import { EnvironmentStore } from "../src/environment-store.js";
import * as localBrowser from "../src/local-browser.js";
import { attachIdentityLaunch } from "../src/utils.js";
import { sleepingProcess } from "./browser-process-fixture.js";
import { exit, identity } from "./environment-fixture.js";
import {
	BUNDLE_EXE,
	BUNDLE_VERSION,
	MACOS_RECORD,
	restoreDeps,
	stubHost,
	utils,
} from "./launch-host.js";
import { ask, deadline, serviceFixture } from "./service-fixture.js";

vi.mock("../../core/src/mcp/server.js", async (importActual) => {
	const actual = await importActual<typeof mcp>();
	return {
		...actual,
		loadLauncher: vi.fn(),
		createServer: vi.fn(actual.createServer),
	};
});
vi.mock("node:crypto", async (importActual) => {
	const crypto = await importActual<typeof import("node:crypto")>();
	return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});
vi.mock("node:http", async (importActual) => {
	const actual = await importActual<typeof http>();
	return { ...actual, createServer: vi.fn(actual.createServer) };
});

const cli = fileURLToPath(
	new URL("../../dist/dcodebrowser/src/cli.js", import.meta.url),
);
let fixture: Awaited<ReturnType<typeof serviceFixture>>;
const clients = new Set<Client>();
const launcher = { PRODUCT: fake.PRODUCT, NewBrowser: fake.NewBrowser };

beforeEach(async () => {
	fixture = await serviceFixture();
	vi.mocked(mcp.loadLauncher).mockResolvedValue({
		launcher,
		browserType: chromium,
	});
});

afterEach(async () => {
	try {
		await Promise.all([...clients].map((client) => client.close()));
	} finally {
		clients.clear();
		try {
			await fixture.cleanup();
		} finally {
			vi.resetAllMocks();
		}
	}
});

function bridgeOptions(args: string[] = []) {
	return {
		command: process.execPath,
		args: [
			cli,
			"mcp",
			"--root",
			fixture.root,
			"--log",
			fixture.logFile,
			...args,
		],
		env: {
			PATH: process.env.PATH ?? "",
			HOME: fixture.sandbox,
			DCODEBROWSER_EXECUTABLE_PATH: BUNDLE_EXE,
		},
	};
}

async function connect(args?: string[]) {
	const client = new Client({ name: "service-mcp-test", version: "1" });
	const transport = new StdioClientTransport({
		...bridgeOptions(args),
		stderr: "pipe",
	});
	clients.add(client);
	await deadline(client.connect(transport), "bridge initialization");
	return { client, transport };
}

async function call(
	client: Client,
	name: string,
	args: Record<string, unknown> = {},
) {
	const result = await client.callTool({ name, arguments: args }, undefined, {
		timeout: 5000,
	});
	const content = result.content as { type: string; text?: string }[];
	const text = content[0].text ?? "";
	return {
		isError: Boolean(result.isError),
		text,
		json: text.startsWith("{") ? JSON.parse(text) : null,
	};
}

function wireBridge(args?: string[]) {
	const options = bridgeOptions(args);
	const bridge = spawn(options.command, options.args, {
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	bridge.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	bridge.stdin.on("error", () => undefined);
	const exited = once(bridge, "close");
	void exited.catch(() => undefined);
	return {
		bridge,
		exited,
		stderr: () => stderr,
		async close() {
			if (bridge.exitCode === null && bridge.signalCode === null)
				bridge.kill("SIGKILL");
			await exited;
		},
	};
}

async function mockEnvironment(initial: EnvironmentState = "stopped") {
	let state = initial;
	const id = randomUUID();
	const context = await launcher.NewBrowser(chromium, {
		persistent_context: true,
		user_data_dir: fixture.sandbox,
	});
	const manager = fixture.manager;
	manager.state.mockImplementation(() => state);
	manager.has.mockImplementation(async (saved) => saved === id);
	manager.running.mockImplementation(() =>
		state === "running"
			? { context: context as unknown as BrowserContext, headless: true }
			: undefined,
	);
	manager.launch.mockImplementation(async () => {
		state = "running";
		return {
			state,
			exit: { ip: "203.0.113.7", country: "FR", timezone: "Europe/Paris" },
		};
	});
	manager.stop.mockImplementation(async () => {
		state = "stopped";
		await context.close();
	});
	return { context, manager, id };
}

async function spyHttp(
	wrap: (handler: http.RequestListener) => http.RequestListener,
) {
	const actual = await vi.importActual<typeof http>("node:http");
	vi.mocked(http.createServer).mockImplementationOnce((options, listener) =>
		actual.createServer(options, wrap(listener as http.RequestListener)),
	);
}

it("retains a closing session after a failed release and lets session_close retry it", async () => {
	const { id, manager } = await mockEnvironment();
	const hidden = "private-fixture-message";
	manager.stop.mockRejectedValueOnce(new TypeError(hidden));
	await fixture.launch();
	const { client } = await connect();
	const opened = await call(client, "session_open", { environment: id });
	expect(opened.isError, opened.text).toBe(false);
	const args = { session_id: opened.json.session_id };
	const failed = await call(client, "session_close", args);
	expect.soft(failed).toMatchObject({
		isError: true,
		json: { code: "internal", message: "The service failed; see its log." },
	});
	expect.soft(failed.text).not.toContain(hidden);
	expect.soft(await call(client, "tabs", args)).toMatchObject({
		isError: true,
		json: { message: expect.stringMatching(/closing/i) },
	});
	expect
		.soft(await call(client, "session_close", args))
		.toMatchObject({ isError: false, json: { closed: true } });
	expect.soft(manager.stop).toHaveBeenCalledTimes(2);
	const lines = fixture.logger.mock.calls.flat();
	expect(lines.join("\n")).not.toContain(hidden);
	expect(lines).toContain(
		`service: an MCP session could not stop environment ${id}: TypeError`,
	);
	expect(lines).toContainEqual(
		expect.stringContaining(
			`session ${args.session_id} could not be released:`,
		),
	);
});

it("retries a failed disconnect release on the service drain", async () => {
	const { id, manager } = await mockEnvironment();
	const hidden = "private-fixture-message";
	manager.stop.mockRejectedValueOnce(new TypeError(hidden));
	const service = await fixture.launch();
	const { client, transport } = await connect();
	const opened = await call(client, "session_open", { environment: id });
	expect(opened.isError, opened.text).toBe(false);
	const pid = transport.pid;
	if (!pid) throw new Error("Expected the bridge process to have a pid");
	process.kill(pid, "SIGKILL");
	await expect.poll(() => manager.stop.mock.calls.length).toBe(1);
	await nextTurn();
	const lines = fixture.logger.mock.calls.flat();
	expect.soft(lines.find((line) => line.includes(id))).toContain("TypeError");
	expect.soft(lines.join("\n")).not.toContain(hidden);
	expect.soft(lines).not.toContain("service: an MCP bridge disconnected");
	await expect(service.shutdown()).resolves.toBe(0);
	expect(manager.stop).toHaveBeenCalledTimes(2);
	expect(manager.state(id)).toBe("stopped");
});

it("retries a failed environment rollback on the service drain after permission setup fails", async () => {
	const { id, manager, context } = await mockEnvironment();
	const hidden = "private-fixture-message";
	vi.spyOn(context, "newCDPSession").mockRejectedValueOnce(
		new Error("permission setup fixture failure"),
	);
	const stop = manager.stop.getMockImplementation();
	if (!stop) throw new Error("Expected a fixture stop implementation");
	let draining = false;
	manager.stop.mockImplementation(async (...args) => {
		if (!draining) throw new TypeError(hidden);
		await stop(...args);
	});
	const service = await fixture.launch();
	const { client } = await connect();
	const opened = await call(client, "session_open", { environment: id });
	expect(opened.isError, opened.text).toBe(true);
	expect(manager.launch).toHaveBeenCalledOnce();
	expect(manager.state(id)).toBe("running");
	await client.close();

	const lines = () => fixture.logger.mock.calls.flat();
	const disconnect = () =>
		lines().find((line) =>
			line.startsWith("service: an MCP bridge disconnected"),
		);
	await expect.poll(() => Boolean(disconnect())).toBe(true);
	expect.soft(disconnect()).toContain("could not be released");
	expect.soft(lines().find((line) => line.includes(id))).toContain("TypeError");
	expect.soft(lines().join("\n")).not.toContain(hidden);
	const attempts = manager.stop.mock.calls.length;
	expect(attempts).toBeGreaterThan(0);

	draining = true;
	await expect(service.shutdown()).resolves.toBe(0);
	expect(manager.stop).toHaveBeenCalledTimes(attempts + 1);
	expect(manager.state(id)).toBe("stopped");
});

const fixturePin = "7394";
const collidingId = `${fixturePin}abcd-1234-4abc-8def-0123456789ab` as const;

async function pinSecrets() {
	const file = join(fixture.sandbox, "secrets.json");
	await writeFile(
		file,
		JSON.stringify({ "https://fixture.invalid": { pin: fixturePin } }),
		{ mode: 0o600 },
	);
	return ["--secrets", file];
}

it("preserves minted IDs and refs that contain a fixture secret while redacting content", async () => {
	const { manager } = await mockEnvironment();
	await fixture.launch();
	const { client } = await connect(await pinSecrets());
	vi.mocked(randomUUID).mockReturnValueOnce(collidingId);
	const opened = await call(client, "session_open");
	expect(opened.isError, opened.text).toBe(false);
	expect.soft(opened.json.session_id).toBe(collidingId);

	manager.list.mockResolvedValueOnce({
		environments: [
			{
				version: 1,
				id: collidingId,
				name: "Fixture",
				memo: `Fixture PIN ${fixturePin}`,
				createdAt: "2000-01-01T00:00:00.000Z",
				lastUsedAt: null,
				proxy: false,
				os: identity.os,
				exit: identity.exit,
				state: "stopped",
			},
		],
		unreadable: [],
	});
	const listed = await call(client, "environment_list");
	expect.soft(listed.json.environments).toMatchObject([
		{
			id: collidingId,
			memo: "Fixture PIN <secret:pin>",
		},
	]);

	const args = { session_id: collidingId };
	const previousTree = fake.page.tree;
	fake.page.tree = `- button "Fixture ${fixturePin}" [ref=e${fixturePin}]`;
	try {
		const snapshot = await call(client, "snapshot", args);
		expect(snapshot.isError, snapshot.text).toBe(false);
		expect(snapshot.json.snapshot).toContain("[ref=e<secret:pin>]");
		expect(snapshot.json.snapshot).toContain("Fixture <secret:pin>");
		expect(snapshot.text).not.toContain(fixturePin);
		const clicked = await call(client, "click", {
			...args,
			ref: `e${fixturePin}`,
		});
		expect.soft(clicked.json).toMatchObject({ clicked: `e${fixturePin}` });
	} finally {
		fake.page.tree = previousTree;
	}

	manager.list.mockRejectedValueOnce(
		new EnvironmentError(`Fixture PIN ${fixturePin}`, "state"),
	);
	expect(await call(client, "environment_list")).toMatchObject({
		isError: true,
		json: { code: "state", message: "Fixture PIN <secret:pin>" },
	});

	const closed = await call(client, "session_close", {
		session_id: opened.json.session_id,
	});
	expect(closed).toMatchObject({ isError: false, json: { closed: true } });
});

async function storeFixtureEnvironment(id: ReturnType<typeof randomUUID>) {
	const store = new EnvironmentStore({
		root: fixture.root,
		trash: fixture.trash,
	});
	vi.mocked(randomUUID).mockReturnValueOnce(id);
	const { environment } = await store.create({
		name: "Fixture",
		memo: "",
		proxy: false,
		identity,
		canvasNoise: false,
	});
	const manager = new EnvironmentManager({
		store,
		executable_path: BUNDLE_EXE,
	});
	return { environment, manager };
}

it("redacts an unreadable directory name and excludes extra fields from MCP and HTTP lists", async () => {
	const { environment, manager } = await storeFixtureEnvironment(
		"5bca0000-1234-4abc-8def-0123456789ab",
	);
	const directories = join(fixture.root, "environments");
	await mkdir(join(directories, `unreadable-${fixturePin}`), { mode: 0o700 });
	const { identity: saved, ...fields } = environment;
	await writeFile(
		join(directories, environment.id, "environment.json"),
		JSON.stringify({
			...environment,
			typed: fixturePin,
			identity: {
				...saved,
				exit: { ...saved.exit, id: fixturePin, typed: fixturePin },
			},
		}),
	);
	const expected = {
		...fields,
		os: saved.os,
		exit: saved.exit,
		state: "stopped",
	};
	const service = await fixture.launch({ manager });
	const { client } = await connect(await pinSecrets());

	const mcpList = await call(client, "environment_list");
	expect(mcpList.isError, mcpList.text).toBe(false);
	expect.soft(mcpList.json.unreadable).toContainEqual({
		id: "unreadable-<secret:pin>",
		error: "The name is not an environment id",
	});
	expect.soft(mcpList.text).not.toContain(fixturePin);
	expect.soft(mcpList.json.environments).toEqual([expected]);

	const response = await ask(service, "/api/environments");
	expect(response.status).toBe(200);
	expect(JSON.parse(response.body).environments).toEqual([expected]);
});

it("returns the exact validated environment id from stop and delete despite a secret collision", async () => {
	const { manager } = await storeFixtureEnvironment(collidingId);
	await fixture.launch({ manager });
	const { client } = await connect(await pinSecrets());
	const stopped = await call(client, "environment_stop", { id: collidingId });
	expect
		.soft(stopped)
		.toMatchObject({ isError: false, json: { stopped: collidingId } });
	const deleted = await call(client, "environment_delete", { id: collidingId });
	expect(deleted).toMatchObject({
		isError: false,
		json: { deleted: collidingId },
	});
});

it.each([
	"HTTP",
	"MCP",
] as const)("round-trips the canvas switch over %s without exposing the token", async (protocol) => {
	stubHost();
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	vi.spyOn(utils.utilsDeps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(utils.utilsDeps, "generateFingerprint").mockImplementation(() =>
		structuredClone(MACOS_RECORD),
	);
	try {
		const service = await fixture.launch({
			manager: undefined,
			executable_path: BUNDLE_EXE,
		});
		const { client } = await connect();
		async function request(
			method: string,
			path: string,
			status: number,
			body?: object,
		) {
			const response = await ask(service, path, {
				method,
				chunks: body ? [Buffer.from(JSON.stringify(body))] : [],
			});
			expect(response.status, response.body).toBe(status);
			return JSON.parse(response.body);
		}
		async function tool(name: string, body?: Record<string, unknown>) {
			const response = await call(client, name, body);
			expect(response.isError, response.text).toBe(false);
			return response.json;
		}
		const body = {
			name: "Canvas",
			proxy: false,
			os: "macos",
			canvasNoise: true,
		};
		const created =
			protocol === "HTTP"
				? await request("POST", "/api/environments", 201, body)
				: await tool("environment_create", body);
		const path = `/api/environments/${created.id}`;
		const record = JSON.parse(
			await readFile(
				join(fixture.root, "environments", created.id, "environment.json"),
				"utf8",
			),
		);
		expect(record.canvasToken).toMatch(/^[0-9a-f]{32}$/);
		expect(created.canvasNoise).toBe(true);
		const replies = [created];
		for (const canvasNoise of [false, true]) {
			const updated =
				protocol === "HTTP"
					? await request("PATCH", path, 200, { canvasNoise })
					: await tool("environment_update", { id: created.id, canvasNoise });
			expect(updated.canvasNoise).toBe(canvasNoise);
			replies.push(updated);
		}
		const httpList = await request("GET", "/api/environments", 200);
		const mcpList = await tool("environment_list");
		for (const list of [httpList, mcpList]) {
			expect(list.environments).toEqual([
				expect.objectContaining({ id: created.id, canvasNoise: true }),
			]);
			replies.push(list);
		}
		const exposed = JSON.stringify([...replies, fixture.logger.mock.calls]);
		expect(exposed).not.toContain(record.canvasToken);
		expect(exposed).not.toMatch(/canvasToken|canvas:farblingToken/);
	} finally {
		restoreDeps();
	}
});

function heldEnvironment() {
	return {
		isError: true,
		json: {
			code: "held",
			message:
				"Another agent session is using the environment: wait until it closes, then open again.",
		},
	};
}

it("holds an environment across bridges and makes it available after release", async () => {
	const { context, id } = await mockEnvironment();
	await fixture.launch();
	const { client: owner } = await connect();
	const { client: peer } = await connect();

	const stopped = await call(peer, "session_open", {
		environment: id,
		take_over: true,
	});
	expect(stopped).toMatchObject({ isError: true, json: { code: "state" } });
	const ownerSession = await call(owner, "session_open", { environment: id });
	expect(ownerSession.isError, ownerSession.text).toBe(false);
	const args = { session_id: ownerSession.json.session_id };
	const before = (await call(owner, "tabs", args)).json;
	const pages = context.pages();

	for (const take_over of [false, true]) {
		const refused = await call(peer, "session_open", {
			environment: id,
			...(take_over && { take_over }),
		});
		expect.soft(refused).toMatchObject(heldEnvironment());
	}
	expect.soft((await call(owner, "tabs", args)).json).toEqual(before);
	expect.soft(context.pages()).toEqual(pages);
	expect((await call(owner, "session_close", args)).json).toEqual({
		closed: true,
	});

	const reopened = await call(peer, "session_open", { environment: id });
	expect(reopened.isError, reopened.text).toBe(false);
});

it("holds the environment before its permission grant has finished", async () => {
	const { context, id } = await mockEnvironment();
	const granting = Promise.withResolvers<void>();
	const grant = Promise.withResolvers<void>();
	const makeSession = context.newCDPSession.bind(context);
	vi.spyOn(context, "newCDPSession").mockImplementationOnce(async () => {
		granting.resolve();
		await grant.promise;
		return makeSession();
	});
	await fixture.launch();
	const { client: owner } = await connect();
	const { client: peer } = await connect();

	const opening = call(owner, "session_open", { environment: id });
	void opening.catch(() => undefined);
	try {
		await deadline(granting.promise, "the permission grant");
		expect
			.soft(
				await call(peer, "session_open", { environment: id, take_over: true }),
			)
			.toMatchObject(heldEnvironment());
		grant.resolve();
		const opened = await opening;
		expect(opened.isError, opened.text).toBe(false);
		const tabs = await call(owner, "tabs", {
			session_id: opened.json.session_id,
		});
		expect(tabs.json.tabs).toHaveLength(1);
	} finally {
		grant.resolve();
		await opening.catch(() => undefined);
	}
});

it.each([
	"stopped",
	"running",
] as const)("does not open a %s environment when the open and cancel arrive together", async (state) => {
	const { context, id, manager } = await mockEnvironment(state);
	const newPage = vi.spyOn(context, "newPage");
	const pages = context.pages();
	await fixture.launch();
	const { bridge, close } = wireBridge();
	const lines = createInterface({ input: bridge.stdout });
	const replies = new Set<number>();
	lines.on("line", (line) => {
		replies.add(JSON.parse(line).id);
	});
	const send = (...messages: object[]) =>
		bridge.stdin.write(
			messages
				.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
				.join(""),
		);
	try {
		send(initialize);
		await expect.poll(() => replies.has(1)).toBe(true);
		send({ method: "notifications/initialized" });
		send(
			{
				id: 2,
				method: "tools/call",
				params: {
					name: "session_open",
					arguments: {
						environment: id,
						...(state === "running" && { take_over: true }),
					},
				},
			},
			{ method: "notifications/cancelled", params: { requestId: 2 } },
			{ id: 3, method: "tools/list", params: {} },
		);
		await expect.poll(() => replies.has(3)).toBe(true);
		expect(replies.has(2)).toBe(false);
		expect(manager.launch).not.toHaveBeenCalled();
		expect(newPage).not.toHaveBeenCalled();
		expect(context.pages()).toEqual(pages);
	} finally {
		lines.close();
		await close();
	}
});

it("recovers the exact owner session id after its queued open reply is cancelled", async () => {
	const { id, context } = await mockEnvironment();
	const granting = Promise.withResolvers<void>();
	const grant = Promise.withResolvers<void>();
	const makeSession = context.newCDPSession.bind(context);
	vi.spyOn(context, "newCDPSession").mockImplementationOnce(async () => {
		granting.resolve();
		await grant.promise;
		return makeSession();
	});
	const queued = Promise.withResolvers<{ sessionId: string; flush(): void }>();
	let buffered = false;
	await spyHttp((handler) => (request, response) => {
		if (request.url === "/mcp") {
			const write = response.write.bind(response);
			response.write = ((...args: Parameters<typeof response.write>) => {
				const { result } = JSON.parse(String(args[0]));
				const text = result?.content?.[0]?.text;
				const sessionId =
					!result?.isError && text?.startsWith("{")
						? JSON.parse(text).session_id
						: undefined;
				if (sessionId && !buffered) {
					buffered = true;
					queued.resolve({
						sessionId,
						flush: () => {
							write(...args);
						},
					});
					return true;
				}
				return write(...args);
			}) as typeof response.write;
		}
		handler(request, response);
	});
	await fixture.launch();
	const { client: owner } = await connect(await pinSecrets());
	const { client: peer } = await connect();
	vi.mocked(randomUUID).mockReturnValueOnce(collidingId);
	const abort = new AbortController();
	const open = { environment: id };
	const opening = owner.callTool(
		{ name: "session_open", arguments: open },
		undefined,
		{
			signal: abort.signal,
			timeout: 5000,
		},
	);
	void opening.catch(() => undefined);
	try {
		await deadline(granting.promise, "the permission grant before publication");
		const pending = await call(owner, "session_open", open);
		expect(pending).toMatchObject(heldEnvironment());
		expect(pending.json).not.toHaveProperty("session_id");

		grant.resolve();
		const reply = await deadline(
			queued.promise,
			"the buffered session_open reply",
		);
		abort.abort(new Error("the agent cancelled before receiving its reply"));
		await expect(opening).rejects.toThrow(
			"the agent cancelled before receiving its reply",
		);
		await owner.listTools();
		const discarded = Promise.withResolvers<Error>();
		owner.onerror = discarded.resolve;
		reply.flush();
		expect(
			(await deadline(discarded.promise, "the SDK discarding the reply"))
				.message,
		).toContain("unknown message ID");

		const other = await call(peer, "session_open", open);
		expect(other).toMatchObject(heldEnvironment());
		expect(other.json).not.toHaveProperty("session_id");
		const own = await call(owner, "session_open", open);
		expect.soft(reply.sessionId).toBe(collidingId);
		expect(own).toMatchObject({
			isError: true,
			json: {
				code: "held",
				session_id: collidingId,
				message:
					"This connection already holds the environment as this session: use it, or session_close it.",
			},
		});
		expect(
			(await call(owner, "session_close", { session_id: own.json.session_id }))
				.json,
		).toEqual({ closed: true });
		const reopened = await call(peer, "session_open", open);
		expect(reopened.isError, reopened.text).toBe(false);
	} finally {
		grant.resolve();
		abort.abort();
		await opening.catch(() => undefined);
	}
});

it("releases a cancelled takeover before either bridge opens the environment again", async () => {
	const { context, id, manager } = await mockEnvironment("running");
	await fixture.launch();
	const { client: owner } = await connect([
		"--allowed-domains",
		"https://fixture.invalid",
	]);
	const { client: peer } = await connect();

	const entering = Promise.withResolvers<void>();
	const allow = Promise.withResolvers<void>();
	const created =
		Promise.withResolvers<Awaited<ReturnType<typeof context.newPage>>>();
	const newPage = context.newPage.bind(context);
	vi.spyOn(context, "newPage").mockImplementationOnce(async () => {
		entering.resolve();
		await allow.promise;
		const tab = await newPage();
		created.resolve(tab);
		return tab;
	});

	const open = { environment: id, take_over: true };
	const abort = new AbortController();
	const opening = owner.callTool(
		{ name: "session_open", arguments: open },
		undefined,
		{
			signal: abort.signal,
			timeout: 5000,
		},
	);
	void opening.catch(() => undefined);
	const contextListeners = context.listenerCount("close");
	try {
		await deadline(entering.promise, "the takeover tab creation");
		abort.abort(new Error("the agent cancelled this open"));
		await expect(opening).rejects.toThrow("the agent cancelled this open");
		await owner.listTools();
		allow.resolve();
		const tab = await deadline(created.promise, "the cancelled takeover tab");
		await nextTurn();
		expect
			.soft(
				["close", "popup", "framenavigated"].map((event) =>
					tab.listenerCount(event),
				),
			)
			.toEqual([0, 0, 0]);
		expect.soft(context.listenerCount("close")).toBe(contextListeners);
		expect(manager.stop).not.toHaveBeenCalled();

		const retried = await call(owner, "session_open", open);
		expect.soft(retried.isError, retried.text).toBe(false);
		if (!retried.isError) {
			expect(
				(
					await call(owner, "session_close", {
						session_id: retried.json.session_id,
					})
				).json,
			).toEqual({ closed: true });
		}
		const takeover = await call(peer, "session_open", open);
		expect(takeover.isError, takeover.text).toBe(false);
	} finally {
		allow.resolve();
		await opening.catch(() => undefined);
	}
});

it.each([
	"stopped by the peer",
	"still failing",
	"relaunched by the person",
] as const)("retries the failed setup rollback when the environment is %s", async (mode) => {
	const { id, manager, context } = await mockEnvironment();
	const original = context as unknown as BrowserContext;
	vi.spyOn(context, "newCDPSession").mockRejectedValueOnce(
		new Error("fixture permission setup failed"),
	);
	const stopFailed = new TypeError("fixture rollback failed");
	manager.stop.mockRejectedValueOnce(stopFailed);
	await fixture.launch();
	const { client: owner } = await connect();
	const { client: peer } = await connect();
	const failed = await call(owner, "session_open", { environment: id });
	expect(failed.isError, failed.text).toBe(true);
	expect(manager.stop).toHaveBeenCalledExactlyOnceWith(id, {
		context: original,
	});

	if (mode === "still failing") {
		manager.stop.mockRejectedValueOnce(stopFailed);
		const refused = await call(peer, "session_open", { environment: id });
		expect(refused).toMatchObject(heldEnvironment());
		expect(manager.stop).toHaveBeenCalledTimes(2);
		expect(manager.stop).toHaveBeenNthCalledWith(2, id, { context: original });
		expect(manager.launch).toHaveBeenCalledTimes(1);
		return;
	}

	const stopped = await call(peer, "environment_stop", { id });
	expect(stopped.json).toEqual({ stopped: id });
	expect(manager.state(id)).toBe("stopped");

	if (mode === "relaunched by the person") {
		const relaunched = await call(peer, "environment_launch", { id });
		expect(relaunched.isError, relaunched.text).toBe(false);
		const replacement = await launcher.NewBrowser(chromium, {
			persistent_context: true,
			user_data_dir: fixture.sandbox,
		});
		const closeReplacement = vi.spyOn(replacement, "close");
		const replacementContext = replacement as unknown as BrowserContext;
		manager.running.mockReturnValue({
			context: replacementContext,
			headless: true,
		});
		manager.stop.mockImplementationOnce(async (_, options) => {
			if (!options?.context || options.context === replacementContext)
				await replacement.close();
		});
		const takeover = await call(peer, "session_open", {
			environment: id,
			take_over: true,
		});
		expect.soft(takeover.isError, takeover.text).toBe(false);
		expect(manager.stop).toHaveBeenNthCalledWith(3, id, { context: original });
		expect(closeReplacement).not.toHaveBeenCalled();
		return;
	}

	const opened = await call(peer, "session_open", { environment: id });
	expect.soft(opened.isError, opened.text).toBe(false);
	expect(manager.stop).toHaveBeenNthCalledWith(3, id, { context: original });
	expect(manager.launch).toHaveBeenCalledTimes(2);
});

it("releases a busy takeover after its last action settles following disconnect", async () => {
	const { context, id, manager } = await mockEnvironment("running");
	const service = await fixture.launch();
	const { client, transport } = await connect([
		"--allowed-domains",
		"https://fixture.invalid",
	]);
	const opened = await call(client, "session_open", {
		environment: id,
		take_over: true,
	});
	expect(opened.isError, opened.text).toBe(false);
	const tab = context.pages().at(-1);
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	fake.page.beforeClick = () => {
		entered.resolve();
		return finish.promise;
	};
	const clicking = call(client, "click", {
		session_id: opened.json.session_id,
		ref: "e2",
	});
	void clicking.catch(() => undefined);
	try {
		await deadline(entered.promise, "the takeover click");
		const pid = transport.pid;
		if (!pid) throw new Error("Expected the bridge process to have a pid");
		process.kill(pid, "SIGKILL");
		await expect
			.poll(() => fixture.logger.mock.calls.flat(), { timeout: 5000 })
			.toContainEqual(
				expect.stringContaining("a session it opened could not be released"),
			);
		expect(tab.listenerCount("framenavigated")).toBe(1);
		finish.resolve();
		await nextTurn();
		expect(tab.listenerCount("framenavigated")).toBe(0);
		expect(tab.isClosed()).toBe(false);
		expect(manager.stop).not.toHaveBeenCalled();
		expect(manager.stopAll).not.toHaveBeenCalled();
		expect((await ask(service, "/api/health")).status).toBe(200);
		const { client: peer } = await connect();
		const reopened = await call(peer, "session_open", {
			environment: id,
			take_over: true,
		});
		expect(reopened.isError, reopened.text).toBe(false);
	} finally {
		finish.resolve();
		await clicking.catch(() => undefined);
		fake.page.beforeClick = undefined;
	}
});

it("does not adopt a tab the person opens while a takeover is active", async () => {
	const { context, id } = await mockEnvironment("running");
	await fixture.launch();
	const { client } = await connect([
		"--allowed-domains",
		"https://allowed.invalid",
	]);
	const opened = await call(client, "session_open", {
		environment: id,
		take_over: true,
	});
	expect(opened.isError, opened.text).toBe(false);
	const args = { session_id: opened.json.session_id };
	const personUrl = "https://person.invalid/new-tab";
	const person = context.openTab(personUrl, null);
	expect(
		(await call(client, "tabs", args)).json.tabs.map(
			({ url }: { url: string }) => url,
		),
	).toEqual(["about:blank"]);
	expect(person.listenerCount("framenavigated")).toBe(0);
	expect(person.url()).toBe(personUrl);
	await call(client, "session_close", args);
});

it("leaves no takeover watch on its open tab or context after repeated sessions", async () => {
	const { context, id } = await mockEnvironment("running");
	await fixture.launch();
	const { client } = await connect([
		"--allowed-domains",
		"https://allowed.invalid",
	]);
	const contextCount = () =>
		["page", "close"].map((event) => context.listenerCount(event));
	const person = context.pages()[0];
	const personCount = () =>
		["popup", "close", "framenavigated"].map((event) =>
			person.listenerCount(event),
		);
	const before = { context: contextCount(), person: personCount() };
	for (let i = 0; i < 3; i++) {
		const opened = await call(client, "session_open", {
			environment: id,
			take_over: true,
		});
		expect(opened.isError, opened.text).toBe(false);
		const tab = context.pages().at(-1);
		expect(tab).toBeDefined();
		const closed = await call(client, "session_close", {
			session_id: opened.json.session_id,
		});
		expect(closed.json).toMatchObject({ closed: true });
		expect.soft(tab.isClosed()).toBe(false);
		expect
			.soft(
				["popup", "close", "framenavigated"].map((event) =>
					tab.listenerCount(event),
				),
			)
			.toEqual([0, 0, 0]);
		tab.commit("https://outside.invalid/");
		expect.soft(tab.url()).toBe("https://outside.invalid/");
	}
	expect({ context: contextCount(), person: personCount() }).toEqual(before);
});

it.each([
	false,
	true,
])("reports takeover window availability when the environment launch is visible=%s", async (visible) => {
	const store = new EnvironmentStore({
		root: fixture.root,
		trash: fixture.trash,
	});
	const {
		environment: { id },
	} = await store.create({
		name: "Window mode fixture",
		memo: "",
		proxy: false,
		identity,
		canvasNoise: false,
	});
	const process = await sleepingProcess();
	try {
		const context = await launcher.NewBrowser(chromium, {
			persistent_context: true,
			user_data_dir: join(fixture.root, "environments", id, "user-data"),
		});
		const close = context.close.bind(context);
		let closed = false;
		Object.assign(context, {
			isClosed: () => closed,
			async close() {
				await process.close();
				closed = true;
				await close();
			},
		});
		const launch = vi.fn(
			async () =>
				attachBrowserPid(
					attachIdentityLaunch(context, { verdict: "same", exit }),
					process.pid,
				) as unknown as BrowserContext,
		);
		const manager = new EnvironmentManager({
			store,
			launch,
			executable_path: BUNDLE_EXE,
		});
		await fixture.launch({ manager, headless: false });
		await expect(
			manager.launch(id, { headless: !visible }),
		).resolves.toMatchObject({ state: "running" });
		expect(launch).toHaveBeenCalledWith(
			expect.objectContaining({ headless: !visible }),
		);
		const { client: peer } = await connect();
		const takeover = await call(peer, "session_open", {
			environment: id,
			take_over: true,
		});
		expect(takeover.isError, takeover.text).toBe(false);
		const result = await call(peer, "hand_off", {
			session_id: takeover.json.session_id,
			reason: "Fixture",
		});
		if (visible) expect(result.json).toMatchObject({ handed_off: true });
		else
			expect(result).toMatchObject({
				isError: true,
				json: { message: expect.stringContaining("has no window") },
			});
	} finally {
		await process.close();
	}
});

it("refuses a humanize override on a saved environment", async () => {
	const { id, manager } = await mockEnvironment();
	await fixture.launch();
	const { client } = await connect();
	const result = await call(client, "session_open", {
		environment: id,
		humanize: false,
	});
	expect.soft(result.isError).toBe(true);
	expect.soft(result.text).toMatch(/humanize/i);
	expect(manager.launch).not.toHaveBeenCalled();
});

it.each([
	{
		name: "environment_create",
		args: { name: "Fixture", proxy: false, memmo: "x" },
		method: "create" as const,
	},
	{
		name: "environment_update",
		args: { id: randomUUID(), memmo: "x" },
		method: "update" as const,
	},
])("rejects an unknown field in $name before dispatch", async ({
	name,
	args,
	method,
}) => {
	let memo = "unchanged";
	fixture.manager.create.mockResolvedValueOnce({ memo } as never);
	fixture.manager.update.mockImplementationOnce(async (_id, patch) => {
		if (patch.memo !== undefined) memo = patch.memo;
		return { memo } as never;
	});
	await fixture.launch();
	const { client } = await connect();
	const result = await call(client, name, args);
	expect.soft(result.isError).toBe(true);
	expect.soft(result.text).toMatch(/invalid|unrecognized|memmo/i);
	expect.soft(fixture.manager[method]).not.toHaveBeenCalled();
	expect(memo).toBe("unchanged");
});

const initialize = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2024-11-05",
		capabilities: {},
		clientInfo: { name: "wire-fixture", version: "1" },
	},
};

it("ends the bridge and releases its session when the SDK's input buffer overflows", async () => {
	const { id, manager } = await mockEnvironment();
	const service = await fixture.launch();
	const { bridge, exited, stderr, close } = wireBridge();
	bridge.stdout.setEncoding("utf8");
	let output = "";
	bridge.stdout.on("data", (chunk: string) => {
		output += chunk;
	});
	const send = (request: object) =>
		bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
	try {
		send(initialize);
		await expect.poll(() => output).toContain('"id":1');
		send({ method: "notifications/initialized" });
		send({
			id: 2,
			method: "tools/call",
			params: { name: "session_open", arguments: { environment: id } },
		});
		await expect.poll(() => output).toContain("session_id");
		expect(manager.state(id)).toBe("running");

		bridge.stdin.write("{malformed\n");
		send({ id: 3, method: "tools/list" });
		await expect.poll(() => output).toContain('"name":"session_open"');

		bridge.stdin.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1, "x"));
		await expect(
			deadline(exited, "bridge closing after SDK overflow"),
		).resolves.toEqual([1, null]);
		expect(stderr()).toContain("the service closed this connection");
		expect(manager.state(id)).toBe("stopped");
		await expect(service.shutdown()).resolves.toBe(0);
		expect(manager.stop).toHaveBeenCalledTimes(1);
	} finally {
		await close();
	}
});

it("lets a 400 refusal decide the bridge exit while initialize is being sent", async () => {
	await fixture.launch();
	const secrets = join(fixture.sandbox, "secrets.json");
	await writeFile(secrets, "{}");
	await chmod(secrets, 0o644);
	const args = ["--secrets", secrets];
	const outcomes: { code: unknown; signal: unknown; refusal: boolean }[] = [];
	for (let attempt = 0; attempt < 20; attempt++) {
		const { bridge, exited, stderr, close } = wireBridge(args);
		bridge.stdout.resume();
		try {
			bridge.stdin.write(`${JSON.stringify(initialize)}\n`);
			const [code, signal] = await deadline(exited, "bridge refusal");
			outcomes.push({
				code,
				signal,
				refusal: /0600|owner|chmod 600/.test(stderr()),
			});
		} finally {
			await close();
		}
	}
	expect(outcomes).toEqual(
		Array.from({ length: 20 }, () => ({
			code: 2,
			signal: null,
			refusal: true,
		})),
	);
});

it("lifts the bridge deadline before waiting for the launcher import", async () => {
	const loading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.mocked(mcp.loadLauncher).mockImplementationOnce(async () => {
		loading.resolve();
		await release.promise;
		return { launcher, browserType: chromium };
	});
	const clientDeadlineMs = 250;
	await fixture.launch({ clientDeadlineMs });
	const opening = connect();
	void opening.catch(() => undefined);
	try {
		await deadline(loading.promise, "the first launcher import");
		await sleep(clientDeadlineMs * 3);
		release.resolve();
		const { client } = await opening;
		expect((await client.listTools()).tools.map(({ name }) => name)).toContain(
			"session_open",
		);
	} finally {
		release.resolve();
		await opening.catch(() => undefined);
	}
});

it("does not create an MCP server if the client disconnects during the launcher load", async () => {
	const loading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	vi.mocked(mcp.loadLauncher).mockImplementationOnce(async () => {
		loading.resolve();
		await release.promise;
		return { launcher, browserType: chromium };
	});
	await spyHttp((handler) => (request, response) => {
		if (request.url === "/mcp")
			response.once("close", () => disconnected.resolve());
		handler(request, response);
	});
	await fixture.launch();
	const { bridge, close } = wireBridge();
	bridge.stdout.resume();
	try {
		await deadline(loading.promise, "the launcher load");
		bridge.kill("SIGKILL");
		await deadline(disconnected.promise, "bridge HTTP disconnect");
		release.resolve();
		await nextTurn();
		expect(mcp.createServer).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		await close();
	}
});

it.each([
	{ label: "connection lost before 200", accepted: false, code: 1 },
	{ label: "EOF after 200", accepted: true, code: 0 },
])("reports exit $code on $label", async ({ accepted, code }) => {
	const seen = Promise.withResolvers<void>();
	await spyHttp((handler) => (request, response) => {
		if (request.url !== "/mcp") return handler(request, response);
		seen.resolve();
		if (accepted) {
			response.writeHead(200, { "Content-Type": "application/x-ndjson" });
			response.flushHeaders();
		}
		request.once("end", () => {
			if (accepted) response.end();
			else request.socket.destroy();
		});
		request.resume();
	});
	await fixture.launch();
	const { bridge, close, exited, stderr } = wireBridge();
	bridge.stdout.resume();
	try {
		await deadline(seen.promise, "bridge request before EOF");
		bridge.stdin.end();
		await expect(deadline(exited, "bridge exit after EOF")).resolves.toEqual([
			code,
			null,
		]);
		if (!accepted)
			expect(stderr()).toMatch(/lost the service|closed this connection/);
	} finally {
		await close();
	}
});
