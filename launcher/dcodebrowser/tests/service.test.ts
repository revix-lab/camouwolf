import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import { lstat, mkdir, readFile, symlink } from "node:fs/promises";
import * as http from "node:http";
import { createConnection } from "node:net";
import { basename, join } from "node:path";
import {
	setImmediate as nextTurn,
	setTimeout as sleep,
} from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type BrowserContext, chromium } from "playwright-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Secrets } from "../../core/src/mcp/secrets.js";
import * as mcp from "../../core/src/mcp/server.js";
import {
	EnvironmentError,
	type EnvironmentEvent,
	EnvironmentManager,
} from "../src/environment-manager.js";
import { EnvironmentStore, storeDeps } from "../src/environment-store.js";
import * as localBrowser from "../src/local-browser.js";
import {
	LOCK_FILE,
	lockHeld,
	MCP_HEADER_LIMIT,
	SERVICE_FILE,
	type Service,
	TOKEN_HEADER,
} from "../src/service.js";
import { serviceRequest, serviceStatus } from "../src/service-cli.js";
import { DCodeBrowser } from "../src/sync_api.js";
import { fakePersistentBrowser } from "./browser-process-fixture.js";
import {
	BUNDLE_EXE,
	BUNDLE_VERSION,
	MACOS_RECORD,
	restoreDeps,
	stubHost,
	utils,
} from "./launch-host.js";
import {
	ask,
	deadline,
	serviceFixture,
	withoutCors,
} from "./service-fixture.js";

vi.mock("../../core/src/mcp/server.js", async (importActual) => {
	const actual = await importActual<typeof mcp>();
	return { ...actual, loadLauncher: vi.fn(actual.loadLauncher) };
});
vi.mock("node:fs", { spy: true });
vi.mock("node:fs/promises", async (importActual) => {
	const fs = await importActual<typeof import("node:fs/promises")>();
	return { ...fs, readFile: vi.fn(fs.readFile) };
});
vi.mock("node:http", async (importActual) => {
	const http = await importActual<typeof import("node:http")>();
	return { ...http, createServer: vi.fn(http.createServer) };
});

let fixture: Awaited<ReturnType<typeof serviceFixture>>;
beforeEach(async () => {
	fixture = await serviceFixture();
});
afterEach(async () => {
	vi.restoreAllMocks();
	restoreDeps();
	await fixture.cleanup();
});

it.each([
	"missing",
	"wrong same length",
	"wrong different length",
] as const)("rejects a %s token and accepts the right token", async (kind) => {
	const service = await fixture.launch();
	const wrong = `${service.token[0] === "a" ? "b" : "a"}${service.token.slice(1)}`;
	const token = {
		missing: false as const,
		"wrong same length": wrong,
		"wrong different length": wrong.slice(1),
	}[kind];
	const rejected = await ask(service, "/api/health", { token });
	expect(rejected.status).toBe(401);
	expect(JSON.parse(rejected.body).error.code).toBe("token");
	const correct = await ask(service, "/api/health");
	expect(correct.status).toBe(200);
	expect(JSON.parse(correct.body)).toEqual({
		environments: 0,
		ok: true,
		pid: process.pid,
		startedAt: expect.any(String),
	});
});

it.each([
	"/api/health",
	"/index.html",
])("rejects foreign, localhost and missing Host on %s", async (pathname) => {
	const service = await fixture.launch();
	for (const host of ["rebind.invalid", `localhost:${service.port}`]) {
		const response = await ask(service, pathname, { headers: { Host: host } });
		expect(response.status).toBe(403);
		expect(JSON.parse(response.body).error.code).toBe("host");
	}
	const absent = await ask(service, pathname, { setHost: false });
	expect(absent.status).toBe(403);
	expect(JSON.parse(absent.body).error.code).toBe("host");
});

it.each([
	"/api/health",
	"/index.html",
])("rejects a foreign Origin on %s", async (pathname) => {
	const service = await fixture.launch();
	const response = await ask(service, pathname, {
		headers: { Origin: "http://foreign.invalid" },
	});
	expect(response.status).toBe(403);
	expect(JSON.parse(response.body).error.code).toBe("origin");
	const same = await ask(service, pathname, {
		headers: { Origin: `http://127.0.0.1:${service.port}` },
	});
	expect(same.status).toBe(200);
});

it("does not grant cross-origin access to a browser preflight", async () => {
	const service = await fixture.launch();
	const response = await ask(service, "/api/environments", {
		method: "OPTIONS",
		token: false,
		headers: {
			Origin: "http://foreign.invalid",
			"Access-Control-Request-Method": "POST",
			"Access-Control-Request-Headers": TOKEN_HEADER,
		},
	});
	expect(response.status).toBe(403);
});

it.each([
	["literal dots", ["/../outside.txt", "/..%2foutside.txt"]],
	["encoded dots", ["/%2e%2e/outside.txt", "/%2e%2e%2foutside.txt"]],
	["symlink", ["/linked.txt"]],
] as const)("does not serve an outside static file through %s", async (kind, paths) => {
	if (kind === "symlink")
		await symlink(
			join(fixture.sandbox, "outside.txt"),
			join(fixture.staticDir, "linked.txt"),
		);
	const service = await fixture.launch();
	for (const pathname of paths) {
		const response = await ask(service, pathname, { token: false });
		expect.soft(response.status, pathname).toBe(404);
		expect.soft(response.body).not.toContain("outside fixture");
	}
});

it("serves static files with a framing policy and nosniff and refuses POST", async () => {
	const service = await fixture.launch();
	const get = await ask(service, "/", { token: false });
	expect(get.status).toBe(200);
	expect(get.body).toBe("<title>Fixture UI</title>");
	expect(get.headers["content-security-policy"]).toBe(
		"default-src 'self'; frame-ancestors 'none'",
	);
	expect(get.headers["x-content-type-options"]).toBe("nosniff");
	const post = await ask(service, "/index.html", {
		method: "POST",
		token: false,
	});
	expect(post.status).toBe(405);
});

it("rejects an oversized Content-Length without waiting for the body", async () => {
	const service = await fixture.launch();
	const response = await ask(service, "/api/environments", {
		method: "POST",
		headers: { "Content-Length": 1024 * 1024 + 1 },
	});
	expect(response.status).toBe(413);
	expect(fixture.manager.create).not.toHaveBeenCalled();
});

it("rejects an oversized chunked body with no Content-Length", async () => {
	const service = await fixture.launch();
	const response = await ask(service, "/api/environments", {
		method: "POST",
		headers: { "Transfer-Encoding": "chunked" },
		chunks: [Buffer.alloc(1024 * 1024, 0x20), Buffer.from(" ")],
	});
	expect(response.status).toBe(413);
	expect(fixture.manager.create).not.toHaveBeenCalled();
});

