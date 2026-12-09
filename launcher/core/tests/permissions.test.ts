import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { AGENT_DENIED, CHROMIUM_PERMISSIONS } from "../src/mcp/server.js";

it("keeps the permission table aligned with installed Playwright Chromium", () => {
	const require = createRequire(import.meta.url);
	const directory = dirname(require.resolve("playwright-core/package.json"));
	const bundle = readFileSync(join(directory, "lib", "coreBundle.js"), "utf8");
	const chromium =
		/\bCRBrowserContext = class extends BrowserContext \{([\s\S]*?)\basync doClearPermissions\(/.exec(
			bundle,
		)?.[1];
	const entries =
		/\bconst webPermissionToProtocol\s*=\s*(?:\/\*[^*]*\*\/\s*)?new Map\(\[([\s\S]*?)\]\);/.exec(
			chromium ?? "",
		)?.[1];
	if (!entries)
		throw new Error(
			"Could not locate Playwright's Chromium webPermissionToProtocol map",
		);
	const names = [...entries.matchAll(/^\s*\[\s*"([^"]+)"\s*,/gm)].map(
		([, name]) => name,
	);
	expect(Object.keys(CHROMIUM_PERMISSIONS).sort()).toEqual(names.sort());
});

it("expands Chromium's MIDI and network descriptors and excludes only camera and microphone", () => {
	expect(AGENT_DENIED).toEqual(["camera", "microphone"]);
	expect(CHROMIUM_PERMISSIONS["midi-sysex"]).toEqual([
		{ name: "midi", sysex: true },
	]);
	expect(CHROMIUM_PERMISSIONS["local-network-access"]).toEqual([
		{ name: "local-network-access" },
		{ name: "local-network" },
		{ name: "loopback-network" },
	]);
});
