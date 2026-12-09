/**
 * `dcodebrowser mcp`: an agent's MCP server, as a bridge to the service. It
 * ensures the service runs, then carries MCP between its stdin and stdout and
 * one held-open `POST /mcp` (docs/SERVICE.md, "Agent access").
 */
import http from "node:http";
import { parseArgs } from "node:util";
import {
	MCP_FLAGS,
	MCP_FLAGS_HELP,
	MCP_OPTIONS,
	mcpArguments,
	takeStdout,
} from "../../core/src/mcp/cli.js";

// How long the service has to answer the exchange; after, it is the stream.
const ANSWER_MS = 10_000;
const ERROR_LIMIT = 64 * 1024;

const USAGE =
	`usage: dcodebrowser mcp ${MCP_FLAGS} [--root <dir>] [--log <file>]\n` +
	`${MCP_FLAGS_HELP}\n` +
	"  --root   the environment store whose service to use\n" +
	"  --log   the service's log file";

/** Bridge until stdin ends (exit 0) or the service ends the connection (exit 1). */
export async function bridge(argv: string[]): Promise<void> {
	const protocol = takeStdout();
	let values: ReturnType<typeof parse>["values"];
	function parse() {
		return parseArgs({
			args: argv,
			options: {
				...MCP_OPTIONS,
				root: { type: "string" },
				log: { type: "string" },
			},
		});
	}
	try {
		({ values } = parse());
	} catch (error) {
		console.error(`${(error as Error).message}\n${USAGE}`);
		process.exit(2);
	}
	// After stdout is taken: these load the launcher, which can print.
	const { debugRefusal, ensureService } = await import("./service-cli.js");
	const { TOKEN_HEADER } = await import("./service-client.js");
	const { MCP_HEADER_LIMIT } = await import("./service.js");
	const fail = (message: string, code = 1): never => {
		console.error(`dcodebrowser mcp: ${message}`);
		process.exit(code);
	};
	// Before stdin is read or a service started.
	const debugging = debugRefusal("dcodebrowser mcp");
	if (debugging) fail(debugging, 2);
	const header = Buffer.from(JSON.stringify(mcpArguments(values))).toString(
		"base64url",
	);
	if (header.length > MCP_HEADER_LIMIT)
		fail(
			`the arguments are ${header.length} bytes encoded, over the service's ${MCP_HEADER_LIMIT}; name fewer allowed domains.`,
			2,
		);
	let service: Awaited<ReturnType<typeof ensureService>>;
	try {
		service = await ensureService({ root: values.root, logFile: values.log });
	} catch (error) {
		return fail((error as Error).message);
	}
	const request = http.request({
		host: "127.0.0.1",
		port: service.port,
		method: "POST",
		path: "/mcp",
		// Straight to the service: no proxy from the environment.
		agent: false,
		headers: {
			[TOKEN_HEADER]: service.token,
			"X-DCodeBrowser-Mcp": header,
			"Content-Type": "application/x-ndjson",
		},
	});
	const answer = setTimeout(
		() => request.destroy(new Error("the service did not answer")),
		ANSWER_MS,
	);
	// Once the service has answered, its answer decides how this ends: a
	// refusal closes the socket, which can fail the request's upload of stdin
	// before the refusal has been read. Success is the 200, then stdin's end.
	let answered = false;
	let inputEnded = false;
	const lost = () =>
		fail(
			"the service closed this connection, as when it stops; run dcodebrowser mcp again.",
		);
	request.on("error", (error) => {
		if (!answered) fail(`lost the service: ${error.message}.`);
	});
	request.on("response", (response) => {
		clearTimeout(answer);
		answered = true;
		if (response.statusCode !== 200) {
			process.stdin.unpipe(request);
			let text = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				if (text.length < ERROR_LIMIT) text += chunk;
			});
			const refused = () => {
				let message = `the service refused (HTTP ${response.statusCode}).`;
				try {
					message = JSON.parse(text).error.message;
				} catch {}
				fail(message, response.statusCode === 400 ? 2 : 1);
			};
			response.on("end", refused);
			response.on("error", refused);
			return;
		}
		response.on("aborted", lost);
		response.on("error", lost);
		response.pipe(protocol);
		// Exits once the last message is written out.
		protocol.on("finish", () => (inputEnded ? process.exit(0) : lost()));
	});
	request.flushHeaders();
	process.stdin.once("end", () => {
		inputEnded = true;
	});
	process.stdin.pipe(request);
}