it.each([
	{
		name: "unknown field",
		body: { name: "Fixture", proxy: false, unexpected: "fixture-sent-value" },
	},
	{
		name: "wrong type",
		body: { name: "Fixture", proxy: "fixture-sent-value" },
	},
])("rejects a body with $name without echoing values", async ({ body }) => {
	const service = await fixture.launch();
	const response = await ask(service, "/api/environments", {
		method: "POST",
		chunks: [Buffer.from(JSON.stringify(body))],
	});
	expect(response.status).toBe(400);
	expect(response.body).not.toContain("fixture-sent-value");
	expect(fixture.manager.create).not.toHaveBeenCalled();
});

it("uses a fixed response and logs only the class of an unexpected manager failure", async () => {
	const service = await fixture.launch();
	fixture.manager.list.mockRejectedValueOnce(
		new TypeError("fixture-password-like-value"),
	);
	const response = await ask(service, "/api/environments");
	expect(response.status).toBe(500);
	expect(JSON.parse(response.body)).toEqual({
		error: { code: "internal", message: "The service failed; see its log." },
	});
	expect(fixture.logger.mock.lastCall).toEqual([
		"service: GET /api/environments failed: TypeError",
	]);
	expect(JSON.stringify(fixture.logger.mock.calls)).not.toContain(
		"fixture-password-like-value",
	);
});

it.each([
	["invalid", 400],
	["state", 409],
	["in-use", 409],
	["moved", 409],
	["failed", 500],
] as const)("keeps the manager's %s message with HTTP %s", async (code, status) => {
	const service = await fixture.launch();
	fixture.manager.list.mockRejectedValueOnce(
		new EnvironmentError("Fixture manager refused.", code),
	);
	const response = await ask(service, "/api/environments");
	expect(response.status).toBe(status);
	expect(JSON.parse(response.body)).toEqual({
		error: { code, message: "Fixture manager refused." },
	});
});

it("omits a stored proxy password from create and list responses", async () => {
	stubHost();
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	vi.spyOn(utils.utilsDeps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(utils.utilsDeps, "generateFingerprint").mockImplementation(() =>
		structuredClone(MACOS_RECORD),
	);
	const service = await fixture.launch({
		manager: undefined,
		executable_path: BUNDLE_EXE,
	});
	const proxy = {
		server: "http://proxy.invalid:8080",
		username: "fixture-account",
		password: "fixture-password",
	};
	const created = await ask(service, "/api/environments", {
		method: "POST",
		chunks: [Buffer.from(JSON.stringify({ name: "Fixture", proxy }))],
	});
	const list = await ask(service, "/api/environments");
	expect(created.status).toBe(201);
	expect(list.status).toBe(200);
	const shown = { server: proxy.server, username: proxy.username };
	expect(JSON.parse(created.body).proxy).toEqual(shown);
	expect(JSON.parse(list.body).environments[0].proxy).toEqual(shown);
	for (const response of [created, list]) {
		expect(response.body).not.toContain(proxy.password);
		expect(response.body).not.toContain('"password"');
	}
});

async function events(service: Service) {
	const abort = new AbortController();
	const response = await fetch(`http://127.0.0.1:${service.port}/api/events`, {
		headers: { [TOKEN_HEADER]: service.token },
		signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
	});
	withoutCors(response.headers.keys());
	expect(response.headers.get("content-type")).toContain("text/event-stream");
	expect(response.headers.get("cross-origin-resource-policy")).toBe(
		"same-origin",
	);
	const reader = response.body
		?.pipeThrough(new TextDecoderStream())
		.getReader();
	if (!reader) throw new Error("Expected an event stream");
	let pending = "";
	async function frame() {
		while (!pending.includes("\n\n")) {
			const next = await reader?.read();
			if (!next || next.done) {
				if (pending) throw new Error("Truncated event");
				return undefined;
			}
			pending += next.value;
		}
		const newline = pending.indexOf("\n\n");
		const message = pending.slice(0, newline);
		pending = pending.slice(newline + 2);
		return message;
	}
	return { abort, frame };
}

it("sends manager events as data lines and unsubscribes on client disconnect", async () => {
	const service = await fixture.launch();
	const baseline = fixture.manager.listenerCount("environment");
	const stream = await events(service);
	try {
		expect(await stream.frame()).toBe(": events");
		expect(fixture.manager.listenerCount("environment")).toBe(baseline + 1);
		const event: EnvironmentEvent = {
			type: "environment",
			id: "fixture-environment",
			state: "starting",
		};
		fixture.manager.emit("environment", event);
		expect(await stream.frame()).toBe(`data: ${JSON.stringify(event)}`);
	} finally {
		stream.abort.abort();
	}
	await expect
		.poll(() => fixture.manager.listenerCount("environment"))
		.toBe(baseline);
});

it("answers an HTTP stop promptly and ends the event stream on a separate connection", async () => {
	const service = await fixture.launch();
	const stream = await events(service);
	try {
		expect(await stream.frame()).toBe(": events");
		const stopping = ask(service, "/api/service/stop", { method: "POST" });
		const response = await deadline(
			stopping,
			"stop answer with an open event stream",
			1000,
		);
		expect(response.status).toBe(200);
		expect(JSON.parse(response.body)).toEqual({
			ok: true,
			failed: [],
			filesLeft: [],
		});
		await expect(
			deadline(
				Promise.all([stream.frame(), service.closed]),
				"service shutdown",
				1000,
			),
		).resolves.toEqual([undefined, 0]);
		await expect
			.poll(() => fixture.manager.listenerCount("environment"))
			.toBe(0);
	} finally {
		stream.abort.abort();
	}
});

it("retries after acquiring the inode of an unlinked service lock", async () => {
	const lockFile = join(fixture.root, LOCK_FILE);
	const actual = await vi.importActual<typeof fsSync>("node:fs");
	let unlinked = false;
	const stat = vi
		.spyOn(fsSync, "fstatSync")
		.mockImplementation((...args: Parameters<typeof fsSync.fstatSync>) => {
			const held = actual.fstatSync(...args);
			if (!unlinked) {
				actual.unlinkSync(lockFile);
				unlinked = true;
			}
			return held;
		});
	await fixture.launch();
	expect(unlinked).toBe(true);
	expect(stat.mock.calls.length).toBeGreaterThanOrEqual(2);
	await expect(lstat(lockFile)).resolves.toMatchObject({});
	await expect(fixture.start()).resolves.toBeNull();
});

it("completes HTTP-only shutdown after draining and releases the lock descriptor", async () => {
	const lockFile = join(fixture.root, LOCK_FILE);
	const actual = await vi.importActual<typeof fsSync>("node:fs");
	let descriptor: number | undefined;
	vi.spyOn(fsSync, "openSync").mockImplementation((path, flags, mode) => {
		const fd = actual.openSync(path, flags, mode);
		if (
			path === lockFile &&
			typeof flags === "number" &&
			flags & actual.constants.O_RDWR
		)
			descriptor = fd;
		return fd;
	});
	const service = await fixture.launch();
	if (descriptor === undefined)
		throw new Error("The service did not acquire a lock descriptor");
	const lock = descriptor;
	expect(lockHeld(lockFile)).toBe(true);
	const drain = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		entered.resolve();
		return drain.promise;
	});
	let answered = false;
	const stopping = ask(service, "/api/service/stop", { method: "POST" }).then(
		(response) => {
			answered = true;
			return response;
		},
	);
	void stopping.catch(() => undefined);
	try {
		await deadline(entered.promise, "manager stopAll");
		await expect(
			lstat(join(fixture.root, SERVICE_FILE)),
		).resolves.toMatchObject({});
		expect(answered).toBe(false);
	} finally {
		drain.resolve();
	}
	const response = await stopping;
	expect(response.status).toBe(200);
	expect(JSON.parse(response.body)).toEqual({
		ok: true,
		failed: [],
		filesLeft: [],
	});
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(0);
	expect(() => actual.fstatSync(lock)).toThrow(
		expect.objectContaining({ code: "EBADF" }),
	);
	expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
	expect(lockHeld(lockFile)).toBe(false);
	await expect(ask(service, "/api/health")).rejects.toMatchObject({
		code: "ECONNREFUSED",
	});
});

