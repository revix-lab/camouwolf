import { Camouwolf } from "camouwolf";
import { runService } from "camouwolf/camouwolf/service-cli.js";
import { utilsDeps } from "camouwolf/camouwolf/utils.js";
import { Geolocation, Locale } from "camouwolf/locales.js";

const [root, trash, logFile] = process.argv.slice(2);
const launchOptions = JSON.parse(
	process.env.CAMOUWOLF_TEST_LAUNCH_OPTIONS ?? "null",
);
if (!root || !trash || !logFile || !launchOptions?.executable_path)
	throw new Error(
		"Expected isolated service files and browser fixture options",
	);

const geo = new Geolocation(
	new Locale("fr", "FR", "Latn"),
	2.35,
	48.85,
	"Europe/Paris",
);
Object.assign(utilsDeps, {
	freshPublicIp: async () => "203.0.113.7",
	getGeolocation: async () => geo,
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

process.exitCode = await runService({
	...launchOptions,
	root,
	trash,
	logFile,
	launch: async (options) => {
		const context = await Camouwolf({
			...launchOptions,
			...options,
			env: { ...process.env },
		});
		try {
			const pageUrl = process.env.CAMOUWOLF_TEST_SERVICE_PAGE;
			if (pageUrl) await (await context.newPage()).goto(pageUrl);
			return context;
		} catch (error) {
			await context.close();
			throw error;
		}
	},
});
