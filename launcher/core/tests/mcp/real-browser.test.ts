import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startMcpService } from "./service-fixture.js";

const executable = process.env.CAMOUWOLF_EXECUTABLE_PATH;
if (!executable)
	throw new Error("Set CAMOUWOLF_EXECUTABLE_PATH for the browser smoke test");

const GRANTED = [
	"geolocation",
	"local-fonts",
	"clipboard-read",
	"notifications",
	"local-network",
	"loopback-network",
];
const PROMPT = ["camera", "microphone"];

const PASSWORD = "correct-horse-battery";

/** The pages by path; `{other}` is this server's origin under another host name. */
const PAGES: Record<string, string> = {
	"/popups": `<!doctype html><title>Popup controls</title>
<a target="_blank" rel="opener" href="/popup-link">Open linked tab</a>
<a target="_blank" rel="noopener" href="/popup-noopener">Open without opener</a>
<button onclick="window.open('/popup-script')">Open scripted tab</button>`,
	"/popup-link": "<title>Linked tab</title><p>Linked tab</p>",
	"/popup-noopener": "<title>Noopener tab</title><p>Noopener tab</p>",
	"/popup-script": "<title>Scripted tab</title><p>Scripted tab</p>",
	"/modifier-link":
		'<!doctype html><a href="/modifier-tab">Open with a modifier</a>',
	"/modifier-tab":
		'<!doctype html><a href="{other}/modifier-outside">Open outside</a>',
	"/modifier-outside": "<title>Outside modifier tab</title>",
	"/permissions": `<!doctype html><title>Permission probe</title><p id="result">Pending</p>
<script>
(async () => {
	const names = ${JSON.stringify([...GRANTED, ...PROMPT])};
	const states = await Promise.all(names.map(async (name) => {
		try { return name + "=" + (await navigator.permissions.query({name})).state; }
		catch { return name + "=unqueryable"; }
	}));
	document.getElementById("result").textContent = states.join(" ") + " probe-complete";
})();
</script>`,
	"/": `<!doctype html><title>Form</title>
<label>Name <input id="name"></label>
<label>PIN <input type="password"></label>
<button onclick="document.querySelector('p').textContent = 'Hello ' + document.getElementById('name').value">Greet</button>
<p>Nobody yet</p>`,
	"/login": `<!doctype html><title>Log in</title>
<label>Password <input id="password" type="password"></label>
<button onclick="document.querySelector('p').textContent = 'You typed ' + document.getElementById('password').value">Show</button>
<p>Nothing typed</p>
<iframe src="/frame"></iframe>
<a href="{other}/">Elsewhere</a>`,
	"/guard": `<!doctype html><title>Allowed</title><body>
<iframe src="{other}/off-frame"></iframe><script src="{other}/external"></script>`,
	"/local-frames": `<!doctype html><title>Local frames</title><body>
<iframe srcdoc="<button>Local srcdoc</button>"></iframe>
<iframe src="data:text/html,<button>Local data</button>"></iframe>
<script>
const f = document.createElement("iframe");
f.src = URL.createObjectURL(new Blob(["<button>Local blob</button>"], { type: "text/html" }));
document.body.append(f);
</script>`,
	"/escaped": `<!doctype html><title>Outside</title><button>Outside domain content</button>`,
	"/off-frame": `<!doctype html><button>Outside frame content</button>`,
	"/frame": `<!doctype html><label>Card password <input type="password"></label>`,
	// One file input as itself, and one behind a button, as most sites style it.
	"/upload": `<!doctype html><title>Upload</title>
<nav><a href="#">Home</a><a href="#">Help</a></nav>
<form aria-label="Documents">
<label>Letter <input type="file" id="letter"></label>
<input type="file" id="hidden" hidden>
<button type="button" onclick="document.getElementById('hidden').click()">Choose invoice</button>
<button type="button" onclick="document.querySelector('output').textContent = [...document.querySelectorAll('input[type=file]')].map((input) => input.files[0]?.name ?? 'none').join(', ')">Check</button>
<output>Nothing chosen</output>
</form>`,
};

