/**
 * The MCP server as a command: serve(argv, options) runs the stdio server
 * for one launcher. main.ts runs it for any launcher module named on the
 * command line; dcodebrowser's own `dcodebrowser mcp` is a bridge to its service,
 * which takes the same arguments (mcpArguments, serverOptions).
 */
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { Secrets, UrlPattern } from "./secrets.js";
import { createServer, loadLauncher, type ServerOptions } from "./server.js";

export interface ServeOptions {
	/**
	 * The launcher module to drive (a specifier or file URL). Without it the
	 * first positional argument names it.
	 */
	launcher?: string;
	/** The command as the user typed it, for the usage line. */
	program?: string;
}

/** The arguments every MCP command takes, as parseArgs options. */
export const MCP_OPTIONS = {
	secrets: { type: "string" },
	"allowed-domains": { type: "string" },
	profile: { type: "string" },
	uploads: { type: "string" },
} as const;

export const MCP_FLAGS =
	"[--secrets <file>] [--allowed-domains <pattern,...>] [--profile <dir>] [--uploads <dir>]";

export const MCP_FLAGS_HELP =
	"  --allowed-domains   pages tools may open, read and act on. This is not a network firewall. Pages can still load resources from elsewhere.\n" +
	"  --profile   your own browser profile, which session_open { profile: true } runs a copy of\n" +
	"  --uploads   the one directory upload_file may attach files from";

/** The arguments, with every path absolute: what a server is configured from. */
export interface McpArguments {
	secrets?: string;
	allowedDomains?: string[];
	profile?: string;
	uploads?: string;
}

/** parseArgs values for MCP_OPTIONS as McpArguments, paths resolved against the cwd. */
export function mcpArguments(values: {
	secrets?: string;
	"allowed-domains"?: string;
	profile?: string;
	uploads?: string;
}): McpArguments {
	const absolute = (file?: string) => (file ? path.resolve(file) : undefined);
	return {
		secrets: absolute(values.secrets),
		allowedDomains: values["allowed-domains"]
			?.split(",")
			.map((pattern) => pattern.trim())
			.filter(Boolean),
		profile: absolute(values.profile),
		uploads: absolute(values.uploads),
	};
}

/**
 * The server options the arguments name, checked before anything launches:
 * the secrets file read, the directories there. Throws a message for the
 * person, which never quotes a secret.
 */
export async function serverOptions(
	args: McpArguments,
): Promise<ServerOptions> {
	for (const [flag, dir] of [
		["--profile", args.profile],
		["--uploads", args.uploads],
	] as const)
		if (dir && !(await fs.promises.stat(dir).catch(() => null))?.isDirectory())
			throw new Error(`${flag} ${dir} is not a directory.`);
	// Parsed here, so a bad pattern is refused before a server is made.
	for (const pattern of args.allowedDomains ?? []) new UrlPattern(pattern);
	return {
		secrets: args.secrets ? await Secrets.load(args.secrets) : undefined,
		allowedDomains: args.allowedDomains,
		profile: args.profile,
		uploads: args.uploads,
	};
}

/**
 * Take stdout for the protocol: everything else written to it goes to stderr.
 * Call it before a launcher is imported, since importing one can print.
 */
export function takeStdout(): Writable {
	const protocolWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = process.stderr.write.bind(
		process.stderr,
	) as typeof process.stdout.write;
	return new Writable({
		write: (chunk, encoding, done) => void protocolWrite(chunk, encoding, done),
	});
}

/**
 * Serve a launcher's browser over MCP on stdio until the client goes away.
 * Bad arguments print the usage and exit 2. Call it before the launcher is
 * imported anywhere: launchers print as they load, and stdout is the protocol.
 */
export async function serve(
	argv: string[],
	options: ServeOptions = {},
): Promise<void> {
	const protocolStream = takeStdout();
	const program = options.program ?? "camoucore-mcp";
	const USAGE =
		(options.launcher
			? `usage: ${program} ${MCP_FLAGS}\n`
			: `usage: ${program} <launcher> ${MCP_FLAGS}\n` +
				"  <launcher>  the launcher module to drive: dcodebrowser or a local module implementing its launcher interface\n") +
		MCP_FLAGS_HELP;
	let parsed: ReturnType<typeof parse>;
	function parse() {
		return parseArgs({
			args: argv,
			allowPositionals: true,
			options: MCP_OPTIONS,
		});
	}
	try {
		parsed = parse();
	} catch (error) {
		console.error(`${(error as Error).message}\n${USAGE}`);
		process.exit(2);
	}
	const positionals = options.launcher
		? [options.launcher, ...parsed.positionals]
		: parsed.positionals;
	const [specifier] = positionals;
	if (!specifier || positionals.length > 1) {
		console.error(USAGE);
		process.exit(2);
	}
	// Checked before anything launches, so a bad argument stops the server at start.
	let configured: ServerOptions;
	try {
		configured = await serverOptions(mcpArguments(parsed.values));
	} catch (error) {
		console.error((error as Error).message);
		process.exit(2);
	}

	const { launcher, browserType } = await loadLauncher(specifier);
	const { server, closeAll } = createServer(launcher, browserType, configured);

	/** A client going away must not leave its browsers running. */
	let shuttingDown = false;
	async function shutdown(): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		await closeAll();
		process.exit(0);
	}
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	process.stdin.on("close", shutdown);

	await server.connect(new StdioServerTransport(process.stdin, protocolStream));
}
