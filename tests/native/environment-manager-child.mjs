import { Camouwolf } from "camouwolf";
import { EnvironmentManager } from "camouwolf/camouwolf/environment-manager.js";
import { EnvironmentStore } from "camouwolf/camouwolf/environment-store.js";
import { utilsDeps } from "camouwolf/camouwolf/utils.js";
import { Geolocation, Locale } from "camouwolf/locales.js";

const [root, trash, id] = process.argv.slice(2);
const launchOptions = JSON.parse(
	process.env.CAMOUWOLF_TEST_LAUNCH_OPTIONS ?? "null",
);
if (!root || !trash || !id || !launchOptions?.executable_path || !process.send)
	throw new Error(
		"Expected isolated environment files, framework launch options, and IPC",
	);
const store = new EnvironmentStore({ root, trash });
const { identity } = await store.read(id);
const { longitude, latitude, accuracy } = identity.geolocation;
const place = new Geolocation(
	new Locale(identity.locale[0].split("-")[0], identity.exit.country),
	longitude,
	latitude,
	identity.timezone,
	accuracy,
);
Object.assign(utilsDeps, {
	freshPublicIp: async () => identity.exit.ip,
	getGeolocation: async () => place,
	geoipAllowed: () => undefined,
	publicIpv6: async () => null,
});

const manager = new EnvironmentManager({
	store,
	executable_path: launchOptions.executable_path,
	launch: (options) =>
		Camouwolf({ ...launchOptions, ...options, env: { ...process.env } }),
});
const result = await manager.launch(id);
process.send(result);
