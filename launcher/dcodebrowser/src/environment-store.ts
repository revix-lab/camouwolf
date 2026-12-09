/**
 * Saved environments on disk: `environments/<id>/environment.json` and the
 * browser profile beside it in `environments/<id>/user-data/`, the owner's
 * alone. Written only through writeAtomic; deleted only into the Trash
 * (ci/tribal-rules.yml: environments-are-never-deleted-in-place).
 */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { userConfigDir } from "../../core/src/host.js";
import { type ProxyConfig, parseProxy } from "../../core/src/ip.js";
import { PRODUCT } from "./product.js";
import { FARBLING_TOKEN, type SavedIdentity } from "./utils.js";
import { isPlainObject } from "./values.js";

export interface Environment {
	version: 1;
	/** A random UUID, the directory's name. */
	id: string;
	/** For display only: renaming never moves the directory. */
	name: string;
	memo: string;
	createdAt: string;
	lastUsedAt: string | null;
	/** `false` is direct. The password is kept: the file is the owner's alone. */
	proxy: ProxyConfig | false;
	identity: SavedIdentity;
	/**
	 * Farble the canvas on the host's OS too (ci/tribal-rules.yml:
	 * no-readback-noise). A record saved before the switch existed has it off.
	 */
	canvasNoise: boolean;
	/**
	 * The environment's own farbling token, 128 random bits, made when the
	 * switch is first turned on and kept: every launch farbles the same way, as
	 * a real canvas is stable on one machine. It never leaves the store.
	 */
	canvasToken?: string;
}

/** An environment that could not be read, reported on its own. */
export interface UnreadableEnvironment {
	id: string;
	error: string;
}

/** The store's file operations the tests replace. */
export const storeDeps = { rename: fs.rename };