it("logs only the class of an unexpected shutdown failure", async () => {
	const service = await fixture.launch();
	fixture.manager.stopAll.mockRejectedValueOnce(
		new TypeError("fixture-shutdown-secret"),
	);
	const response = await ask(service, "/api/service/stop", { method: "POST" });
	expect(response.status).toBe(200);
	expect(JSON.parse(response.body)).toEqual({
		ok: false,
		failed: [],
		filesLeft: [],
	});
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(1);
	expect
		.soft(fixture.logger)
		.toHaveBeenCalledWith("service: stopping failed: TypeError");
	expect(JSON.stringify(fixture.logger.mock.calls)).not.toContain(
		"fixture-shutdown-secret",
	);
});

async function issueCode(service: Service) {
	const response = await ask(service, "/api/session/code", { method: "POST" });
	expect(response.status).toBe(200);
	const { code } = JSON.parse(response.body);
	expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
	return code as string;
}

function redeem(
	service: Service,
	code: string,
	headers: Record<string, string> = {},
) {
	return ask(service, "/api/session", {
		method: "POST",
		token: false,
		headers: { Origin: `http://127.0.0.1:${service.port}`, ...headers },
		chunks: [Buffer.from(JSON.stringify({ code }))],
	});
}

it("exchanges a code once and gives the same 401 for replay, unknown and expired codes", async () => {
	const service = await fixture.launch();
	const code = await issueCode(service);
	const session = await redeem(service, code);
	expect(session.status).toBe(200);
	expect(JSON.parse(session.body)).toEqual({ token: service.token });

	const replay = await redeem(service, code);
	const unknown = await redeem(
		service,
		`${code[0] === "a" ? "b" : "a"}${code.slice(1)}`,
	);
	const expires = await issueCode(service);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(Date.now() + 60_001);
		const expired = await redeem(service, expires);
		for (const response of [replay, unknown, expired]) {
			expect.soft(response.status).toBe(401);
			expect.soft(JSON.parse(response.body)).toEqual({
				error: { code: "code", message: "The code is not valid." },
			});
		}
	} finally {
		vi.useRealTimers();
	}
});

it("requires a valid token to issue a session code", async () => {
	const service = await fixture.launch();
	const response = await ask(service, "/api/session/code", {
		method: "POST",
		token: false,
	});
	expect(response.status).toBe(401);
	expect(JSON.parse(response.body).error.code).toBe("token");
});

it("applies Host, Origin and site checks even to token-free code exchange", async () => {
	const service = await fixture.launch();
	const code = await issueCode(service);
	for (const [headers, cause] of [
		[{ Host: `localhost:${service.port}` }, "host"],
		[{ Origin: "http://other.invalid" }, "origin"],
		[{ "Sec-Fetch-Site": "same-site" }, "site"],
	] as const) {
		const response = await redeem(service, code, headers);
		expect.soft(response.status).toBe(403);
		expect.soft(JSON.parse(response.body).error?.code).toBe(cause);
	}
	expect(
		(await redeem(service, code, { "Sec-Fetch-Site": "same-origin" })).status,
	).toBe(200);
});

it.each([
	"/api/health",
	"/index.html",
])("only serves same-origin and none Sec-Fetch-Site on %s", async (pathname) => {
	const service = await fixture.launch();
	for (const value of ["cross-site", "same-site"]) {
		const response = await ask(service, pathname, {
			headers: { "Sec-Fetch-Site": value },
		});
		expect.soft(response.status, value).toBe(403);
		if (response.status === 403)
			expect(JSON.parse(response.body).error.code).toBe("site");
	}
	for (const value of ["same-origin", "none"]) {
		const response = await ask(service, pathname, {
			headers: { "Sec-Fetch-Site": value },
		});
		expect(response.status, value).toBe(200);
	}
});

it.each([
	"Host",
	"Origin",
])("rejects duplicate %s fields before using either value", async (header) => {
	const service = await fixture.launch();
	const socket = createConnection({ host: "127.0.0.1", port: service.port });
	const response = new Promise<string>((resolve, reject) => {
		const chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		socket.once("error", reject);
	});
	const host = `127.0.0.1:${service.port}`;
	const origin = `http://${host}`;
	try {
		socket.write(
			[
				"GET /api/health HTTP/1.1",
				`Host: ${host}`,
				`Origin: ${origin}`,
				`${header.toLowerCase()}: ${header === "Host" ? host : origin}`,
				`${TOKEN_HEADER}: ${service.token}`,
				"Connection: close",
				"",
				"",
			].join("\r\n"),
		);
		const raw = await deadline(response, "duplicate header response");
		expect(raw).toMatch(/^HTTP\/1\.1 400 /);
		expect(raw).toMatch(/\r\nCross-Origin-Resource-Policy: same-origin\r\n/i);
		expect(JSON.parse(raw.split("\r\n\r\n")[1]).error.code).toBe("duplicate");
	} finally {
		socket.destroy();
	}
});

it.each([
	"POST",
	"PATCH",
])("rejects extra proxy fields and non-string bypass on %s", async (method) => {
	const service = await fixture.launch();
	const url =
		method === "POST"
			? "/api/environments"
			: `/api/environments/${randomUUID()}`;
	for (const fields of [{ unexpected: "unknown-fixture" }, { bypass: 7 }]) {
		const response = await ask(service, url, {
			method,
			chunks: [
				Buffer.from(
					JSON.stringify({
						name: "Fixture",
						proxy: { server: "http://fixture.invalid", ...fields },
					}),
				),
			],
		});
		expect.soft(response.status).toBe(400);
		expect.soft(JSON.parse(response.body || "{}").error?.code).toBe("invalid");
	}
	expect(fixture.manager.create).not.toHaveBeenCalled();
	expect(fixture.manager.update).not.toHaveBeenCalled();
});

