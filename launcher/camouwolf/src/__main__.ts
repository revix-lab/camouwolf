import { Command } from "commander";
import { ensureModel } from "fpgen-js";
import {
	allowGeoip,
	downloadMmdb,
	loadGeoipRepos,
	saveGeoipConfig,
	warnIfDeprecated,
} from "../../core/src/geolocation.js";
import { writeUserDefaults } from "../../core/src/settings.js";
import { LIBRARY_VERSION } from "./__version__.js";
import { fetchDefaultAddons } from "./addons.js";
import { launchPath } from "./local-browser.js";
import { DEFAULTS_FILE } from "./paths.js";
import { PRODUCT } from "./product.js";
import { launchServer } from "./server.js";

const program = new Command("camouwolf").version(LIBRARY_VERSION);

program
	.command("fetch")
	.description("Download the fpgen model, GeoIP databases and default addons")
	.action(async () => {
		await ensureModel();
		if (allowGeoip()) await downloadMmdb();
		await fetchDefaultAddons();
	});

program
	.command("geoip")
	.description("List GeoIP sources or choose the default by name")
	.argument("[source]", "Name of a configured GeoIP source")
	.action((name?: string) => {
		const [sources] = loadGeoipRepos();
		if (!name) {
			for (const source of sources) console.log(source.name);
			return;
		}
		const source = sources.find((repo) => repo.name === name);
		if (!source) throw new Error(`Unknown GeoIP source: ${name}`);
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
	.description("Print the executable selected by CAMOUWOLF_EXECUTABLE_PATH")
	.action(() => console.log(launchPath(process.env.CAMOUWOLF_EXECUTABLE_PATH)));

program
	.command("server")
	.description("Launch a Playwright server")
	.option("--executable-path <path>", "Path to the Camouwolf app or executable")
	.action(async ({ executablePath }) => {
		const server = await launchServer({ executable_path: executablePath });
		console.log(server.wsEndpoint());
		const close = () => void server.close();
		process.once("SIGINT", close);
		process.once("SIGTERM", close);
	});

program.command("mcp").description("Serve browser tools over MCP stdio");

try {
	await program.parseAsync();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
