import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { startDaemon } from "../../../../tests/native/service-daemon.js";

const cli = fileURLToPath(
	new URL("../../../dist/dcodebrowser/src/cli.js", import.meta.url),
);
const { serviceRequest, serviceStatus } = await import(
	"dcodebrowser/dcodebrowser/service-cli.js"
);

async function until<T>(
	check: () => T | Promise<T>,
	label: string,
): Promise<NonNullable<T>> {
	const deadline = performance.now() + 10000;
	do {
		const value = await check();
		if (value != null) return value;
		await sleep(30);
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}

export async function startMcpService(
	executable: string,
	{
		requestTimeout,
		clientDeadlineMs,
	}: { requestTimeout?: number; clientDeadlineMs?: number } = {},
) {
	const directory = await mkdtemp(join(tmpdir(), "dcodebrowser-mcp-test-"));
	const { DEBUG: _debug, NODE_DEBUG: _nodeDebug, ...env } = process.env;
	const childEnv = {
		...env,
		HOME: directory,
		TMPDIR: directory,
		DCODEBROWSER_EXECUTABLE_PATH: executable,
		DCODEBROWSER_DEFAULTS: join(directory, "unused-defaults.json"),
		DCODEBROWSER_TEST_MCP_CONTROL: directory,
		DCODEBROWSER_TEST_MCP_REQUEST_TIMEOUT: requestTimeout?.toString() ?? "",
		DCODEBROWSER_TEST_MCP_CLIENT_DEADLINE: clientDeadlineMs?.toString() ?? "",
	};
	let daemon: Awaited<ReturnType<typeof startDaemon>>;
	try {
		daemon = await startDaemon({
			directory,
			options: () => ({
				executable_path: executable,
				headless: true,
				env: childEnv,
			}),
		});
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	const { root, logFile: log, child } = daemon;

	async function stop() {
		const current = await serviceStatus(root);
		if (current.state === "running") {
			const result = await serviceRequest(
				current.service,
				"POST",
				"/api/service/stop",
				20_000,
			);
			if (result.status !== 200 || !(result.body as { ok?: boolean }).ok)
				throw new Error(`MCP test service stop failed (${result.status})`);
		}
	}
	async function close() {
		try {
			await stop();
			const code = await until(
				() => child.exitCode ?? child.signalCode,
				"MCP service exit",
			);
			if (code !== 0) throw new Error(`MCP service exit: ${code}`);
		} finally {
			try {
				await daemon.close();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}
	}

	function bridgeOptions(args: string[] = []) {
		return {
			command: process.execPath,
			args: [cli, "mcp", "--root", root, "--log", log, ...args],
			env: childEnv as Record<string, string>,
		};
	}

	async function connect(args: string[] = []) {
		const transport = new StdioClientTransport({
			...bridgeOptions(args),
			stderr: "inherit",
		});
		const client = new Client({ name: "mcp-test", version: "1.0.0" });
		try {
			await client.connect(transport);
			return { client, transport };
		} catch (error) {
			await transport.close();
			throw error;
		}
	}

	return {
		directory,
		root,
		log,
		stop,
		close,
		connect,
		bridgeOptions,
		newPids: daemon.newPids,
	};
}