it("returns failed environment ids, exits non-zero and removes the files after draining", async () => {
	const service = await fixture.launch();
	fixture.manager.stopAll.mockRejectedValueOnce(
		new EnvironmentError("Fixture did not stop.", "failed", ["id-a"]),
	);
	const response = await ask(service, "/api/service/stop", { method: "POST" });
	expect(response.status).toBe(200);
	expect(JSON.parse(response.body)).toEqual({
		ok: false,
		failed: ["id-a"],
		filesLeft: [],
	});
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(1);
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
});

it("drops a stalled event client and unsubscribes when pending writes exceed the limit", async () => {
	const service = await fixture.launch();
	const baseline = fixture.manager.listenerCount("environment");
	const socket = createConnection({ host: "127.0.0.1", port: service.port });
	socket.on("error", () => socket.destroy());
	const closed = once(socket, "close");
	try {
		socket.write(
			[
				"GET /api/events HTTP/1.1",
				`Host: 127.0.0.1:${service.port}`,
				`${TOKEN_HEADER}: ${service.token}`,
				"",
				"",
			].join("\r\n"),
		);
		await expect
			.poll(() => fixture.manager.listenerCount("environment"))
			.toBe(baseline + 1);
		const event: EnvironmentEvent = {
			type: "environment",
			id: "stalled-fixture",
			state: "starting",
			warning: "x".repeat(32 * 1024),
		};
		for (let i = 0; i < 256; i++) fixture.manager.emit("environment", event);
		await expect
			.poll(() => fixture.manager.listenerCount("environment"))
			.toBe(baseline);
		socket.resume();
		await deadline(closed, "stalled client socket");
	} finally {
		socket.destroy();
	}
});

it("health and status leave an interrupted-creation notice for the actual list", async () => {
	const interrupted = `.new-${randomUUID()}`;
	await mkdir(join(fixture.root, "environments", interrupted), {
		recursive: true,
		mode: 0o700,
	});
	const service = await fixture.launch({
		manager: undefined,
		executable_path: BUNDLE_EXE,
	});
	expect((await ask(service, "/api/health")).status).toBe(200);
	await expect(serviceStatus(fixture.root)).resolves.toMatchObject({
		state: "running",
	});
	await expect(
		lstat(join(fixture.root, "environments", interrupted)),
	).resolves.toMatchObject({});
	const response = await ask(service, "/api/environments");
	expect(response.status).toBe(200);
	expect(JSON.parse(response.body)).toEqual({
		environments: [],
		unreadable: [
			{ id: interrupted, error: "An interrupted creation was removed." },
		],
	});
});

it("returns 404 for an unknown environment and still deletes an unreadable one", async () => {
	const service = await fixture.launch({
		manager: undefined,
		executable_path: BUNDLE_EXE,
	});
	const id = randomUUID();
	const path = `/api/environments/${id}`;
	for (const [method, suffix] of [
		["PATCH", ""],
		["POST", "/check"],
		["POST", "/launch"],
		["DELETE", ""],
	]) {
		const response = await ask(service, path + suffix, {
			method,
			chunks: method === "DELETE" ? [] : [Buffer.from("{}")],
		});
		expect.soft(response.status, method + suffix).toBe(404);
		expect
			.soft(JSON.parse(response.body || "{}").error?.code, method + suffix)
			.toBe("missing");
	}

	const directory = join(fixture.root, "environments", id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const list = await ask(service, "/api/environments");
	expect(list.status).toBe(200);
	expect(JSON.parse(list.body)).toMatchObject({ unreadable: [{ id }] });
	expect((await ask(service, path, { method: "DELETE" })).status).toBe(204);
	await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(
		lstat(join(fixture.trash, `environment-${id}`)),
	).resolves.toBeDefined();
});

it("finishes shutdown after the stop client disconnects during drain", async () => {
	const entered = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	const disconnected = Promise.withResolvers<void>();
	const actual = await vi.importActual<typeof http>("node:http");
	vi.spyOn(http, "createServer").mockImplementation((options, listener) => {
		const server = actual.createServer(options, listener);
		server.on("request", (request, response) => {
			if (request.url === "/api/service/stop")
				response.once("close", () => disconnected.resolve());
		});
		return server;
	});
	const service = await fixture.launch();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		entered.resolve();
		return drain.promise;
	});
	const abort = new AbortController();
	const client = ask(service, "/api/service/stop", {
		method: "POST",
		signal: abort.signal,
	});
	void client.catch(() => undefined);
	try {
		await deadline(entered.promise, "manager drain");
		abort.abort();
		await deadline(disconnected.promise, "server-side close");
	} finally {
		drain.resolve();
	}
	await expect(
		deadline(service.closed, "shutdown after disconnect", 1000),
	).resolves.toBe(0);
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
});

it("delivers the HTTP stop outcome when a signal also starts shutdown during drain", async () => {
	const service = await fixture.launch();
	const status = await serviceStatus(fixture.root);
	if (status.state !== "running") throw new Error("Expected a running service");
	const entered = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		entered.resolve();
		return drain.promise;
	});
	const answer = serviceRequest(status.service, "POST", "/api/service/stop");
	void answer.catch(() => undefined);
	let shutdown: Promise<number>;
	try {
		await deadline(entered.promise, "HTTP stop entering the drain");
		shutdown = service.shutdown();
	} finally {
		drain.resolve();
	}
	await expect(answer).resolves.toEqual({
		status: 200,
		body: { ok: true, failed: [], filesLeft: [] },
	});
	await expect(shutdown).resolves.toBe(0);
	await expect(service.closed).resolves.toBe(0);
	expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
});

it("honors the configured session code lifetime and gives the unknown-code error", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const service = await fixture.launch({ codeTtlMs: 50 });
		const code = await issueCode(service);
		const stillValid = await issueCode(service);
		const issuedAt = Date.now();
		const unknown = await redeem(
			service,
			`${code[0] === "a" ? "b" : "a"}${code.slice(1)}`,
		);
		vi.setSystemTime(issuedAt + 49);
		expect((await redeem(service, stillValid)).status).toBe(200);
		vi.setSystemTime(issuedAt + 50);
		const expired = await redeem(service, code);
		expect(unknown.status).toBe(401);
		expect(JSON.parse(unknown.body).error.code).toBe("code");
		expect(expired.status).toBe(401);
		expect(expired.body).toBe(unknown.body);
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	["short", 1],
	["near the body limit", 1024 * 1024 - 64],
] as const)("rejects a code %s before converting it for comparison", async (_size, length) => {
	const service = await fixture.launch();
	await issueCode(service);
	const invalid = "x".repeat(length);
	const toBytes = vi.spyOn(Buffer, "from");
	const response = await redeem(service, invalid);
	expect(response.status).toBe(401);
	expect(JSON.parse(response.body).error.code).toBe("code");
	expect(toBytes.mock.calls.some(([value]) => value === invalid)).toBe(false);
});

