import { randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	rmdir,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Environment, storeDeps } from "../src/environment-store.js";
import { identity, isolatedStore } from "./environment-fixture.js";

let fixture: Awaited<ReturnType<typeof isolatedStore>>;

beforeEach(async () => {
	fixture = await isolatedStore();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await fixture.cleanup();
});

async function create(name = "Example") {
	const { environment } = await fixture.store.create({
		name,
		memo: "",
		proxy: false,
		identity,
		canvasNoise: false,
	});
	return environment;
}

it("reads legacy canvas records with the switch off", async () => {
	const environment = await create();
	const legacy = { ...environment };
	Reflect.deleteProperty(legacy, "canvasNoise");
	await writeFile(fixture.file(environment.id), JSON.stringify(legacy));
	expect(await fixture.store.read(environment.id)).toMatchObject({
		canvasNoise: false,
	});
});

it("lists a record with null canvasNoise as unreadable", async () => {
	const environment = await create();
	await writeFile(
		fixture.file(environment.id),
		JSON.stringify({ ...environment, canvasNoise: null }),
	);

	const { environments, unreadable } = await fixture.store.list();
	expect.soft(unreadable).toEqual([
		{
			id: environment.id,
			error: "The record's canvasNoise is missing or invalid",
		},
	]);
	expect(environments.map(({ id }) => id)).toEqual([]);
});

it.each([
	{ label: "missing", canvasNoise: true },
	{ label: "malformed", canvasNoise: false, canvasToken: "not-a-token" },
])("rejects a $label canvas token", async ({ label: _label, ...canvas }) => {
	await expect(
		fixture.store.create({
			name: "Canvas fixture",
			memo: "",
			proxy: false,
			identity,
			...canvas,
		}),
	).rejects.toThrow("canvasToken is missing or invalid");
});

it("creates the store, environment and profile private to their owner", async () => {
	const environment = await create();
	for (const path of [
		fixture.store.root,
		fixture.parent,
		fixture.directory(environment.id),
		await fixture.store.userDataDir(environment.id),
	]) {
		expect((await stat(path)).mode & 0o777).toBe(0o700);
	}
	expect((await stat(fixture.file(environment.id))).mode & 0o777).toBe(0o600);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
});

it.each([
	["environments directory", 0o755, "700"],
	["environment directory", 0o750, "700"],
	["environment file", 0o644, "600"],
] as const)("refuses to read a wide %s and names its chmod fix", async (kind, mode, fix) => {
	const { id } = await create();
	const path = {
		"environments directory": fixture.parent,
		"environment directory": fixture.directory(id),
		"environment file": fixture.file(id),
	}[kind];
	await chmod(path, mode);
	await expect(fixture.store.read(id)).rejects.toThrow(`chmod ${fix} ${path}`);
});

it("leaves the original file intact and removes the temporary write when rename fails", async () => {
	const environment = await create();
	const file = fixture.file(environment.id);
	const original = await readFile(file, "utf8");
	const failure = new Error("fixture interrupted rename");
	vi.spyOn(storeDeps, "rename").mockImplementation(async (source, target) => {
		expect(target).toBe(file);
		expect(source).not.toBe(file);
		expect(JSON.parse(await readFile(source, "utf8")).memo).toBe("changed");
		throw failure;
	});
	await expect(
		fixture.store.write({ ...environment, memo: "changed" }),
	).rejects.toBe(failure);
	expect(await readFile(file, "utf8")).toBe(original);
	expect((await readdir(fixture.directory(environment.id))).sort()).toEqual([
		"environment.json",
		"user-data",
	]);
});

it("lists corrupt records individually without quoting bad JSON or hiding good records", async () => {
	const good = await create("good");
	const another = await create("another");
	const badJson = await create("bad JSON");
	const missing = await create("missing field");
	const wrongId = await create("wrong id");
	const password = "p@77X";
	await writeFile(fixture.file(badJson.id), `${password} invalid json`);
	const { memo: _memo, ...withoutMemo } = missing;
	await writeFile(fixture.file(missing.id), JSON.stringify(withoutMemo));
	await writeFile(
		fixture.file(wrongId.id),
		JSON.stringify({ ...wrongId, id: randomUUID() }),
	);
	await mkdir(join(fixture.parent, "not-a-uuid"), { mode: 0o700 });

	const { environments, unreadable } = await fixture.store.list();
	expect(environments).toHaveLength(2);
	expect(environments).toEqual(expect.arrayContaining([good, another]));
	expect(unreadable).toHaveLength(4);
	expect(
		Object.fromEntries(unreadable.map(({ id, error }) => [id, error])),
	).toEqual({
		[badJson.id]: expect.stringContaining("not valid JSON"),
		[missing.id]: expect.stringContaining("memo is missing or invalid"),
		[wrongId.id]: expect.stringContaining("id is missing or invalid"),
		"not-a-uuid": expect.stringContaining("not an environment id"),
	});
	expect(JSON.stringify(unreadable)).not.toContain(password);
	await expect(fixture.store.read(badJson.id)).rejects.toThrow(
		"not valid JSON",
	);
	expect(await fixture.store.read(good.id)).toEqual(good);
});

