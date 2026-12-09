/** The built server as a client runs it: spawned, speaking MCP on stdio. */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

import { startMcpService } from "./service-fixture.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(
	HERE,
	"..",
	"..",
	"..",
	"dist",
	"core",
	"src",
	"mcp",
	"main.js",
);

let client: Client | undefined;
afterEach(async () => {
	await client?.close();
});

describe("camoucore-mcp", () => {
	it("keeps the launcher's output off the protocol and launches its engine", async () => {
		const log = path.join(
			fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-mcp-")),
			"calls.log",
		);
		client = new Client({ name: "test", version: "1.0.0" });
		const protocolErrors: Error[] = [];
		client.onerror = (error) => protocolErrors.push(error);
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [CLI, path.join(HERE, "fake-launcher.mjs")],
				env: { PATH: process.env.PATH ?? "", FAKE_LAUNCHER_LOG: log },
				stderr: "ignore",
			}),
		);
		const opened: any = await client.callTool({
			name: "session_open",
			arguments: {},
		});
		expect(opened.isError).toBeFalsy();
		expect(protocolErrors).toEqual([]);
		// The browser type comes from the Playwright the launcher resolves.
		const launch = JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]);
		expect(launch.engine).toBe("chromium");
	});

	it("refuses a package that is not a launcher, a missing profile, and no package at all", () => {
		const notLauncher = spawnSync(process.execPath, [CLI, "zod"], {
			encoding: "utf8",
		});
		expect(notLauncher.status).not.toBe(0);
		expect(notLauncher.stderr).toContain(
			"zod does not export PRODUCT and NewBrowser",
		);

		const noProfile = spawnSync(
			process.execPath,
			[CLI, "zod", "--profile", path.join(HERE, "no-such-profile")],
			{ encoding: "utf8" },
		);
		expect(noProfile.status).toBe(2);
		expect(noProfile.stderr).toContain("no-such-profile is not a directory");

		const noUploads = spawnSync(
			process.execPath,
			[CLI, "zod", "--uploads", path.join(HERE, "no-such-uploads")],
			{ encoding: "utf8" },
		);
		expect(noUploads.status).toBe(2);
		expect(noUploads.stderr).toContain("no-such-uploads is not a directory");

		const none = spawnSync(process.execPath, [CLI], { encoding: "utf8" });
		expect(none.status).toBe(2);
		expect(none.stderr).toContain("usage: camoucore-mcp <launcher>");
	});
});

const bundle = fileURLToPath(
	new URL(
		"../../../dcodebrowser/tests/fixtures/launch/bundle/dcodebrowser",
		import.meta.url,
	),
);

describe("<launcher> mcp, the launcher bin", () => {
	const bin = (launcher: string) =>
		path.join(HERE, "..", "..", "..", "dist", launcher, "src", "cli.js");

	for (const launcher of ["dcodebrowser"]) {
		it(`${launcher} mcp serves that launcher; anything else is its CLI`, () => {
			const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cli-flags-"));
			try {
				const bridge = [
					bin(launcher),
					"mcp",
					"--root",
					isolated,
					"--log",
					path.join(isolated, "service.log"),
				];
				const extra = spawnSync(process.execPath, [...bridge, "zod"], {
					encoding: "utf8",
				});
				expect(extra.status).toBe(2);
				expect(extra.stderr).toContain(
					`usage: ${launcher} mcp [--secrets <file>]`,
				);
				expect(extra.stderr).not.toContain("<launcher>");

				const badFlag = spawnSync(
					process.execPath,
					[...bridge, "--no-such-flag"],
					{ encoding: "utf8" },
				);
				expect(badFlag.status).toBe(2);
				expect(badFlag.stderr).toContain(`usage: ${launcher} mcp`);
			} finally {
				fs.rmSync(isolated, { recursive: true, force: true });
			}

			const help = spawnSync(process.execPath, [bin(launcher), "--help"], {
				encoding: "utf8",
			});
			expect(help.status).toBe(0);
			expect(help.stdout).toContain("fetch");
		});

		it(`${launcher} mcp speaks MCP on a clean stdout`, async () => {
			const service = await startMcpService(bundle);
			try {
				client = new Client({ name: "test", version: "1.0.0" });
				const protocolErrors: Error[] = [];
				client.onerror = (error) => protocolErrors.push(error);
				await client.connect(new StdioClientTransport(service.bridgeOptions()));
				const { tools } = await client.listTools();
				expect(tools.map((tool) => tool.name)).toContain("environment_list");
				expect(protocolErrors).toEqual([]);
			} finally {
				try {
					await client?.close();
				} finally {
					await service.close();
				}
			}
		});
	}
});

