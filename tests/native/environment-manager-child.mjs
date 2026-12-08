import { Camouwolf } from "camouwolf";
import { EnvironmentManager } from "camouwolf/camouwolf/environment-manager.js";
import { EnvironmentStore } from "camouwolf/camouwolf/environment-store.js";
import { utilsDeps } from "camouwolf/camouwolf/utils.js";
import { Geolocation, Locale } from "camouwolf/locales.js";

const [root, trash, id] = process.argv.slice(2);
const marker = process.env.CAMOUWOLF_TEST_MARKER;
const executable = process.env.CAMOUWOLF_EXECUTABLE_PATH;
if (!root || !trash || !id || !marker || !executable || !process.send)
	throw new Error(
		"Expected an isolated environment fixture, executable, and IPC channel",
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
	launch: (options) =>
		Camouwolf({
			...options,
			executable_path: executable,
			exclude_addons: ["UBO"],
			args: [marker],
			env: { ...process.env },
		}),
});
const result = await manager.launch(id);
process.send(result);