it.each([
	["null", null],
	["an invalid endpoint", { server: "ftp://proxy.invalid" }],
] as const)("refuses to write %s as a proxy", async (_, proxy) => {
	const environment = await create();
	await expect(
		fixture.store.write({
			...environment,
			proxy: proxy as Environment["proxy"],
		}),
	).rejects.toThrow("proxy is missing or invalid");
	expect(await fixture.store.read(environment.id)).toEqual(environment);
});

it("moves profiles to the Trash and numbers the name on collision", async () => {
	const first = await create("First");
	const second = await create("Second");
	const firstPath = join(fixture.store.trash, `First-${first.id}`);
	const secondPath = join(fixture.store.trash, `Second-${second.id}`);
	await mkdir(secondPath);
	await writeFile(join(secondPath, "existing"), "keep");
	await writeFile(
		join(await fixture.store.userDataDir(second.id), "session"),
		"saved",
	);

	expect(await fixture.store.moveToTrash(first.id, first.name)).toBe(firstPath);
	expect(await fixture.store.moveToTrash(second.id, second.name)).toBe(
		`${secondPath} 2`,
	);
	expect(
		await readFile(join(`${secondPath} 2`, "user-data", "session"), "utf8"),
	).toBe("saved");
	expect(await readFile(join(secondPath, "existing"), "utf8")).toBe("keep");
	expect(await readdir(fixture.parent)).toEqual([]);
});

it("leaves the environment in place when the move to Trash fails", async () => {
	const environment = await create();
	vi.spyOn(storeDeps, "rename").mockRejectedValue(
		Object.assign(new Error(), { code: "EXDEV" }),
	);
	await expect(
		fixture.store.moveToTrash(environment.id, environment.name),
	).rejects.toThrow(/Trash \(EXDEV\).*nothing was deleted/);
	expect(await fixture.store.read(environment.id)).toEqual(environment);
	expect(await readdir(fixture.store.trash)).toEqual([]);
});

it.each([
	"missing",
	"symlinked",
] as const)("reports a %s user-data directory as unreadable without recreating it", async (kind) => {
	const good = await create("other");
	const broken = await create("broken");
	const otherProfile = await fixture.store.userDataDir(good.id);
	const profile = await fixture.store.userDataDir(broken.id);
	await rmdir(profile);
	if (kind === "symlinked") await symlink(otherProfile, profile);

	await expect.soft(fixture.store.read(broken.id)).rejects.toThrow("user-data");
	await expect
		.soft(fixture.store.userDataDir(broken.id))
		.rejects.toThrow("user-data");
	const list = await fixture.store.list();
	expect.soft(list).toEqual({
		environments: [good],
		unreadable: [
			{ id: broken.id, error: expect.stringContaining("user-data") },
		],
	});
	if (kind === "missing")
		await expect(lstat(profile)).rejects.toMatchObject({ code: "ENOENT" });
	else expect((await lstat(profile)).isSymbolicLink()).toBe(true);
});

it.each([
	"writing the record",
	"publishing the directory",
] as const)("removes all staging if creation fails while %s", async (step) => {
	const existing = await create("existing");
	const rename = storeDeps.rename;
	const failure = new Error("fixture interrupted create");
	vi.spyOn(storeDeps, "rename").mockImplementation((source, target) => {
		const publishing = basename(String(source)).startsWith(".new-");
		if (publishing === (step === "publishing the directory")) throw failure;
		return rename(source, target);
	});
	await expect.soft(create("incomplete")).rejects.toBe(failure);
	expect.soft(await readdir(fixture.parent)).toEqual([existing.id]);
	expect(await fixture.store.list()).toEqual({
		environments: [existing],
		unreadable: [],
	});
});

it("removes and reports abandoned staging once while leaving unrelated and live staging alone", async () => {
	const existing = await create();
	const abandoned = `.new-${randomUUID()}`;
	const unrelated = ".new-not-a-uuid";
	await mkdir(join(fixture.parent, abandoned), { mode: 0o700 });
	await writeFile(join(fixture.parent, abandoned, "fixture"), "interrupted");
	await mkdir(join(fixture.parent, unrelated));

	const entered = Promise.withResolvers<string>();
	const publish = Promise.withResolvers<void>();
	const rename = storeDeps.rename;
	vi.spyOn(storeDeps, "rename").mockImplementation(
		async (source, destination) => {
			const name = basename(String(source));
			if (name.startsWith(".new-")) {
				entered.resolve(name);
				await publish.promise;
			}
			return rename(source, destination);
		},
	);
	const creating = create("in progress");
	const live = await entered.promise;
	try {
		expect.soft(await fixture.store.list()).toEqual({
			environments: [existing],
			unreadable: [
				{ id: abandoned, error: "An interrupted creation was removed." },
			],
		});
		expect((await readdir(fixture.parent)).sort()).toEqual(
			[existing.id, unrelated, live].sort(),
		);
	} finally {
		publish.resolve();
		await creating;
	}
	const { environments, unreadable } = await fixture.store.list();
	expect(unreadable).toEqual([]);
	expect(environments).toEqual(
		expect.arrayContaining([existing, await creating]),
	);
});
