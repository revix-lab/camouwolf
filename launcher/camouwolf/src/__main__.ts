import { createInterface } from "node:readline/promises";
import { Command } from "commander";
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
	.description("Print the executable selected by CAMOUWOLF_EXECUTABLE_PATH")
	.action(() =>
		console.log(launchPath(process.env.CAMOUWOLF_EXECUTABLE_PATH?.trim())),
	);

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

program
	.command("version")
	.description(
		"Print the launcher version and the local browser's version when configured",
	)
	.action(() => {
		console.log(`Launcher ${LIBRARY_VERSION}`);
		const configured = process.env.CAMOUWOLF_EXECUTABLE_PATH?.trim();
		if (configured)
			console.log(`Chromium ${resolveVersion(launchPath(configured))}`);
	});

program
	.command("test")
	.description("Open a page with the local browser")
	.argument("[url]", "Page to open")
	.option("--executable-path <path>", "Path to the Camouwolf app or executable")
	.option("--visible", "Show the browser and open Playwright Inspector")
	.action(async (url, { executablePath, visible }) => {
		const { Camouwolf } = await import("./sync_api.js");
		const browser = await Camouwolf({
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

program.command("mcp").description("Serve browser tools over MCP stdio");

try {
	await program.parseAsync();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
