import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DCodeBrowser } from "dcodebrowser";
import { addonsDeps } from "dcodebrowser/dcodebrowser/addons.js";
import { EnvironmentManager } from "dcodebrowser/dcodebrowser/environment-manager.js";
import { runService } from "dcodebrowser/dcodebrowser/service-cli.js";
import { utilsDeps } from "dcodebrowser/dcodebrowser/utils.js";
import { Geolocation, Locale } from "dcodebrowser/locales.js";
import { MACOS_RECORD } from "../../launcher/dcodebrowser/tests/macOS-record.mjs";

const [root, trash, logFile] = process.argv.slice(2);
const launchOptions = JSON.parse(
	process.env.DCODEBROWSER_TEST_LAUNCH_OPTIONS ?? "null",
);
if (!root || !trash || !logFile || !launchOptions?.executable_path)
	throw new Error(
		"Expected isolated service files and browser fixture options",
	);

const control = process.env.DCODEBROWSER_TEST_MCP_CONTROL;
if (control) {
	const createServer = http.createServer;
	http.createServer = (options, listener) => {
		const timeout = process.env.DCODEBROWSER_TEST_MCP_REQUEST_TIMEOUT;
		const server = createServer(
			timeout
				? {
						requestTimeout: Number(timeout),
						connectionsCheckingInterval: 50,
						...options,
					}
				: options,
			listener,
		);
		server.on("request", (request, response) => {
			if (request.url === "/mcp")
				response.once("close", () => {
					if (existsSync(join(control, "gate-launch")))
						appendFileSync(join(control, "bridge-closed"), "");
				});
		});
		return server;
	};
	syncBuiltinESMExports();
	utilsDeps.hostCpu = () => ({
		cpuCount: existsSync(join(control, "cpu-drift")) ? 4 : 8,
	});
	addonsDeps.addonsDir = join(control, "addons");
	utilsDeps.ensureModel = async () => {};
	utilsDeps.hostGpu = async () => null;
	utilsDeps.generateFingerprint = () => structuredClone(MACOS_RECORD);
	const stopAll = EnvironmentManager.prototype.stopAll;
	EnvironmentManager.prototype.stopAll = function () {
		appendFileSync(join(control, "shutdown-order"), "manager\n");
		return stopAll.call(this);
	};
}
const geo = new Geolocation(
	new Locale("fr", "FR", "Latn"),
	2.35,
	48.85,
	"Europe/Paris",
);
Object.assign(utilsDeps, {
	freshPublicIp: async () => "203.0.113.7",
	getGeolocation: async () =>
		control && existsSync(join(control, "moved"))
			? new Geolocation(
					new Locale("en", "US", "Latn"),
					-73.98,
					40.75,
					"America/New_York",
				)
			: geo,
	geoipAllowed: () => undefined,
	publicIpv6: async () => null,
});
let seed = 4;
Math.random = () => {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return seed / 2 ** 32;
};
globalThis.fetch = async () => {
	throw new Error(
		"Install the cached fpgen model before running native service tests",
	);
};

const deadline = process.env.DCODEBROWSER_TEST_MCP_CLIENT_DEADLINE;
process.exitCode = await runService({
	...(deadline ? { clientDeadlineMs: Number(deadline) } : {}),
	...launchOptions,
	root,
	trash,
	logFile,
	launch: async (options) => {
		if (control && existsSync(join(control, "gate-launch"))) {
			writeFileSync(join(control, "launch-entered"), "");
			const deadline = performance.now() + 10000;
			while (!existsSync(join(control, "release-launch"))) {
				if (performance.now() >= deadline)
					throw new Error("Timed out waiting for launch gate");
				await sleep(20);
			}
		}
		const context = await DCodeBrowser({
			...launchOptions,
			...options,
			env: { ...process.env },
		});
		try {
			if (control && existsSync(join(control, "gate-launch")))
				appendFileSync(join(control, "shutdown-order"), "launch\n");
			const pageUrl = process.env.DCODEBROWSER_TEST_SERVICE_PAGE;
			if (pageUrl) await (await context.newPage()).goto(pageUrl);
			return context;
		} catch (error) {
			await context.close();
			throw error;
		}
	},
});
