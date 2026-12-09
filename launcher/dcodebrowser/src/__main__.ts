import { createInterface } from "node:readline/promises";
import { Command, Option } from "commander";
import { ensureModel } from "fpgen-js";
import {
	allowGeoip,
	downloadMmdb,
	getGeoipConfigByName,
	loadGeoipConfig,
	loadGeoipRepos,
	saveGeoipConfig,
	warnIfDeprecated,
} from "../../core/src/geolocation.js";
import { writeUserDefaults } from "../../core/src/settings.js";
import { LIBRARY_VERSION } from "./__version__.js";
import { fetchDefaultAddons } from "./addons.js";
import { launchPath, resolveVersion } from "./local-browser.js";
import { DEFAULTS_FILE } from "./paths.js";
import { PRODUCT } from "./product.js";
import { launchServer } from "./server.js";

const program = new Command("dcodebrowser").version(LIBRARY_VERSION);

program
	.command("fetch")
	.description("Download the fpgen model, GeoIP databases and default addons")
	.action(async () => {
		await ensureModel();
		if (allowGeoip()) await downloadMmdb();
		await fetchDefaultAddons();
	});

program
	.command("set")
	.description("Choose the GeoIP source")
	.requiredOption(
		"--geoip [source]",
		"Choose a source by name or from the list",
	)
	.action(async ({ geoip }) => {
		let source;
		if (typeof geoip === "string") {
			source = getGeoipConfigByName(geoip);
		} else {
			const [sources] = loadGeoipRepos();
			let current: string | undefined;
			try {
				current = loadGeoipConfig().name;
			} catch (error) {
				// An invalid previous selection must not prevent choosing its replacement.
				console.error(error instanceof Error ? error.message : String(error));
			}
			sources.forEach((repo, i) =>
				console.log(
					`${i + 1}) ${repo.name}${repo.name === current ? " [active]" : ""}`,
				),
			);
			if (!process.stdin.isTTY) return;
			const prompt = createInterface({
				input: process.stdin,
				output: process.stdout,
			});
			try {
				const answer = (
					await prompt.question("GeoIP source number (Enter to cancel): ")
				).trim();
				if (!answer) return;
				source = sources[Number(answer) - 1];
			} finally {
				prompt.close();
			}
		}
		if (!source) throw new Error("Unknown GeoIP source");
		saveGeoipConfig(source, true);
		warnIfDeprecated(source);
	});

program
	.command("defaults")
	.description(
		"Copy the launch defaults to your own defaults file and print its path",
	)
	.action(() => console.log(writeUserDefaults(PRODUCT, DEFAULTS_FILE)));

program
	.command("path")
	.description("Print the executable selected by DCODEBROWSER_EXECUTABLE_PATH")
	.action(() =>
		console.log(launchPath(process.env.DCODEBROWSER_EXECUTABLE_PATH?.trim())),
	);

program
	.command("server")
	.description("Launch a Playwright server")
	.option(
		"--executable-path <path>",
		"Path to the DCodeBrowser app or executable",
	)
	.action(async ({ executablePath }) => {
		const server = await launchServer({ executable_path: executablePath });
		console.log(server.wsEndpoint());
		const close = () => void server.close();
		process.once("SIGINT", close);
		process.once("SIGTERM", close);
	});

program
	.command("version")
	.description(
		"Print the launcher version and the local browser's version when configured",
	)
	.action(() => {
		console.log(`Launcher ${LIBRARY_VERSION}`);
		const configured = process.env.DCODEBROWSER_EXECUTABLE_PATH?.trim();
		if (configured)
			console.log(`Chromium ${resolveVersion(launchPath(configured))}`);
	});

program
	.command("test")
	.description("Open a page with the local browser")
	.argument("[url]", "Page to open")
	.option(
		"--executable-path <path>",
		"Path to the DCodeBrowser app or executable",
	)
	.option("--visible", "Show the browser and open Playwright Inspector")
	.action(async (url, { executablePath, visible }) => {
		const { DCodeBrowser } = await import("./sync_api.js");
		const browser = await DCodeBrowser({
			executable_path: executablePath,
			headless: !visible,
		});
		try {
			const page = await browser.newPage();
			if (url) await page.goto(url);
			if (visible) await page.pause();
			else console.log(await page.title());
		} finally {
			await browser.close();
		}
	});

/** `--root` and `--log`, so a store other than the default can be served. */
function serviceCommand(parent: Command, name: string): Command {
	return parent
		.command(name)
		.option("--root <dir>", "The environment store's directory")
		.option("--log <file>", "The service's log file");
}

async function serviceModule() {
	return import("./service-cli.js");
}

serviceCommand(program, "ui")
	.description("Open the environment manager, starting its service if needed")
	.action(async ({ root, log }) => {
		const { openUi } = await serviceModule();
		const port = await openUi({ root, logFile: log });
		console.log(`Opened the environment manager on port ${port}.`);
	});

const service = program
	.command("service")
	.description("The background service that runs saved environments");

serviceCommand(service, "start")
	.description("Start the service in the background")
	.action(async ({ root, log }) => {
		const { ensureService } = await serviceModule();
		const { port } = await ensureService({ root, logFile: log });
		console.log(`The service is running on port ${port}.`);
	});

serviceCommand(service, "stop")
	.description("Stop every environment, then the service")
	.action(async ({ root }) => {
		const { stopService } = await serviceModule();
		const outcome = await stopService({ root });
		if (!outcome) console.log("The service is not running.");
		else if (outcome.ok) console.log("The service has stopped.");
		else {
			if (outcome.failed.length)
				console.error(
					`The service has stopped, but environments ${outcome.failed.join(", ")} did not: their browsers may still run.`,
				);
			else if (!outcome.filesLeft.length)
				console.error(
					"The service has stopped, but stopping its environments failed; its log has why.",
				);
			if (outcome.filesLeft.length)
				console.error(
					`The service could not remove ${outcome.filesLeft.join(" and ")}; its log has why.`,
				);
			process.exitCode = 1;
		}
	});

serviceCommand(service, "status")
	.description("Whether the service runs, its port and running environments")
	.action(async ({ root }) => {
		const { serviceStatus } = await serviceModule();
		const status = await serviceStatus(root);
		console.log(
			status.state === "running"
				? `Running on port ${status.service.port} (pid ${status.health.pid}), ${status.health.environments} environment(s) running.`
				: status.state === "unresponsive"
					? `A service holds the lock but does not answer${status.pid ? ` (pid ${status.pid})` : ""}: it is stopping, or stuck.`
					: "The service is not running.",
		);
	});

serviceCommand(service, "run")
	.description("Run the service in this process")
	// Set by the client that starts the service, which holds its IPC channel.
	.addOption(new Option("--client").hideHelp())
	.action(async ({ root, log, client }) => {
		const { DEFAULT_LOG, runService } = await serviceModule();
		process.exit(
			await runService({ root, logFile: log ?? DEFAULT_LOG, client }),
		);
	});

program.command("mcp").description("Serve browser tools over MCP stdio");

try {
	await program.parseAsync();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