describe("camouwolf mcp against the local browser", () => {
	let site: http.Server;
	let url: string;
	let client: Client;
	let service: Awaited<ReturnType<typeof startMcpService>>;
	let uploads: string;
	let secretsDir: string;
	const fetched = new Set<string>();
	let modifierTabRequests = 0;
	const newPids = () => service.newPids();

	beforeAll(async () => {
		site = http.createServer((request, response) => {
			const port = (site.address() as AddressInfo).port;
			const route = request.url ?? "";
			if (route === "/modifier-tab") modifierTabRequests += 1;
			if (request.headers.host?.startsWith("localhost:")) fetched.add(route);
			if (route === "/redirect") {
				response.writeHead(302, {
					location: `http://localhost:${port}/escaped`,
				});
				response.end();
				return;
			}
			if (route === "/external") {
				response.writeHead(200, { "Content-Type": "application/javascript" });
				response.end("document.body.append('External resource loaded')");
				return;
			}
			response.setHeader("Content-Type", "text/html");
			response.end(
				(PAGES[request.url ?? ""] ?? "").replaceAll(
					"{other}",
					`http://localhost:${port}`,
				),
			);
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
		url = `${origin}/`;
		// The secret applies to the login path only. The domain rule applies to
		// the whole first origin. localhost is outside both.
		secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-mcp-"));
		const secrets = path.join(secretsDir, "secrets.json");
		fs.writeFileSync(
			secrets,
			JSON.stringify({ [`${origin}/login`]: { password: PASSWORD } }),
			{
				mode: 0o600,
			},
		);
		uploads = fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-mcp-uploads-"));
		fs.writeFileSync(path.join(uploads, "letter.pdf"), "%PDF-1.4");
		fs.writeFileSync(path.join(uploads, "invoice.pdf"), "%PDF-1.4");
		service = await startMcpService(executable);
		({ client } = await service.connect([
			"--secrets",
			secrets,
			"--allowed-domains",
			origin,
			"--uploads",
			uploads,
		]));
	});

	afterAll(async () => {
		try {
			try {
				await client?.close();
			} finally {
				await service?.close();
			}
		} finally {
			site?.close();
			if (secretsDir) fs.rmSync(secretsDir, { recursive: true, force: true });
			if (uploads) fs.rmSync(uploads, { recursive: true, force: true });
		}
	});

	const call = async (
		name: string,
		args: Record<string, unknown> = {},
		connection = client,
	) => {
		const raw: any = await connection.callTool(
			{ name, arguments: args },
			undefined,
			{ timeout: 120_000 },
		);
		const text: string = raw.content[0].text;
		expect(text).not.toContain(PASSWORD);
		return { isError: Boolean(raw.isError), json: JSON.parse(text) };
	};
	const tool = async (
		name: string,
		args: Record<string, unknown> = {},
		connection = client,
	) => {
		const { isError, json } = await call(name, args, connection);
		expect(isError, JSON.stringify(json)).toBe(false);
		return json;
	};
	const refusal = async (name: string, args: Record<string, unknown>) => {
		const { isError, json } = await call(name, args);
		expect(isError, JSON.stringify(json)).toBe(true);
		return json.message as string;
	};

	/** The ref the latest snapshot gives the line containing `label`. */
	const refOf = (snapshot: string, label: string) => {
		const line = snapshot.split("\n").find((l) => l.includes(label));
		const ref = line?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1];
		expect(ref, `${label} in\n${snapshot}`).toBeDefined();
		return ref as string;
	};

	it("fills a form and clicks by ref", async () => {
		const { session_id } = await tool("session_open");
		expect((await tool("navigate", { session_id, url })).status).toBe(200);

		let { snapshot } = await tool("snapshot", { session_id });
		await tool("type", {
			session_id,
			ref: refOf(snapshot, 'textbox "Name"'),
			text: "Ada",
		});
		await tool("click", { session_id, ref: refOf(snapshot, 'button "Greet"') });
		// As a person would during a hand_off: a password no secret configures.
		await tool("type", {
			session_id,
			ref: refOf(snapshot, 'textbox "PIN"'),
			text: "typed-by-hand",
		});

		({ snapshot } = await tool("snapshot", { session_id }));
		expect(snapshot).toContain("Hello Ada");
		expect(
			snapshot
				.split("\n")
				.find((line: string) => line.includes('textbox "PIN"')),
		).toMatch(/: <hidden password>$/);
		expect(snapshot).not.toContain("typed-by-hand");
		expect(await tool("session_close", { session_id })).toEqual({
			closed: true,
		});
	});

	it("reads one part of the page, and acts on the refs it gives", async () => {
		const { session_id } = await tool("session_open");
		await tool("navigate", { session_id, url: `${url}upload` });

		const whole = (await tool("snapshot", { session_id })).snapshot as string;
		const formRef = refOf(whole, 'form "Documents"');
		const found = (await tool("snapshot", { session_id, find: "choose" }))
			.snapshot as string;
		expect(found).toContain('button "Choose invoice"');
		expect(found).not.toContain("Help");

		const form = (await tool("snapshot", { session_id, ref: formRef }))
			.snapshot as string;
		expect(form).toContain('button "Check"');
		expect(form).not.toContain('link "Help"');
		expect(form.length).toBeLessThan(whole.length);

		// A file input itself, and a button that opens a picker.
		expect(
			await tool("upload_file", {
				session_id,
				ref: refOf(form, 'button "Letter"'),
				files: ["letter.pdf"],
			}),
		).toMatchObject({ uploaded: ["letter.pdf"] });
		await tool("upload_file", {
			session_id,
			ref: refOf(form, 'button "Choose invoice"'),
			files: ["invoice.pdf"],
		});
		await tool("click", { session_id, ref: refOf(form, 'button "Check"') });
		const result = (await tool("snapshot", { session_id, find: ".pdf" }))
			.snapshot as string;
		expect(result).toContain("letter.pdf, invoice.pdf");

		expect(
			await refusal("upload_file", {
				session_id,
				ref: refOf(form, 'button "Letter"'),
				files: ["../secrets.json"],
			}),
		).toContain("outside the uploads directory");
		await tool("session_close", { session_id });
	});

	it("hides committed outside frames and redirected pages while allowing subresources", async () => {
		const { session_id } = await tool("session_open");
		try {
			const guarded = await call("navigate", {
				session_id,
				url: `${url}guard`,
			});
			if (guarded.isError)
				expect(guarded.json.message).toContain("outside the allowed domains");
			const allowed = await tool("snapshot", { session_id });
			expect(allowed.snapshot).toContain("External resource loaded");
			expect(allowed.snapshot).not.toContain("Outside frame content");
			expect(fetched.has("/off-frame")).toBe(true);
			const redirected = await call("navigate", {
				session_id,
				url: `${url}redirect`,
			});
			expect(redirected.isError).toBe(true);
			expect(redirected.json.message).toContain("outside the allowed domains");
			expect((await tool("snapshot", { session_id })).snapshot).not.toContain(
				"Outside domain content",
			);
		} finally {
			await tool("session_close", { session_id });
		}
	});

	it("keeps srcdoc, data and blob frames readable and clickable on an allowed page", async () => {
		const { session_id } = await tool("session_open");
		try {
			await tool("navigate", { session_id, url: `${url}local-frames` });
			const { snapshot } = await tool("snapshot", { session_id });
			for (const name of ["Local srcdoc", "Local data", "Local blob"])
				await tool("click", {
					session_id,
					ref: refOf(snapshot, `button "${name}"`),
				});
		} finally {
			await tool("session_close", { session_id });
		}
	});

	it("types a secret only on its domain and never shows it", async () => {
		const { session_id } = await tool("session_open");
		await tool("navigate", { session_id, url: `${url}login` });
		const login = await tool("snapshot", { session_id });
		expect(login.secrets_here).toEqual(["password"]);
		let snapshot: string = login.snapshot;

		// The iframe has a different path from the secret's permitted path.
		expect(
			await refusal("type_secret", {
				session_id,
				ref: refOf(snapshot, 'textbox "Card password"'),
				name: "password",
			}),
		).toContain(`this field's frame is at ${url}frame`);

		await tool("type_secret", {
			session_id,
			ref: refOf(snapshot, 'textbox "Password"'),
			name: "password",
		});
		await tool("click", { session_id, ref: refOf(snapshot, 'button "Show"') });
		({ snapshot } = await tool("snapshot", { session_id }));
		expect(snapshot).toContain("You typed <secret:password>");
		expect(await refusal("screenshot", { session_id })).toContain(
			"holds a secret",
		);

		// A link off the allowed domain is refused, on the click or on the call
		// after it, whichever its navigation commits before; no call shows it.
		const results = [
			await call("click", {
				session_id,
				ref: refOf(snapshot, 'link "Elsewhere"'),
			}),
		];
		while (results.every(({ isError }) => !isError)) {
			results.push(await call("snapshot", { session_id }));
		}
		const refused = results.at(-1)?.json;
		expect(refused.message).toContain("outside the allowed domains");
		expect(JSON.stringify(results)).not.toContain('"url": "http://localhost');
		expect((await tool("snapshot", { session_id })).url).toBe("about:blank");
		await tool("session_close", { session_id });
	});
	async function createEnvironment(args: Record<string, unknown> = {}) {
		return (
			await tool("environment_create", {
				name: "MCP fixture",
				proxy: false,
				...args,
			})
		).id as string;
	}

	async function stopEnvironment(id: string) {
		expect(await tool("environment_stop", { id })).toEqual({ stopped: id });
	}

	async function permissionSnapshot(session_id: string) {
		await tool("navigate", { session_id, url: `${url}permissions` });
		let snapshot: string;
		const deadline = performance.now() + 3000;
		do {
			({ snapshot } = await tool("snapshot", { session_id }));
			if (snapshot.includes("probe-complete")) return snapshot;
			await sleep(40);
		} while (performance.now() < deadline);
		throw new Error(`Permission probe did not finish: ${snapshot}`);
	}

	it("uses the manager for environment tools and does not return proxy passwords", async () => {
		const password = "synthetic-proxy-credential";
		const proxy = { server: "http://127.0.0.1:9", username: "fixture-user" };
		const created = await tool("environment_create", {
			name: "Proxied fixture",
			proxy: { ...proxy, password },
		});
		const id = created.id;
		try {
			const listed = await tool("environment_list");
			const updated = await tool("environment_update", {
				id,
				name: "Renamed",
				proxy,
			});
			const checked = await tool("environment_check", { id });
			expect(listed.environments).toContainEqual(
				expect.objectContaining({ id, state: "stopped", proxy }),
			);
			expect(updated).toMatchObject({ id, name: "Renamed", proxy });
			expect(checked).toMatchObject({ verdict: "same", country: "FR" });
			for (const result of [created, listed, updated, checked]) {
				expect(JSON.stringify(result)).not.toContain(password);
				expect(JSON.stringify(result)).not.toContain('"password"');
			}
			fs.writeFileSync(path.join(service.directory, "moved"), "");
			try {
				expect(await tool("environment_check", { id })).toMatchObject({
					verdict: "moved",
					country: "US",
				});
				expect((await call("environment_launch", { id })).json).toMatchObject({
					code: "moved",
				});
				expect(
					(await call("environment_update", { id, proxy: false })).json,
				).toMatchObject({ code: "moved" });
			} finally {
				fs.rmSync(path.join(service.directory, "moved"), { force: true });
			}
			const invalid = await call("session_open", { environment: "invalid-id" });
			expect(invalid).toMatchObject({
				isError: true,
				json: { code: "invalid" },
			});
			const missingId = randomUUID();
			for (const name of ["update", "check", "launch", "delete"]) {
				expect(
					await call(`environment_${name}`, { id: missingId }),
				).toMatchObject({
					isError: true,
					json: { code: "missing" },
				});
			}
			expect(
				await call("session_open", { environment: missingId, take_over: true }),
			).toMatchObject({
				isError: true,
				json: { code: "missing" },
			});
		} finally {
			expect(await tool("environment_delete", { id })).toEqual({ deleted: id });
		}
	});

	it.each([
		"temporary",
		"environment",
	] as const)("grants agent permissions while camera and microphone stay prompt in a %s session", async (mode) => {
		const id = mode === "environment" ? await createEnvironment() : undefined;
		const { session_id } = await tool(
			"session_open",
			id ? { environment: id } : {},
		);
		try {
			const snapshot = await permissionSnapshot(session_id);
			for (const name of GRANTED)
				expect.soft(snapshot).toContain(`${name}=granted`);
			for (const name of PROMPT)
				expect.soft(snapshot).toContain(`${name}=prompt`);
		} finally {
			await tool("session_close", { session_id });
		}
		if (id) {
			const preferences = JSON.parse(
				fs.readFileSync(
					path.join(
						service.root,
						"environments",
						id,
						"user-data",
						"Default",
						"Preferences",
					),
					"utf8",
				),
			);
			expect(
				preferences.profile?.content_settings?.exceptions?.geolocation ?? {},
			).toEqual({});
			await tool("environment_launch", { id });
			try {
				const taken = await tool("session_open", {
					environment: id,
					take_over: true,
				});
				expect(taken.taken_over).toBe(true);
				expect(await permissionSnapshot(taken.session_id)).toContain(
					"geolocation=prompt",
				);
				await tool("session_close", { session_id: taken.session_id });
				expect((await tool("environment_list")).environments).toContainEqual(
					expect.objectContaining({ id, state: "running" }),
				);
			} finally {
				await stopEnvironment(id);
				await tool("environment_delete", { id });
			}
		}
	});

	it("serializes environment operations across bridges and isolates session ids", async () => {
		const id = await createEnvironment();
		const peer = await service.connect();
		const peerTool = (name: string, args: Record<string, unknown> = {}) =>
			call(name, args, peer.client);
		try {
			expect(
				(await peer.client.listTools()).tools.map(({ name }) => name),
			).toContain("environment_launch");
			expect(
				(await call("session_open", { environment: id, take_over: true })).json,
			).toMatchObject({ code: "state" });
			const outcomes = await Promise.all([
				call("environment_launch", { id }),
				peerTool("environment_launch", { id }),
			]);
			expect(outcomes.filter(({ isError }) => !isError)).toHaveLength(1);
			expect(outcomes.filter(({ isError }) => isError)[0].json).toMatchObject({
				code: "state",
			});
			expect(
				(await call("environment_update", { id, proxy: false })).json,
			).toMatchObject({ code: "state" });
			expect((await call("environment_delete", { id })).json).toMatchObject({
				code: "state",
			});
			expect(
				(await call("session_open", { environment: id })).json.message,
			).toContain("take_over: true");
			await tool("environment_update", { id, memo: "Updated while running" });
			await expect
				.poll(() => fs.readFileSync(service.log, "utf8"))
				.toContain(`environment ${id}: updated`);
			const taken = await tool("session_open", {
				environment: id,
				take_over: true,
			});
			expect(
				await peerTool("snapshot", { session_id: taken.session_id }),
			).toMatchObject({
				isError: true,
				json: { message: expect.stringContaining("No open session") },
			});
			const busy = await createEnvironment();
			try {
				const profile = (environment: string) =>
					path.join(service.root, "environments", environment, "user-data");
				fs.symlinkSync(
					fs.readlinkSync(path.join(profile(id), "SingletonLock")),
					path.join(profile(busy), "SingletonLock"),
				);
				expect(
					(await call("environment_launch", { id: busy })).json,
				).toMatchObject({ code: "in-use" });
				expect(
					(await call("environment_delete", { id: busy })).json,
				).toMatchObject({ code: "in-use" });
				fs.unlinkSync(path.join(profile(busy), "SingletonLock"));
			} finally {
				await tool("environment_delete", { id: busy });
			}
			await tool("session_close", { session_id: taken.session_id });
		} finally {
			await peer.client.close();
			await stopEnvironment(id);
			await tool("environment_delete", { id });
		}
	});

	it("keeps the owner and takeover bridge tabs separate on the same environment", async () => {
		const id = await createEnvironment();
		const peer = await service.connect();
		try {
			const owner = await tool("session_open", { environment: id });
			const takeover = await tool(
				"session_open",
				{ environment: id, take_over: true },
				peer.client,
			);
			const ownerUrl = new URL("form", url).href;
			const peerUrl = new URL("permissions", url);
			peerUrl.hostname = "localhost";
			await tool("navigate", { session_id: owner.session_id, url: ownerUrl });
			const peerNavigation = await call(
				"navigate",
				{ session_id: takeover.session_id, url: peerUrl.href },
				peer.client,
			);
			expect
				.soft(peerNavigation)
				.toMatchObject({ isError: false, json: { url: peerUrl.href } });
			const ownerTabs = await tool("tabs", { session_id: owner.session_id });
			const peerTabs = await tool(
				"tabs",
				{ session_id: takeover.session_id },
				peer.client,
			);
			expect
				.soft(ownerTabs.tabs.map(({ url }: { url: string }) => url))
				.toEqual([ownerUrl]);
			expect(peerTabs.tabs.map(({ url }: { url: string }) => url)).toEqual([
				peerUrl.href,
			]);
			await tool(
				"session_close",
				{ session_id: takeover.session_id },
				peer.client,
			);
			await tool("session_close", { session_id: owner.session_id });
		} finally {
			await peer.client.close();
			await stopEnvironment(id);
			await tool("environment_delete", { id });
		}
	});

	it("lists and switches to temporary-session target blank and script popups", async () => {
		const { session_id } = await tool("session_open", { humanize: false });
		try {
			await tool("navigate", { session_id, url: new URL("popups", url).href });
			for (const [index, label, route] of [
				[1, "Open linked tab", "popup-link"],
				[2, "Open without opener", "popup-noopener"],
				[3, "Open scripted tab", "popup-script"],
			] as const) {
				const { snapshot } = await tool("snapshot", { session_id });
				await tool("click", { session_id, ref: refOf(snapshot, label) });
				const expected = new URL(route, url).href;
				await expect
					.poll(async () => {
						const { tabs } = await tool("tabs", { session_id });
						return tabs[index]?.url;
					})
					.toBe(expected);
				expect(await tool("switch_tab", { session_id, index })).toMatchObject({
					url: expected,
				});
				await tool("switch_tab", { session_id, index: 0 });
			}
		} finally {
			await tool("session_close", { session_id });
		}
	});

	it.each([
		"temporary",
		"environment",
	] as const)("tracks modifier-opened tabs in an owned %s browser", async (mode) => {
		const id = mode === "environment" ? await createEnvironment() : undefined;
		const { session_id } = await tool(
			"session_open",
			id ? { environment: id } : {},
		);
		const args = { session_id };
		try {
			await tool("navigate", {
				...args,
				url: new URL("modifier-link", url).href,
			});
			const before = modifierTabRequests;
			await tool("press_key", { ...args, key: "Tab" });
			await tool("press_key", { ...args, key: "Meta+Enter" });
			await expect.poll(() => modifierTabRequests).toBeGreaterThan(before);
			const opened = new URL("modifier-tab", url).href;
			await expect
				.poll(async () => (await tool("tabs", args)).tabs[1]?.url)
				.toBe(opened);
			expect(await tool("switch_tab", { ...args, index: 1 })).toMatchObject({
				url: opened,
			});

			fetched.delete("/modifier-outside");
			await tool("press_key", { ...args, key: "Tab" });
			await tool("press_key", { ...args, key: "Meta+Enter" });
			await expect.poll(() => fetched.has("/modifier-outside")).toBe(true);
			await expect
				.poll(async () => (await tool("tabs", args)).tabs[2]?.url)
				.toBe("about:blank");
			await expect
				.poll(async () => {
					const result = await call("switch_tab", { ...args, index: 2 });
					return result.isError ? result.json.message : undefined;
				})
				.toContain("outside the allowed domains");
		} finally {
			await tool("session_close", args);
			if (id) await tool("environment_delete", { id });
		}
	});

	it("leaves the interrupted-creation notice for the first environment list", async () => {
		const daemon = await startMcpService(executable);
		try {
			const { client } = await daemon.connect();
			try {
				const id = (
					await tool(
						"environment_create",
						{ name: "Notice fixture", proxy: false },
						client,
					)
				).id;
				const interrupted = `.new-${randomUUID()}`;
				fs.mkdirSync(path.join(daemon.root, "environments", interrupted), {
					mode: 0o700,
				});
				expect(
					await call(
						"session_open",
						{ environment: id, take_over: true },
						client,
					),
				).toMatchObject({ isError: true, json: { code: "state" } });
				expect(
					(await tool("environment_list", {}, client)).unreadable,
				).toContainEqual({
					id: interrupted,
					error: "An interrupted creation was removed.",
				});
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
		}
	});

	it("removes the temporary profile copy during the service drain", async () => {
		const daemon = await startMcpService(executable);
		const source = path.join(daemon.directory, "fixture-profile");
		fs.mkdirSync(source);
		fs.writeFileSync(path.join(source, "Local State"), "{}");
		const copies = () =>
			fs
				.readdirSync(daemon.directory)
				.filter((name) => name.startsWith("camoucore-mcp-profile-"));
		try {
			const { client } = await daemon.connect(["--profile", source]);
			try {
				await tool("session_open", { profile: true }, client);
				expect(copies()).toHaveLength(1);
				await daemon.stop();
				expect(copies()).toEqual([]);
				await expect.poll(daemon.newPids).toEqual([]);
				expect(fs.readFileSync(path.join(source, "Local State"), "utf8")).toBe(
					"{}",
				);
			} finally {
				await client.close();
			}
		} finally {
			await daemon.close();
		}
	});

	it("keeps an initialized bridge usable beyond the server request timeout", async () => {
		const timeout = 1000;
		const timed = await startMcpService(executable, {
			requestTimeout: timeout,
			clientDeadlineMs: timeout,
		});
		try {
			const peer = await timed.connect();
			try {
				await sleep(timeout * 3);
				expect(
					(await peer.client.listTools()).tools.map(({ name }) => name),
				).toContain("session_open");
			} finally {
				await peer.client.close();
			}
		} finally {
			await timed.close();
		}
	});

	it("prompts for drift keys and opens the environment when they are confirmed", async () => {
		const id = await createEnvironment();
		const flag = path.join(service.directory, "cpu-drift");
		fs.writeFileSync(flag, "");
		try {
			const refused = await call("session_open", { environment: id });
			expect(refused).toMatchObject({
				isError: true,
				json: {
					code: "state",
					message: expect.stringContaining("navigator.hardwareConcurrency"),
				},
			});
			const opened = await tool("session_open", {
				environment: id,
				confirm_drift: ["navigator.hardwareConcurrency"],
			});
			await tool("session_close", { session_id: opened.session_id });
		} finally {
			fs.rmSync(flag, { force: true });
			await stopEnvironment(id);
			await tool("environment_delete", { id });
		}
	});

	async function killBridge(
		peer: Awaited<ReturnType<typeof service.connect>>,
		waitForService = true,
	) {
		const disconnects = () =>
			(
				fs
					.readFileSync(service.log, "utf8")
					.match(/service: an MCP bridge disconnected/g) ?? []
			).length;
		const before = disconnects();
		const pid = peer.transport.pid;
		if (!pid) throw new Error("Expected a running MCP bridge");
		const closed = Promise.withResolvers<void>();
		peer.client.onclose = () => closed.resolve();
		process.kill(pid, "SIGKILL");
		await expect.poll(() => peer.transport.pid, { timeout: 5000 }).toBeNull();
		await closed.promise;
		if (waitForService)
			await expect.poll(disconnects, { timeout: 5000 }).toBeGreaterThan(before);
	}

	it.each([
		"owned",
		"taken over",
	] as const)("applies %s ownership when a bridge is killed", async (mode) => {
		const id = await createEnvironment();
		const peer = await service.connect();
		try {
			if (mode === "taken over") await tool("environment_launch", { id });
			const open = await peer.client.callTool({
				name: "session_open",
				arguments: {
					environment: id,
					...(mode === "taken over" ? { take_over: true } : {}),
				},
			});
			expect(open.isError).toBeFalsy();
			await killBridge(peer);
			const expected = mode === "owned" ? "stopped" : "running";
			await expect
				.poll(
					async () =>
						(await tool("environment_list")).environments.find(
							(env: { id: string }) => env.id === id,
						)?.state,
				)
				.toBe(expected);
			if (mode === "owned") await expect.poll(newPids).toEqual([]);
			else expect(newPids().length).toBeGreaterThan(0);
		} finally {
			await peer.client.close();
			await stopEnvironment(id);
			await tool("environment_delete", { id });
		}
	});

	it("keeps the person's replacement launch when the old owning bridge leaves", async () => {
		const id = await createEnvironment();
		const peer = await service.connect();
		try {
			const open = await peer.client.callTool({
				name: "session_open",
				arguments: { environment: id },
			});
			expect(open.isError).toBeFalsy();
			await stopEnvironment(id);
			await tool("environment_launch", { id });
			await killBridge(peer);
			expect((await tool("environment_list")).environments).toContainEqual(
				expect.objectContaining({ id, state: "running" }),
			);
		} finally {
			await peer.client.close();
			await stopEnvironment(id);
			await tool("environment_delete", { id });
		}
	});

	it("closes the environment whose session was launching when the bridge disconnected", async () => {
		const id = await createEnvironment();
		const peer = await service.connect();
		const gate = (name: string) => path.join(service.directory, name);
		fs.writeFileSync(gate("gate-launch"), "");
		const opening = peer.client.callTool({
			name: "session_open",
			arguments: { environment: id },
		});
		void opening.catch(() => undefined);
		try {
			await expect.poll(() => fs.existsSync(gate("launch-entered"))).toBe(true);
			await killBridge(peer, false);
			await expect.poll(() => fs.existsSync(gate("bridge-closed"))).toBe(true);
			fs.writeFileSync(gate("release-launch"), "");
			await expect
				.poll(
					async () =>
						(await tool("environment_list")).environments.find(
							(env: { id: string }) => env.id === id,
						)?.state,
					{ timeout: 10000 },
				)
				.toBe("stopped");
			await expect.poll(newPids).toEqual([]);
		} finally {
			fs.writeFileSync(gate("release-launch"), "");
			await peer.client.close();
			await opening.catch(() => undefined);
			await stopEnvironment(id);
			await tool("environment_delete", { id });
			for (const name of [
				"gate-launch",
				"launch-entered",
				"release-launch",
				"bridge-closed",
				"shutdown-order",
			])
				fs.rmSync(gate(name), { force: true });
		}
	});

	it.each([
		"connected",
		"disconnected",
	] as const)("joins an in-flight session during service stop when its bridge is %s", async (mode) => {
		const daemon = await startMcpService(executable);
		const gate = (name: string) => path.join(daemon.directory, name);
		try {
			const owner = await daemon.connect();
			const id = await tool(
				"environment_create",
				{ name: "Drain fixture", proxy: false },
				owner.client,
			).then(({ id }) => id);
			fs.writeFileSync(gate("gate-launch"), "");
			const options = daemon.bridgeOptions();
			const bridge = spawn(options.command, options.args, {
				env: options.env,
				stdio: ["pipe", "pipe", "pipe"],
			});
			const exited = once(bridge, "close");
			void exited.catch(() => undefined);
			let stderr = "";
			bridge.stderr.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			const send = (message: object) =>
				bridge.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
				);
			const reply = once(bridge.stdout, "data", {
				signal: AbortSignal.timeout(5000),
			});
			let stopping: Promise<void> | undefined;
			try {
				send({
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2024-11-05",
						capabilities: {},
						clientInfo: { name: "shutdown-fixture", version: "1" },
					},
				});
				await reply;
				bridge.stdout.resume();
				send({ method: "notifications/initialized" });
				send({
					id: 2,
					method: "tools/call",
					params: { name: "session_open", arguments: { environment: id } },
				});
				await expect
					.poll(() => fs.existsSync(gate("launch-entered")))
					.toBe(true);
				if (mode === "disconnected") {
					bridge.kill("SIGKILL");
					expect(await exited).toEqual([null, "SIGKILL"]);
					await expect
						.poll(() => fs.existsSync(gate("bridge-closed")))
						.toBe(true);
				}
				stopping = daemon.stop();
				await expect
					.poll(() => fs.readFileSync(daemon.log, "utf8"))
					.toContain("service: stopping");
				fs.writeFileSync(gate("release-launch"), "");
				await stopping;
				if (mode === "connected") {
					expect(await exited).toEqual([1, null]);
					expect(stderr).toContain("the service closed this connection");
				}
				expect(fs.readFileSync(gate("shutdown-order"), "utf8")).toBe(
					"launch\nmanager\n",
				);
				await expect.poll(daemon.newPids, { timeout: 5000 }).toEqual([]);
			} finally {
				fs.writeFileSync(gate("release-launch"), "");
				if (bridge.exitCode === null && bridge.signalCode === null)
					bridge.kill("SIGKILL");
				await exited;
				await stopping?.catch(() => undefined);
				await owner.client.close();
			}
		} finally {
			await daemon.close();
		}
	});
});
