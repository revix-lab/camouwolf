import * as fsSync from "node:fs";
import { lstat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	EnvironmentError,
	type EnvironmentEvent,
} from "../src/environment-manager.js";
import * as localBrowser from "../src/local-browser.js";
import {
	LOCK_FILE,
	SERVICE_FILE,
	type Service,
	TOKEN_HEADER,
} from "../src/service.js";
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

vi.mock("node:fs", { spy: true });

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

it("ends an open event stream during service shutdown", async () => {
	const service = await fixture.launch();
	const stream = await events(service);
	try {
		expect(await stream.frame()).toBe(": events");
		const stopping = service.shutdown();
		await expect(stream.frame()).resolves.toBeUndefined();
		await expect(deadline(stopping, "service shutdown")).resolves.toBe(0);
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

it("answers 202 before draining, then removes the service files and closes the port", async () => {
	const service = await fixture.launch();
	const drain = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	fixture.manager.stopAll.mockImplementationOnce(() => {
		entered.resolve();
		return drain.promise;
	});
	try {
		const response = await ask(service, "/api/service/stop", {
			method: "POST",
		});
		expect(response.status).toBe(202);
		await deadline(entered.promise, "manager stopAll");
		await expect(
			lstat(join(fixture.root, SERVICE_FILE)),
		).resolves.toMatchObject({});
	} finally {
		drain.resolve();
	}
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(0);
	expect(fixture.manager.stopAll).toHaveBeenCalledTimes(1);
	for (const file of [SERVICE_FILE, LOCK_FILE])
		await expect(lstat(join(fixture.root, file))).rejects.toMatchObject({
			code: "ENOENT",
		});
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
	expect(response.status).toBe(202);
	await expect(deadline(service.closed, "service shutdown")).resolves.toBe(1);
	expect
		.soft(fixture.logger)
		.toHaveBeenCalledWith("service: stopping failed: TypeError");
	expect(JSON.stringify(fixture.logger.mock.calls)).not.toContain(
		"fixture-shutdown-secret",
	);
});