it("returns route-not-found for an absent static directory without logging its path", async () => {
	const missing = join(fixture.sandbox, "missing-static");
	const service = await fixture.launch({ staticDir: missing });
	const response = await ask(service, "/index.html");
	expect(response.status).toBe(404);
	expect(JSON.parse(response.body).error.code).toBe("route");
	expect(fixture.logger.mock.calls.flat().join("\n")).not.toContain(missing);
});

it("disables Playwright signal handlers at the persistent context launch", async () => {
	stubHost();
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	vi.spyOn(utils.utilsDeps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(utils.utilsDeps, "generateFingerprint").mockImplementation(() =>
		structuredClone(MACOS_RECORD),
	);
	let context: Awaited<ReturnType<typeof fakePersistentBrowser>> | undefined;
	const launch = vi
		.spyOn(chromium, "launchPersistentContext")
		.mockImplementation(async (profile) => {
			context = await fakePersistentBrowser(profile);
			return context as unknown as BrowserContext;
		});
	const service = await fixture.launch({
		manager: undefined,
		executable_path: BUNDLE_EXE,
		launch: DCodeBrowser,
	});
	try {
		const created = await ask(service, "/api/environments", {
			method: "POST",
			chunks: [Buffer.from(JSON.stringify({ name: "Fixture", proxy: false }))],
		});
		expect(created.status).toBe(201);
		const { id } = JSON.parse(created.body);
		const launched = await ask(service, `/api/environments/${id}/launch`, {
			method: "POST",
		});
		expect(launched.status, launched.body).toBe(200);
		expect(JSON.parse(launched.body).state).toBe("running");
		expect(launch).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			expect.objectContaining({
				handleSIGINT: false,
				handleSIGTERM: false,
				handleSIGHUP: false,
			}),
		);
	} finally {
		try {
			await service.shutdown();
		} finally {
			await context?.process.close();
		}
	}
});

it("keeps at most the 16 newest session codes", async () => {
	const service = await fixture.launch();
	const oldest = await issueCode(service);
	for (let i = 0; i < 15; i++) await issueCode(service);
	const newest = await issueCode(service);
	const evicted = await redeem(service, oldest);
	const accepted = await redeem(service, newest);
	expect(evicted.status).toBe(401);
	expect(JSON.parse(evicted.body).error.code).toBe("code");
	expect(accepted.status).toBe(200);
	expect(JSON.parse(accepted.body)).toEqual({ token: service.token });
});

it("bounds shutdown when HTTP stop is pipelined behind an event stream", async () => {
	const service = await fixture.launch();
	const socket = createConnection({ host: "127.0.0.1", port: service.port });
	const opening = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(async () => {
		entered.resolve();
	});
	let received = "";
	socket.on("data", (chunk) => {
		received += chunk.toString();
		if (received.includes(": events\n\n")) opening.resolve();
	});
	socket.on("error", () => socket.destroy());
	const disconnected = new Promise<void>((resolve) =>
		socket.once("close", () => resolve()),
	);
	const request = (line: string, headers: string[] = []) =>
		[
			line,
			`Host: 127.0.0.1:${service.port}`,
			`${TOKEN_HEADER}: ${service.token}`,
			...headers,
			"",
			"",
		].join("\r\n");
	try {
		socket.write(request("GET /api/events HTTP/1.1"));
		await deadline(opening.promise, "event stream opening");
		expect(fixture.manager.listenerCount("environment")).toBe(1);
		socket.write(
			request("POST /api/service/stop HTTP/1.1", ["Content-Length: 0"]),
		);
		await deadline(entered.promise, "pipelined stop reaching the manager");
		await expect(
			deadline(service.closed, "pipelined shutdown", 3000),
		).resolves.toBe(0);
		await deadline(disconnected, "pipelined stream disconnection");
		expect(fixture.manager.listenerCount("environment")).toBe(0);
		expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
		for (const file of [SERVICE_FILE, LOCK_FILE])
			await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
				code: "ENOENT",
			});
	} finally {
		socket.destroy();
		await disconnected;
	}
});

it.each([
	"publishes",
	"cancels",
] as const)("reports health as starting while publication is staged, then %s", async (outcome) => {
	const stateFile = join(fixture.root, SERVICE_FILE);
	const renamed = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const rename = storeDeps.rename;
	vi.spyOn(storeDeps, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to === stateFile) {
			renamed.resolve();
			await release.promise;
		}
	});
	const abort = new AbortController();
	const starting = fixture.start({ signal: abort.signal });
	try {
		await deadline(renamed.promise, "the service record being written");
		const staged = JSON.parse(await readFile(stateFile, "utf8"));
		const health = await ask(staged, "/api/health");
		expect(health.status).toBe(503);
		expect(JSON.parse(health.body).error.code).toBe("starting");
		const anonymous = await ask(staged, "/api/environments", { token: false });
		expect(anonymous.status).toBe(401);
		const bridge = await ask(staged, "/mcp", {
			method: "POST",
			headers: { "X-DCodeBrowser-Mcp": emptyMcpHeader },
		});
		expect(bridge.status).toBe(503);
		expect(JSON.parse(bridge.body).error.code).toBe("starting");
		await expectImmediateRefusal(staged, {
			line: "POST /mcp",
			status: 503,
			code: "starting",
			headers: (service) => [
				`${TOKEN_HEADER}: ${service.token}`,
				`X-DCodeBrowser-Mcp: ${emptyMcpHeader}`,
			],
		});
		const list = await ask(staged, "/api/environments");
		expect.soft(list.status).toBe(503);
		expect.soft(JSON.parse(list.body).error?.code).toBe("starting");
		expect.soft(fixture.manager.list).not.toHaveBeenCalled();
		const issue = await ask(staged, "/api/session/code", {
			method: "POST",
			chunks: [Buffer.from("{")],
		});
		expect(issue.status).toBe(503);
		expect(JSON.parse(issue.body).error.code).toBe("starting");
		if (outcome === "cancels") abort.abort();
		release.resolve();
		const service = await starting;
		if (outcome === "publishes") {
			expect(service).not.toBeNull();
			expect((await ask(staged, "/api/health")).status).toBe(200);
		} else {
			expect(service).toBeNull();
			for (const file of [stateFile, join(fixture.root, LOCK_FILE)])
				await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
			expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(false);
		}
	} finally {
		release.resolve();
		await starting;
	}
});

