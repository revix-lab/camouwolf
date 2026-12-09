import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentStore } from "../src/environment-store.js";
import type { SavedIdentity } from "../src/utils.js";
import { DEFAULT_HOST } from "./launch-host.js";

const {
	publicIp: ip,
	geolocation: { region: country, timezone, longitude, latitude },
} = DEFAULT_HOST;
export const exit = { ip, country, timezone };
export const identity: SavedIdentity = {
	version: 1,
	os: "macos",
	display: null,
	window: null,
	fingerprint: {},
	locale: ["de-DE", "de"],
	timezone,
	geolocation: { longitude, latitude },
	humanizeSeed: 1,
	exit: { ...exit, checkedAt: "2026-01-01T00:00:00.000Z" },
	configDigest: { timezone: "original-digest" },
};

export async function isolatedStore() {
	const sandbox = await mkdtemp(
		join(tmpdir(), "dcodebrowser-environments-test-"),
	);
	const root = join(sandbox, "config");
	const trash = join(sandbox, "trash");
	await mkdir(trash);
	const store = new EnvironmentStore({ root, trash });
	const parent = join(root, "environments");
	const directory = (id: string) => join(parent, id);
	return {
		store,
		parent,
		directory,
		file: (id: string) => join(directory(id), "environment.json"),
		cleanup: () => rm(sandbox, { recursive: true, force: true }),
	};
}