it.each([
	{ label: "0644", mode: 0o644, content: "{}", message: /0600|owner/ },
	{
		label: "malformed",
		mode: 0o600,
		content: "malformed-fixture-value",
		message: /is not JSON/,
	},
])("prints a service refusal for a $label secrets file and exits 2", async ({
	mode,
	content,
	message,
}) => {
	const service = await startMcpService(bundle);
	try {
		const secrets = path.join(service.directory, "secrets.json");
		fs.writeFileSync(secrets, content, { mode });
		fs.chmodSync(secrets, mode);
		const args = service.bridgeOptions(["--secrets", "secrets.json"]);
		const result = spawnSync(args.command, args.args, {
			cwd: service.directory,
			env: args.env,
			timeout: 5000,
			encoding: "utf8",
		});
		expect(result.status, result.stderr).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(message);
		if (mode === 0o600) expect(result.stderr).not.toContain(content);
	} finally {
		await service.close();
	}
});

function releaseFifo(file: string) {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENXIO") return;
		throw error;
	}
	try {
		fs.writeSync(fd, "{}");
	} finally {
		fs.closeSync(fd);
	}
}

it.each([
	"FIFO",
	"directory",
	"oversized",
] as const)("refuses a %s secrets path and still answers health", async (kind) => {
	const service = await startMcpService(bundle);
	const secrets = path.join(service.directory, "secrets");
	try {
		if (kind === "FIFO") execFileSync("mkfifo", ["-m", "600", secrets]);
		else if (kind === "directory") fs.mkdirSync(secrets, { mode: 0o700 });
		else
			fs.writeFileSync(secrets, `${" ".repeat(64 * 1024)}{}`, { mode: 0o600 });
		const options = service.bridgeOptions(["--secrets", secrets]);
		const result = spawnSync(options.command, options.args, {
			env: options.env,
			timeout: 2500,
			encoding: "utf8",
		});
		expect.soft(result.status, result.stderr).toBe(2);
		expect
			.soft(result.stderr)
			.toMatch(kind === "oversized" ? /64|size|too large/i : /regular file/i);
		const { serviceStatus } = await import(
			"dcodebrowser/dcodebrowser/service-cli.js"
		);
		await expect(serviceStatus(service.root, 500)).resolves.toMatchObject({
			state: "running",
		});
	} finally {
		try {
			if (kind === "FIFO") releaseFifo(secrets);
		} finally {
			await service.close();
		}
	}
});

it.each([
	"DEBUG",
	"NODE_DEBUG",
])("refuses %s before reading stdin or starting a service", async (variable) => {
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-debug-"));
	const root = path.join(sandbox, "config");
	const log = path.join(sandbox, "service.log");
	const cli = fileURLToPath(
		new URL("../../../dist/dcodebrowser/src/cli.js", import.meta.url),
	);
	try {
		const child = spawn(
			process.execPath,
			[cli, "mcp", "--root", root, "--log", log],
			{
				env: {
					PATH: process.env.PATH ?? "",
					HOME: sandbox,
					DCODEBROWSER_EXECUTABLE_PATH: path.join(sandbox, "no-browser"),
					[variable]: "fixture",
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.stdout.resume();
		const exited = once(child, "close");
		try {
			await expect.poll(() => child.exitCode, { timeout: 3000 }).toBe(2);
			expect(await exited).toEqual([2, null]);
			expect(stderr).toContain(`Unset ${variable} to run dcodebrowser mcp`);
			expect(fs.existsSync(root)).toBe(false);
			expect(fs.existsSync(log)).toBe(false);
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exited;
		}
	} finally {
		fs.rmSync(sandbox, { recursive: true, force: true });
	}
});

it("rejects oversized bridge arguments at the CLI before connecting", async () => {
	const service = await startMcpService(bundle);
	try {
		const domains = Array.from(
			{ length: 400 },
			(_, i) => `https://fixture-${i}.invalid`,
		).join(",");
		const options = service.bridgeOptions(["--allowed-domains", domains]);
		const result = spawnSync(options.command, options.args, {
			env: options.env,
			timeout: 2500,
			encoding: "utf8",
		});
		expect.soft(result.status, result.stderr).toBe(2);
		expect.soft(result.stderr).toMatch(/over the service's 8192/i);
		expect(fs.readFileSync(service.log, "utf8")).not.toContain(
			"an MCP bridge connected",
		);
	} finally {
		await service.close();
	}
});