it("finishes a retiring service's list before a successor can publish a creation", async () => {
	stubHost();
	vi.spyOn(localBrowser, "resolveVersion").mockReturnValue(BUNDLE_VERSION);
	vi.spyOn(utils.utilsDeps, "ensureModel").mockResolvedValue(undefined);
	vi.spyOn(utils.utilsDeps, "generateFingerprint").mockImplementation(() =>
		structuredClone(MACOS_RECORD),
	);

	const reading = Promise.withResolvers<void>();
	const allowRead = Promise.withResolvers<void>();
	const read =
		Promise.withResolvers<Awaited<ReturnType<EnvironmentStore["list"]>>>();
	const list = EnvironmentStore.prototype.list;
	vi.spyOn(EnvironmentStore.prototype, "list").mockImplementationOnce(
		async function (this: EnvironmentStore) {
			reading.resolve();
			await allowRead.promise;
			const result = await list.call(this);
			read.resolve(result);
			return result;
		},
	);

	const stopping = Promise.withResolvers<void>();
	let managerDrained = false;
	const stopAll = EnvironmentManager.prototype.stopAll;
	vi.spyOn(EnvironmentManager.prototype, "stopAll").mockImplementationOnce(
		async function (this: EnvironmentManager) {
			stopping.resolve();
			await stopAll.call(this);
			managerDrained = true;
		},
	);

	const creating = Promise.withResolvers<string>();
	const allowCreate = Promise.withResolvers<void>();
	const rename = storeDeps.rename;
	let publishError: string | undefined;
	vi.spyOn(storeDeps, "rename").mockImplementation(async (from, to) => {
		if (!basename(String(from)).startsWith(".new-")) return rename(from, to);
		creating.resolve(String(from));
		await allowCreate.promise;
		try {
			await rename(from, to);
		} catch (error) {
			publishError = (error as NodeJS.ErrnoException).code;
			throw error;
		}
	});

	const options = { manager: undefined, executable_path: BUNDLE_EXE };
	const retiring = await fixture.launch(options);
	const pendingList = ask(retiring, "/api/environments").catch(() => null);
	let stop: ReturnType<typeof ask> | undefined;
	let create: ReturnType<typeof ask> | undefined;
	try {
		await deadline(
			reading.promise,
			"retiring list before its first store read",
		);
		stop = ask(retiring, "/api/service/stop", { method: "POST" });
		void stop.catch(() => undefined);
		await deadline(stopping.promise, "retiring manager draining");
		await nextTurn();

		create = retiring.closed.then(async () => {
			const successor = await fixture.launch(options);
			return ask(successor, "/api/environments", {
				method: "POST",
				chunks: [
					Buffer.from(JSON.stringify({ name: "Successor", proxy: false })),
				],
			});
		});
		void create.catch(() => undefined);
		// If the drain already escaped, reproduce the overlap before releasing the old list.
		if (managerDrained)
			await deadline(
				creating.promise,
				"successor creation overlapping the retiring list",
			);
		else {
			await expect(
				lstat(join(fixture.root, SERVICE_FILE)),
			).resolves.toBeDefined();
			expect(lockHeld(join(fixture.root, LOCK_FILE))).toBe(true);
		}

		allowRead.resolve();
		const listed = await deadline(
			read.promise,
			"retiring list reading the store",
		);
		const stage = await deadline(
			creating.promise,
			"successor staging its creation",
		);
		const staged = await lstat(stage).then(
			() => true,
			() => false,
		);
		allowCreate.resolve();
		const created = await create;
		expect.soft(listed.unreadable).toEqual([]);
		expect.soft(staged).toBe(true);
		expect.soft(created.status).toBe(201);
		expect.soft(publishError).toBeUndefined();
		if (created.status === 201)
			expect(JSON.parse(created.body).name).toBe("Successor");
		expect(JSON.parse((await stop).body)).toEqual({
			ok: true,
			failed: [],
			filesLeft: [],
		});
		await expect(retiring.closed).resolves.toBe(0);
	} finally {
		allowRead.resolve();
		allowCreate.resolve();
		await Promise.allSettled([pendingList, stop, create]);
	}
});

it("closes an existing connection on a stopping refusal before reading its body", async () => {
	const service = await fixture.launch();
	const listEntered = Promise.withResolvers<void>();
	const allowList = Promise.withResolvers<{
		environments: [];
		unreadable: [];
	}>();
	const drainEntered = Promise.withResolvers<void>();
	const allowStop = Promise.withResolvers<void>();
	fixture.manager.list.mockImplementationOnce(() => {
		listEntered.resolve();
		return allowList.promise;
	});
	fixture.manager.stopAll.mockImplementationOnce(() => {
		drainEntered.resolve();
		return allowStop.promise;
	});
	const socket = createConnection({ host: "127.0.0.1", port: service.port });
	const chunks: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => chunks.push(chunk));
	const end = once(socket, "end");
	void end.catch(() => undefined);
	const headers = `Host: 127.0.0.1:${service.port}\r\n${TOKEN_HEADER}: ${service.token}\r\n`;
	let stop: ReturnType<typeof ask> | undefined;
	try {
		socket.write(`GET /api/environments HTTP/1.1\r\n${headers}\r\n`);
		await deadline(listEntered.promise, "listing on the existing connection");
		stop = ask(service, "/api/service/stop", { method: "POST" });
		void stop.catch(() => undefined);
		await deadline(drainEntered.promise, "beginning shutdown");
		socket.write(
			`POST /api/session/code HTTP/1.1\r\n${headers}Content-Length: 100\r\n\r\n{`,
		);
		allowList.resolve({ environments: [], unreadable: [] });
		await deadline(end, "refusal on the retiring connection to close", 1200);
		const wire = Buffer.concat(chunks).toString("utf8");
		expect(wire.match(/HTTP\/1\.1 \d{3}/g)).toEqual([
			"HTTP/1.1 200",
			"HTTP/1.1 503",
		]);
		expect(wire).toMatch(/\r\nconnection: close\r\n/i);
		expect(wire).toContain('"code":"stopping"');
		expect(fixture.manager.runningCount).not.toHaveBeenCalled();
		allowStop.resolve();
		expect((await stop).status).toBe(200);
		await expect(service.closed).resolves.toBe(0);
	} finally {
		allowList.resolve({ environments: [], unreadable: [] });
		allowStop.resolve();
		socket.destroy();
		await stop?.catch(() => undefined);
	}
});

it("requires the service token and loopback Host on a bridge request", async () => {
	const service = await fixture.launch();
	const missing = await ask(service, "/mcp", { method: "POST", token: false });
	expect(missing.status).toBe(401);
	expect(JSON.parse(missing.body).error.code).toBe("token");
	const hostile = await ask(service, "/mcp", {
		method: "POST",
		headers: { Host: "fixture.invalid" },
	});
	expect(hostile.status).toBe(403);
	expect(JSON.parse(hostile.body).error.code).toBe("host");
});

