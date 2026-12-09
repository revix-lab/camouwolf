#!/usr/bin/env node
/**
 * The `dcodebrowser` command, the bin of the browser repository's `dcodebrowser` package
 * (RELEASING.md, "The wrapper packages"). `dcodebrowser mcp ...` is an agent's MCP
 * server, bridged to the service; everything else is the CLI in __main__.ts.
 */
// First: fail with the Node.js floor before any module needs it.
import "./node-floor.js";

if (process.argv[2] === "mcp") {
	// Imported only here, and before the launcher: the bridge takes stdout for
	// the protocol before anything the launcher loads can print to it.
	const { bridge } = await import("./mcp-bridge.js");
	await bridge(process.argv.slice(3));
} else {
	await import("./__main__.js");
}