const ENVIRONMENT_FILE = "environment.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAGING =
	/^\.new-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class EnvironmentStore {
	readonly root: string;
	readonly trash: string;
	private readonly creating = new Set<string>();
	private interrupted?: Promise<UnreadableEnvironment[]>;

	/** `root` holds `environments/`; `trash` is where a deleted one goes. */
	constructor({
		root = userConfigDir(PRODUCT.name),
		trash = path.join(os.homedir(), ".Trash"),
	}: { root?: string; trash?: string } = {}) {
		this.root = root;
		this.trash = trash;
	}

	private get environments(): string {
		return path.join(this.root, "environments");
	}

	private dir(id: string): string {
		if (!UUID.test(id)) throw new Error("The name is not an environment id");
		return path.join(this.environments, id);
	}

	/**
	 * Every environment; one that cannot be read is listed apart, with why. The
	 * first list after the store is made also removes and reports creations a
	 * crash interrupted.
	 */
	async list(): Promise<{
		environments: Environment[];
		unreadable: UnreadableEnvironment[];
	}> {
		const environments: Environment[] = [];
		const first = !this.interrupted;
		this.interrupted ??= this.removeInterrupted();
		const unreadable = first ? [...(await this.interrupted)] : [];
		let ids: string[];
		try {
			ids = await fs.readdir(this.environments);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { environments, unreadable };
			throw error;
		}
		await ownersAlone(this.environments, "directory");
		for (const id of ids.sort()) {
			if (id.startsWith(".")) continue;
			try {
				environments.push(await this.read(id));
			} catch (error) {
				unreadable.push({ id, error: (error as Error).message });
			}
		}
		return { environments, unreadable };
	}

	/** Whether the store holds `id`, readable or not. */
	has(id: string): Promise<boolean> {
		return exists(this.dir(id));
	}

	async read(id: string): Promise<Environment> {
		const dir = this.dir(id);
		await ownersAlone(this.environments, "directory");
		await ownersAlone(dir, "directory");
		const file = path.join(dir, ENVIRONMENT_FILE);
		await ownersAlone(file, "file");
		let value: unknown;
		try {
			value = JSON.parse(await fs.readFile(file, "utf8"));
		} catch (error) {
			// V8 quotes the text it could not parse, which may hold the password.
			if (error instanceof SyntaxError)
				throw new Error(`${file} is not valid JSON`);
			throw error;
		}
		const environment = checkEnvironment(value, id);
		await profileOf(dir);
		return environment;
	}

	/**
	 * A new environment, with a new id and an empty profile. It is built in a
	 * hidden `.new-<id>` directory and renamed into place, so a failure leaves
	 * no environment; the staging directory is removed.
	 */
	async create(
		fields: Pick<
			Environment,
			"name" | "memo" | "proxy" | "identity" | "canvasNoise" | "canvasToken"
		>,
	): Promise<{ environment: Environment; warning?: string }> {
		const environment: Environment = {
			version: 1,
			id: randomUUID(),
			name: fields.name,
			memo: fields.memo,
			createdAt: new Date().toISOString(),
			lastUsedAt: null,
			proxy: fields.proxy,
			identity: fields.identity,
			canvasNoise: fields.canvasNoise,
			...(fields.canvasToken === undefined
				? {}
				: { canvasToken: fields.canvasToken }),
		};
		checkEnvironment(environment, environment.id);
		await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
		await ownDir(this.environments);
		const staging = path.join(this.environments, `.new-${environment.id}`);
		this.creating.add(staging);
		try {
			await fs.mkdir(staging, { mode: 0o700 });
			await fs.mkdir(path.join(staging, "user-data"), { mode: 0o700 });
			await writeAtomic(
				path.join(staging, ENVIRONMENT_FILE),
				environmentJson(environment),
			);
			await storeDeps.rename(staging, this.dir(environment.id));
		} catch (error) {
			// The staged file holds the password. One left behind by a failed
			// removal goes when the store is next opened.
			await this.removeStaging(staging).catch(() => undefined);
			throw error;
		} finally {
			this.creating.delete(staging);
		}
		// Renamed into place, the environment exists: a failed sync is a warning.
		try {
			await syncDirectory(this.environments);
			return { environment };
		} catch (error) {
			return {
				environment,
				warning: `The new environment may not survive a power loss: ${(error as Error).message}`,
			};
		}
	}

	/** Remove the staging directories of creations a crash interrupted, and report them. */
	private async removeInterrupted(): Promise<UnreadableEnvironment[]> {
		let names: string[];
		try {
			names = await fs.readdir(this.environments);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const removed: UnreadableEnvironment[] = [];
		for (const name of names.filter((name) => STAGING.test(name))) {
			const staging = path.join(this.environments, name);
			if (this.creating.has(staging)) continue;
			await this.removeStaging(staging);
			removed.push({
				id: name,
				error: "An interrupted creation was removed.",
			});
		}
		return removed;
	}

	/**
	 * Remove a creation's own unpublished directory, and nothing else: the one
	 * removal the store makes (ci/tribal-rules.yml:
	 * environments-are-never-deleted-in-place).
	 */
	private async removeStaging(staging: string): Promise<void> {
		if (
			path.dirname(staging) !== this.environments ||
			!STAGING.test(path.basename(staging))
		)
			throw new Error(`${staging} is not a creation's staging directory`);
		await fs.rm(staging, { recursive: true, force: true });
	}

	/** Replace an environment's file; its id names the directory. */
	async write(environment: Environment): Promise<void> {
		checkEnvironment(environment, environment.id);
		const dir = this.dir(environment.id);
		await ownersAlone(dir, "directory");
		await writeAtomic(
			path.join(dir, ENVIRONMENT_FILE),
			environmentJson(environment),
		);
	}

	/** Where the environment's profile is, unchecked: for its SingletonLock. */
	profilePath(id: string): string {
		return path.join(this.dir(id), "user-data");
	}

	/** The environment's browser profile: its own directory, the owner's alone. */
	userDataDir(id: string): Promise<string> {
		return profileOf(this.dir(id));
	}

	/**
	 * Move the environment into the Trash as `<name>-<id>`, numbered when that
	 * is taken, and return where it went. A failed move deletes nothing.
	 */
	async moveToTrash(id: string, name: string): Promise<string> {
		const dir = this.dir(id);
		await fs.lstat(dir);
		// A file name holds no `/` or `:`, and a leading dot would hide it.
		const base = `${name
			.replace(/[/:\0]/g, "-")
			.replace(/^\.+/, "")
			.slice(0, 120)}-${id}`;
		for (let n = 1; ; n++) {
			const target = path.join(this.trash, n === 1 ? base : `${base} ${n}`);
			if (await exists(target)) continue;
			try {
				await storeDeps.rename(dir, target);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? "";
				throw new Error(
					`Could not move environment ${id} to the Trash (${code}); nothing was deleted.`,
				);
			}
			return target;
		}
	}
}

/**
 * The only writer of an environment's files and of the service's state: a new
 * 0600 file beside the target, synced, renamed over it, and the directory
 * synced, so a crash leaves the old file or the new one, never a part.
 */
export async function writeAtomic(file: string, text: string): Promise<void> {
	const dir = path.dirname(file);
	const temp = path.join(dir, `.${path.basename(file)}.${randomUUID()}`);
	const handle = await fs.open(temp, "wx", 0o600);
	try {
		try {
			await handle.writeFile(text);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await storeDeps.rename(temp, file);
	} catch (error) {
		await fs.unlink(temp).catch(() => undefined);
		throw error;
	}
	await syncDirectory(dir);
}

async function syncDirectory(dir: string): Promise<void> {
	const directory = await fs.open(dir, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

/**
 * The environment's `user-data/`, made at creation: a real directory, never
 * a link to another profile, the owner's alone. A missing one is not made
 * again, which would launch the identity with an empty profile.
 */
async function profileOf(dir: string): Promise<string> {
	const profile = path.join(dir, "user-data");
	let stat: Stats;
	try {
		stat = await fs.lstat(profile);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`${profile} is missing`);
		throw error;
	}
	if (!stat.isDirectory())
		throw new Error(`${profile} is not a directory of its own`);
	await ownersAlone(profile, "directory");
	return profile;
}

function environmentJson(environment: Environment): string {
	return `${JSON.stringify(environment, null, 2)}\n`;
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Create `dir` for the owner alone, or refuse one others can read. */
async function ownDir(dir: string): Promise<void> {
	try {
		await fs.mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	await ownersAlone(dir, "directory");
}

async function ownersAlone(
	file: string,
	kind: "file" | "directory",
): Promise<void> {
	if ((await fs.stat(file)).mode & 0o077) {
		const mode = kind === "file" ? "600" : "700";
		throw new Error(
			`${file} can be read by other users. \`chmod ${mode} ${file}\` makes it the owner's alone.`,
		);
	}
}

/** `value` as an environment, or an error naming the field that is wrong, never its value. */
function checkEnvironment(value: unknown, id: string): Environment {
	// The id travels beside the error, never in it.
	const invalid = (field: string) =>
		new Error(`The record's ${field} is missing or invalid`);
	if (!isPlainObject(value)) throw invalid("the record");
	if (value.version !== 1) throw invalid("version");
	if (value.id !== id) throw invalid("id");
	for (const field of ["name", "memo", "createdAt"])
		if (typeof value[field] !== "string") throw invalid(field);
	if (value.lastUsedAt !== null && typeof value.lastUsedAt !== "string")
		throw invalid("lastUsedAt");
	// Absent only: saved before the switch existed. `null` is no boolean.
	if (!("canvasNoise" in value)) value.canvasNoise = false;
	if (typeof value.canvasNoise !== "boolean") throw invalid("canvasNoise");
	if (
		value.canvasToken === undefined
			? value.canvasNoise
			: typeof value.canvasToken !== "string" ||
				!FARBLING_TOKEN.test(value.canvasToken)
	)
		throw invalid("canvasToken");
	if (value.proxy !== false) {
		if (!isPlainObject(value.proxy)) throw invalid("proxy");
		try {
			parseProxy(value.proxy as ProxyConfig);
		} catch {
			throw invalid("proxy");
		}
	}
	const identity = value.identity;
	if (!isPlainObject(identity) || identity.version !== 1)
		throw invalid("identity");
	const strings = (object: unknown, fields: string[]) =>
		isPlainObject(object) &&
		fields.every((field) => typeof object[field] === "string");
	const checks: [string, boolean][] = [
		["os", typeof identity.os === "string"],
		["fingerprint", isPlainObject(identity.fingerprint)],
		[
			"locale",
			Array.isArray(identity.locale) &&
				identity.locale.length > 0 &&
				identity.locale.every((tag: unknown) => typeof tag === "string"),
		],
		["timezone", typeof identity.timezone === "string"],
		["geolocation", isPlainObject(identity.geolocation)],
		["humanizeSeed", Number.isInteger(identity.humanizeSeed)],
		[
			"exit",
			strings(identity.exit, ["ip", "country", "timezone", "checkedAt"]),
		],
		[
			"window",
			identity.window === null ||
				(Array.isArray(identity.window) &&
					identity.window.length === 2 &&
					identity.window.every(Number.isInteger)),
		],
		[
			"display",
			identity.display === null ||
				(isPlainObject(identity.display) &&
					Number.isInteger(identity.display.width) &&
					Number.isInteger(identity.display.height)),
		],
		[
			"configDigest",
			strings(identity.configDigest, Object.keys(identity.configDigest ?? {})),
		],
	];
	for (const [field, ok] of checks) if (!ok) throw invalid(`identity.${field}`);
	return value as unknown as Environment;
}