it("refuses a bridge if shutdown starts while its launcher is loading", async () => {
	const loading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const newBrowser = vi.fn<mcp.Launcher["NewBrowser"]>();
	vi.spyOn(mcp, "loadLauncher").mockImplementationOnce(async () => {
		loading.resolve();
		await release.promise;
		return {
			launcher: {
				PRODUCT: {
					name: "fixture",
					title: "Fixture",
					engine: { name: "chromium" },
				},
				NewBrowser: newBrowser,
			},
			browserType: chromium,
		};
	});
	let response: http.ServerResponse | undefined;
	const actual = await vi.importActual<typeof http>("node:http");
	vi.spyOn(http, "createServer").mockImplementationOnce((options, listener) => {
		const server = actual.createServer(options, listener);
		server.on("request", (request, candidate) => {
			if (request.url === "/mcp") response = candidate;
		});
		return server;
	});

	const draining = Promise.withResolvers<void>();
	const finishDrain = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		draining.resolve();
		return finishDrain.promise;
	});
	const service = await fixture.launch();
	const cli = fileURLToPath(
		new URL("../../dist/dcodebrowser/src/cli.js", import.meta.url),
	);
	const bridge = spawn(
		process.execPath,
		[cli, "mcp", "--root", fixture.root, "--log", fixture.logFile],
		{
			env: {
				...process.env,
				HOME: fixture.sandbox,
				DCODEBROWSER_EXECUTABLE_PATH: BUNDLE_EXE,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const exited = once(bridge, "close");
	void exited.catch(() => undefined);
	let stderr = "";
	bridge.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	bridge.stdout.resume();
	let stop: ReturnType<typeof ask> | undefined;
	try {
		await deadline(loading.promise, "bridge waiting for its launcher");
		stop = ask(service, "/api/service/stop", { method: "POST" });
		void stop.catch(() => undefined);
		await deadline(draining.promise, "service beginning its drain");
		release.resolve();
		await expect
			.poll(() => (response?.headersSent ? response.statusCode : undefined))
			.toBe(503);
		await expect(
			deadline(exited, "bridge receiving the shutdown refusal"),
		).resolves.toEqual([1, null]);
		expect(stderr).toContain("The service is stopping.");
		expect(newBrowser).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		finishDrain.resolve();
		if (bridge.exitCode === null && bridge.signalCode === null)
			bridge.kill("SIGKILL");
		await exited;
		await stop?.catch(() => undefined);
	}
});

function openWire(service: Pick<Service, "port">) {
	const socket = createConnection({ host: "127.0.0.1", port: service.port });
	const disconnected = new Promise<string>((resolve) => {
		let wire = "";
		socket.on("data", (chunk) => {
			wire += chunk.toString();
		});
		socket.on("error", () => socket.destroy());
		socket.once("close", () => resolve(wire));
	});
	return { socket, disconnected };
}

it("closes an incomplete header with 408 despite continuing bytes", async () => {
	const actual = await vi.importActual<typeof http>("node:http");
	vi.spyOn(http, "createServer").mockImplementationOnce((options, listener) =>
		actual.createServer(
			{ connectionsCheckingInterval: 25, ...options },
			listener,
		),
	);
	const service = await fixture.launch({ clientDeadlineMs: 250 });
	const { socket, disconnected } = openWire(service);
	socket.write(
		`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${service.port}\r\nX-Fixture: a`,
	);
	const trickle = setInterval(() => socket.write("a"), 30);
	try {
		expect(
			await deadline(disconnected, "incomplete header to close", 1600),
		).toMatch(/^HTTP\/1.1 408/);
	} finally {
		clearInterval(trickle);
		socket.destroy();
		await disconnected;
	}
});

it.each([
	{ method: "POST", path: "/api/session", signed: false },
	{ method: "POST", path: "/api/session", signed: true },
	{ method: "GET", path: "/index.html", signed: false },
])("times out an incomplete $method $path body (token: $signed)", async ({
	method,
	path,
	signed,
}) => {
	const service = await fixture.launch({ clientDeadlineMs: 250 });
	const { socket, disconnected } = openWire(service);
	try {
		socket.write(
			[
				`${method} ${path} HTTP/1.1`,
				`Host: 127.0.0.1:${service.port}`,
				...(signed ? [`${TOKEN_HEADER}: ${service.token}`] : []),
				"Content-Length: 100",
				"",
				"{",
			].join("\r\n"),
		);
		const wire = await deadline(disconnected, "incomplete body to close", 1600);
		if (method === "GET") {
			expect(wire).toMatch(/^HTTP\/1.1 200/);
		} else {
			expect(wire).toMatch(/^HTTP\/1.1 408/);
			expect(wire).toMatch(/\r\nconnection: close\r\n/i);
			expect(wire).toContain('"code":"timeout"');
		}
	} finally {
		socket.destroy();
		await disconnected;
	}
});

const emptyMcpHeader = Buffer.from("{}").toString("base64url");
type Refusal = {
	line: string;
	status: number;
	code: string;
	headers?: (service: Pick<Service, "port" | "token">) => string[];
	length?: number;
};

const pipelineRefusals: Refusal[] = [
	{ line: "GET /api/health", status: 401, code: "token" },
	{
		line: "GET /api/health",
		status: 403,
		code: "origin",
		headers: () => ["Origin: http://foreign.invalid"],
	},
	{ line: "PATCH /api/health", status: 405, code: "method" },
	{ line: "GET /api/absent", status: 404, code: "route" },
	{
		line: "POST /api/session",
		status: 413,
		code: "too-large",
		length: 1024 * 1024 + 1,
	},
	{
		line: "POST /mcp",
		status: 400,
		code: "invalid",
		headers: (service) => [
			`${TOKEN_HEADER}: ${service.token}`,
			"X-DCodeBrowser-Mcp: not-json",
		],
	},
];

async function expectImmediateRefusal(
	service: Pick<Service, "port" | "token">,
	refusal: Refusal,
) {
	const { socket, disconnected } = openWire(service);
	socket.write(
		[
			`${refusal.line} HTTP/1.1`,
			`Host: 127.0.0.1:${service.port}`,
			...(refusal.headers?.(service) ?? []),
			`Content-Length: ${refusal.length ?? 1000}`,
			"",
			"a",
		].join("\r\n"),
	);
	const trickle = setInterval(() => socket.write("a"), 30);
	try {
		const wire = await deadline(
			disconnected,
			`HTTP ${refusal.status} refusal to close`,
			1200,
		);
		expect(wire).toMatch(new RegExp(`^HTTP/1.1 ${refusal.status} `));
		expect(wire).toMatch(/\r\nconnection: close\r\n/i);
		expect(wire).toContain(`"code":"${refusal.code}"`);
	} finally {
		clearInterval(trickle);
		socket.destroy();
		await disconnected;
	}
}

it.each(
	pipelineRefusals,
)("closes a trickling body immediately on $status $code", async (refusal) => {
	const service = await fixture.launch({ clientDeadlineMs: 5000 });
	await expectImmediateRefusal(service, refusal);
});

it.each([
	{ label: "missing", value: undefined },
	{ label: "undecodable", value: "%%%%" },
	{ label: "noncanonical", value: `!${emptyMcpHeader}` },
	{
		label: "non-JSON",
		value: Buffer.from("not a JSON document").toString("base64url"),
	},
	{ label: "empty", value: "" },
	{
		label: "oversized",
		value: Buffer.from(
			JSON.stringify({
				allowedDomains: [
					`https://fixture.invalid/${"x".repeat(Math.floor(MCP_HEADER_LIMIT * 0.75))}`,
				],
			}),
		).toString("base64url"),
	},
])("refuses a $label bridge argument header", async ({ value }) => {
	const service = await fixture.launch();
	const { socket, disconnected } = openWire(service);
	const first = Promise.withResolvers<string>();
	let statusLine = "";
	socket.on("data", (chunk) => {
		statusLine += chunk.toString();
		if (statusLine.includes("\r\n")) first.resolve(statusLine.split("\r\n")[0]);
	});
	try {
		socket.write(
			[
				"POST /mcp HTTP/1.1",
				`Host: 127.0.0.1:${service.port}`,
				`${TOKEN_HEADER}: ${service.token}`,
				...(value === undefined ? [] : [`X-DCodeBrowser-Mcp: ${value}`]),
				"Content-Length: 10",
				"",
				"",
			].join("\r\n"),
		);
		expect(await deadline(first.promise, "bridge argument refusal")).toMatch(
			/^HTTP\/1.1 400 /,
		);
		expect(
			await deadline(disconnected, "refused bridge connection to close"),
		).toContain('"code":"invalid"');
	} finally {
		socket.destroy();
		await disconnected;
	}
});

it("keeps an authenticated event stream alive beyond the client deadline", async () => {
	const clientDeadlineMs = 250;
	const service = await fixture.launch({ clientDeadlineMs });
	const stream = await events(service);
	try {
		expect(await stream.frame()).toBe(": events");
		await sleep(clientDeadlineMs * 3);
		fixture.manager.emit("environment", {
			type: "environment",
			state: "running",
			id: "fixture",
		});
		expect(await stream.frame()).toContain('"id":"fixture"');
	} finally {
		stream.abort.abort();
	}
});

it("never dispatches a timed-out request whose body arrives behind a pending response", async () => {
	const gate = Promise.withResolvers<void>();
	const timedOut = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	fixture.manager.list.mockImplementationOnce(async () => {
		await gate.promise;
		return { environments: [], unreadable: [] };
	});
	const actual = await vi.importActual<typeof http>("node:http");
	vi.spyOn(http, "createServer").mockImplementationOnce((options, listener) => {
		const server = actual.createServer(options, listener);
		server.prependListener("request", (request, response) => {
			if (request.method !== "POST" || request.url !== "/api/environments")
				return;
			request.once("end", () => arrived.resolve());
			const end = response.end.bind(response);
			response.end = ((...args: Parameters<typeof response.end>) => {
				if (response.statusCode === 408) timedOut.resolve();
				return end(...args);
			}) as typeof response.end;
		});
		return server;
	});
	const service = await fixture.launch({ clientDeadlineMs: 100 });
	const { socket, disconnected } = openWire(service);
	const host = `Host: 127.0.0.1:${service.port}\r\n`;
	const token = `${TOKEN_HEADER}: ${service.token}\r\n`;
	const body = JSON.stringify({ name: "Fixture", proxy: false });
	try {
		socket.write(
			`GET /api/environments HTTP/1.1\r\n${host}${token}\r\n` +
				`POST /api/environments HTTP/1.1\r\n${host}${token}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
		);
		await deadline(timedOut.promise, "the queued 408");
		socket.write(body);
		await deadline(
			arrived.promise,
			"the complete late body reaching the server",
		);
		gate.resolve();
		const wire = await deadline(disconnected, "the pipelined responses");
		expect
			.soft(wire.match(/HTTP\/1\.1 \d{3}/g))
			.toEqual(["HTTP/1.1 200", "HTTP/1.1 408"]);
		expect.soft(wire).toContain('"code":"timeout"');
		expect(fixture.manager.create).not.toHaveBeenCalled();
	} finally {
		gate.resolve();
		socket.destroy();
		await disconnected;
	}
});

it("answers a bodyless static GET even when reading the file exceeds the client deadline", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const staticFile = await fs.realpath(join(fixture.staticDir, "index.html"));
	const { readFile: read } =
		await vi.importActual<typeof fs>("node:fs/promises");
	vi.spyOn(fs, "readFile").mockImplementation(
		async (...args: Parameters<typeof fs.readFile>) => {
			if (args[0] === staticFile) {
				entered.resolve();
				await release.promise;
			}
			return read(...args);
		},
	);
	const clientDeadlineMs = 100;
	const service = await fixture.launch({ clientDeadlineMs });
	const response = ask(service, "/");
	void response.catch(() => undefined);
	try {
		await deadline(entered.promise, "reading the static page");
		await sleep(clientDeadlineMs * 3);
		release.resolve();
		expect(await response).toMatchObject({
			status: 200,
			body: "<title>Fixture UI</title>",
		});
	} finally {
		release.resolve();
		await response.catch(() => undefined);
	}
});

it("answers a complete MCP POST even when its route takes longer than the client deadline", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(Secrets, "load").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		return new Secrets({});
	});
	const clientDeadlineMs = 100;
	const service = await fixture.launch({ clientDeadlineMs });
	const { socket, disconnected } = openWire(service);
	const first = Promise.withResolvers<string>();
	socket.once("data", (chunk) => first.resolve(chunk.toString()));
	const header = Buffer.from(
		JSON.stringify({ secrets: join(fixture.sandbox, "secrets.json") }),
	).toString("base64url");
	try {
		socket.write(
			[
				"POST /mcp HTTP/1.1",
				`Host: 127.0.0.1:${service.port}`,
				`${TOKEN_HEADER}: ${service.token}`,
				`X-DCodeBrowser-Mcp: ${header}`,
				"Content-Length: 2",
				"",
				"{}",
			].join("\r\n"),
		);
		await deadline(entered.promise, "validating bridge arguments");
		await sleep(clientDeadlineMs * 3);
		release.resolve();
		expect(await deadline(first.promise, "the bridge response")).toMatch(
			/^HTTP\/1.1 200/,
		);
	} finally {
		release.resolve();
		socket.destroy();
		await disconnected;
	}
});
