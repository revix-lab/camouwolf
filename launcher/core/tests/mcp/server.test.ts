/** The tools over the protocol, in process, against a launcher with no browser. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Browser, BrowserType } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deadline } from "../../../camouwolf/tests/service-fixture.js";
import { Secrets, totp } from "../../src/mcp/secrets.js";
import {
	AGENT_GRANTS,
	createServer,
	type Launcher,
	type ServerOptions,
} from "../../src/mcp/server.js";
// Plain JavaScript, so the spawned server in cli.test.ts can import it too.
import * as fake from "./fake-launcher.mjs";

const calls: any[] = fake.calls;
const chromium = { name: () => "chromium" } as unknown as BrowserType;

interface Connected {
	closeAll(): Promise<boolean>;
	tool(
		name: string,
		args?: Record<string, unknown>,
	): Promise<{ json: any; text: string; raw: any; isError: boolean }>;
	toolNames(): Promise<string[]>;
	launched: (Browser & {
		crash(): void;
		openTab(url: string, opener?: object | null): { commit(url: string): void };
		firstPage(): object;
		once(event: string, listener: () => void): void;
	})[];
}

let client: Client | undefined;

async function connect(
	overrides: Partial<Launcher> = {},
	options: ServerOptions = {},
): Promise<Connected> {
	const launched: Connected["launched"] = [];
	const launcher: Launcher = {
		PRODUCT: fake.PRODUCT,
		NewBrowser: async (browserType, options) => {
			const browser = await fake.NewBrowser(browserType, options);
			launched.push(browser);
			return browser;
		},
		...overrides,
	};
	const { server, closeAll } = createServer(launcher, chromium, options);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	client = new Client({ name: "test", version: "1.0.0" });
	await client.connect(clientSide);
	const connected = client;
	return {
		closeAll,
		launched,
		async toolNames() {
			const { tools } = await connected.listTools();
			return tools.map((tool) => tool.name).sort();
		},
		async tool(name, args = {}) {
			const raw: any = await connected.callTool({ name, arguments: args });
			const text: string = raw.content.find(
				(part: any) => part.type === "text",
			)?.text;
			// The SDK words a schema refusal itself, as text.
			const json = text.startsWith("{") ? JSON.parse(text) : null;
			return { raw, json, text, isError: Boolean(raw.isError) };
		},
	};
}

async function open(
	mcp: Connected,
	args: Record<string, unknown> = {},
): Promise<string> {
	const opened = await mcp.tool("session_open", args);
	expect(opened.isError, JSON.stringify(opened.json)).toBe(false);
	return opened.json.session_id;
}

const pageCalls = (action: string) => calls.filter((c) => c.action === action);

describe("camoucore-mcp tools", () => {
	beforeEach(() => {
		calls.length = 0;
		fake.page.tree = '- button "Go" [ref=e2]';
		fake.page.fileInput = true;
		fake.page.navigatesDuringSnapshot = undefined;
		fake.page.refFrameUrl = undefined;
		fake.page.passwordValues = [];
	});
	afterEach(async () => {
		await client?.close();
	});

	it("offers type_secret only with secrets", async () => {
		const base = [
			"click",
			"go_back",
			"hand_off",
			"hover",
			"navigate",
			"press_key",
			"screenshot",
			"scroll",
			"select_option",
			"session_close",
			"session_open",
			"snapshot",
			"switch_tab",
			"tabs",
			"type",
		];
		expect(await (await connect()).toolNames()).toEqual(base);
		await client?.close();
		const withSecrets = await connect(
			{},
			{ secrets: new Secrets({ "example.com": { password: "hunter22" } }) },
		);
		expect(await withSecrets.toolNames()).toEqual(
			[...base, "type_secret"].sort(),
		);
	});

	it("launches headless and humanized unless asked otherwise", async () => {
		const mcp = await connect();
		await open(mcp);
		await open(mcp, { os: "macos", visible: true, humanize: false });
		expect(pageCalls("launch")).toEqual([
			{
				action: "launch",
				engine: "chromium",
				options: { headless: true, humanize: true },
			},
			{
				action: "launch",
				engine: "chromium",
				options: { headless: false, humanize: false, os: "macos" },
			},
		]);
	});

	it("acts on the page by aria ref", async () => {
		const mcp = await connect();
		const session_id = await open(mcp);
		const navigated = await mcp.tool("navigate", {
			session_id,
			url: "https://example.com/",
		});
		expect(navigated.json).toEqual({
			url: "https://example.com/",
			title: "A page",
			status: 200,
		});
		const snap = await mcp.tool("snapshot", { session_id });
		expect(snap.json.snapshot).toContain("[ref=e2]");
		expect(pageCalls("ariaSnapshot")[0].options).toEqual({ mode: "ai" });

		await mcp.tool("click", { session_id, ref: "e2" });
		await mcp.tool("hover", { session_id, ref: "e3" });
		await mcp.tool("type", { session_id, ref: "e4", text: "hi", submit: true });
		await mcp.tool("scroll", { session_id, ref: "e5", delta_y: 300 });
		expect(
			calls
				.filter((c) => c.selector)
				.map((c) => [c.action, c.selector, c.argument]),
		).toEqual([
			["click", "aria-ref=e2", undefined],
			["hover", "aria-ref=e3", undefined],
			["click", "aria-ref=e4", undefined],
			["pressSequentially", "aria-ref=e4", "hi"],
			["press", "aria-ref=e4", "Enter"],
			["scrollIntoViewIfNeeded", "aria-ref=e5", undefined],
			["hover", "aria-ref=e5", undefined],
		]);
		expect(pageCalls("wheel")).toEqual([{ action: "wheel", x: 0, y: 300 }]);

		const shot = await mcp.tool("screenshot", { session_id });
		expect(shot.raw.content[1]).toMatchObject({
			type: "image",
			mimeType: "image/png",
		});
	});

	it("selects, presses keys and goes back", async () => {
		const mcp = await connect();
		const session_id = await open(mcp);
		const selected = await mcp.tool("select_option", {
			session_id,
			ref: "e7",
			options: ["Blue"],
		});
		expect(selected.json).toEqual({ selected: ["Blue"] });
		await mcp.tool("press_key", { session_id, key: "Escape" });
		await mcp.tool("go_back", { session_id });
		expect(
			calls
				.filter((c) => ["selectOption", "key", "goBack"].includes(c.action))
				.map((c) => [c.action, c.selector ?? c.key]),
		).toEqual([
			["selectOption", "aria-ref=e7"],
			["key", "Escape"],
			["goBack", undefined],
		]);
	});

	it("reads only the part of the page asked for", async () => {
		const mcp = await connect();
		const session_id = await open(mcp);
		fake.page.tree = [
			"- main [ref=e1]:",
			"  - generic [ref=e2]:",
			'    - heading "Identity validations" [level=2] [ref=e3]',
			'    - grid "Identity validations" [ref=e4]:',
			"      - row [ref=e5]:",
			'        - gridcell "CamoufoxCloud LLC" [ref=e6]',
			'        - gridcell "Action Required" [ref=e7]',
			'  - button "Refresh" [ref=e8]',
		].join("\n");

		const found = await mcp.tool("snapshot", {
			session_id,
			find: "action required",
		});
		// The match, under its named ancestors; the bare container is left out.
		expect(found.json.snapshot).toBe(
			[
				"- main [ref=e1]:",
				'    - grid "Identity validations" [ref=e4]:',
				"      - row [ref=e5]:",
				'        - gridcell "Action Required" [ref=e7]',
			].join("\n"),
		);
		const missing = await mcp.tool("snapshot", {
			session_id,
			find: "Completed",
		});
		expect(missing.json.snapshot).toBe('Nothing here contains "Completed".');

		await mcp.tool("snapshot", { session_id, ref: "e4", depth: 2 });
		expect(pageCalls("ariaSnapshot").at(-1)).toEqual({
			action: "ariaSnapshot",
			selector: "aria-ref=e4",
			options: { mode: "ai", depth: 2 },
		});
	});

	it("searches a snapshot only after its secrets are redacted", async () => {
		const secrets = new Secrets({ "example.com": { password: "hunter22" } });
		const mcp = await connect({}, { secrets });
		const session_id = await open(mcp);
		fake.page.tree = '- textbox "Password" [ref=e2]: hunter22';
		const probe = await mcp.tool("snapshot", { session_id, find: "hunter2" });
		expect(probe.json.snapshot).toBe('Nothing here contains "hunter2".');
		const named = await mcp.tool("snapshot", { session_id, find: "secret" });
		expect(named.json.snapshot).toBe(
			'- textbox "Password" [ref=e2]: <secret:password>',
		);
	});

	it("uploads only files inside the uploads directory", async () => {
		expect(await (await connect()).toolNames()).not.toContain("upload_file");
		await client?.close();

		const base = fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-mcp-test-"));
		const uploads = path.join(base, "uploads");
		fs.mkdirSync(uploads);
		fs.writeFileSync(path.join(uploads, "letter.pdf"), "%PDF");
		fs.mkdirSync(path.join(uploads, "folder"));
		fs.writeFileSync(path.join(base, "private.txt"), "not for pages");
		fs.symlinkSync(
			path.join(base, "private.txt"),
			path.join(uploads, "link.txt"),
		);
		try {
			const mcp = await connect({}, { uploads });
			expect(client?.getInstructions()).toContain(uploads);
			const session_id = await open(mcp);

			const uploaded = await mcp.tool("upload_file", {
				session_id,
				ref: "e9",
				files: ["letter.pdf"],
			});
			expect(uploaded.json).toEqual({ uploaded: ["letter.pdf"], ref: "e9" });
			const letter = fs.realpathSync(path.join(uploads, "letter.pdf"));
			expect(pageCalls("setInputFiles")).toEqual([
				{
					action: "setInputFiles",
					selector: "aria-ref=e9",
					argument: [letter],
				},
			]);

			// A button that opens the picker: the picker is answered instead.
			fake.page.fileInput = false;
			await mcp.tool("upload_file", {
				session_id,
				ref: "e10",
				files: ["letter.pdf"],
			});
			expect(pageCalls("click").at(-1).selector).toBe("aria-ref=e10");
			expect(pageCalls("chooserSetFiles")).toEqual([
				{ action: "chooserSetFiles", event: "filechooser", files: [letter] },
			]);

			for (const [name, message] of [
				["../private.txt", "outside the uploads directory"],
				// Whether a file exists out there is not the agent's to learn.
				["../no-such-file", "outside the uploads directory"],
				[path.join(base, "private.txt"), "outside the uploads directory"],
				["link.txt", "outside the uploads directory"],
				["folder", "not a file"],
				["missing.pdf", "There is no missing.pdf"],
			]) {
				const refused = await mcp.tool("upload_file", {
					session_id,
					ref: "e9",
					files: [name],
				});
				expect(refused.isError, name).toBe(true);
				expect(refused.json.message).toContain(message);
			}
			expect(pageCalls("setInputFiles")).toHaveLength(1);
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});

	it("tells the agent its secrets by name and never sends a placeholder as text", async () => {
		const secrets = new Secrets({ "example.com": { password: "hunter22" } });
		const mcp = await connect({}, { secrets });
		const instructions = client?.getInstructions() ?? "";
		expect(instructions).toContain('{"example.com":["password"]}');
		expect(instructions).not.toContain("hunter22");

		const session_id = await open(mcp);
		const refused = await mcp.tool("type", {
			session_id,
			ref: "e4",
			text: "<secret:password>",
		});
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toContain("type_secret");
		expect(pageCalls("pressSequentially")).toEqual([]);
	});

	it("says a tool failed because the page left the allowed domains", async () => {
		// A click's navigation can commit while the next tool reads the page; the
		// frames detaching under it is a symptom, the domain is what to report.
		const mcp = await connect({}, { allowedDomains: ["*.example.com"] });
		const session_id = await open(mcp);
		await mcp.tool("navigate", { session_id, url: "https://www.example.com/" });
		fake.page.navigatesDuringSnapshot = "https://example.org/";
		const refused = await mcp.tool("snapshot", { session_id });
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toContain("outside the allowed domains");
		expect(refused.json.message).not.toContain("detached");
		expect(pageCalls("goto").at(-1).url).toBe("about:blank");
	});

	it("navigates only inside the allowed domains", async () => {
		const mcp = await connect({}, { allowedDomains: ["*.example.com"] });
		const session_id = await open(mcp);
		const refused = await mcp.tool("navigate", {
			session_id,
			url: "https://example.org/",
		});
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toContain("outside the allowed domains");
		expect(
			(
				await mcp.tool("navigate", {
					session_id,
					url: "https://www.example.com/",
				})
			).isError,
		).toBe(false);
		expect(pageCalls("goto").map((c) => c.url)).toEqual([
			"https://www.example.com/",
		]);
	});

	it("refuses to read or click a ref whose owning frame is out of scope", async () => {
		const mcp = await connect({}, { allowedDomains: ["example.com/login*"] });
		const session_id = await open(mcp);
		await mcp.tool("navigate", {
			session_id,
			url: "https://example.com/login",
		});
		fake.page.refFrameUrl = "https://example.com/private";
		for (const name of ["snapshot", "click"]) {
			const result = await mcp.tool(name, { session_id, ref: "f1e2" });
			expect(result.isError).toBe(true);
			expect(result.json.message).toContain("outside the allowed domains");
		}
		expect(pageCalls("ariaSnapshot")).toEqual([]);
		expect(pageCalls("click")).toEqual([]);
	});

	it("keeps the default browser page and HTTP cache when domains are configured", async () => {
		const mcp = await connect({}, { allowedDomains: ["example.com"] });
		await open(mcp);
		expect(pageCalls("route")).toEqual([]);
		expect(pageCalls("newContext")).toEqual([]);
	});

	it("isolates an OAuth tab crossing scope from the current form", async () => {
		const mcp = await connect({}, { allowedDomains: ["example.com"] });
		const session_id = await open(mcp);
		const url = "https://example.com/form";
		await mcp.tool("navigate", { session_id, url });
		fake.page.tree = '- textbox "Name" [ref=e2]: saved input';
		const popup = mcp.launched[0].openTab("https://example.com/oauth");
		popup.commit("https://example.org/login");
		const current = await mcp.tool("snapshot", { session_id });
		expect(current.isError).toBe(false);
		expect(current.json.url).toBe(url);
		expect(current.json.snapshot).toContain("saved input");
		const listed = await mcp.tool("tabs", { session_id });
		expect(listed.json.tabs[1]).toMatchObject({
			url: "about:blank",
			title: "",
		});
		expect(
			(await mcp.tool("switch_tab", { session_id, index: 1 })).isError,
		).toBe(true);
		expect((await mcp.tool("snapshot", { session_id })).json.url).toBe(url);
	});

	it("tracks a temporary session's transitive popups without adopting unrelated tabs", async () => {
		const mcp = await connect();
		try {
			const session_id = await open(mcp);
			const browser = mcp.launched[0];
			const unrelated = browser.openTab(
				"https://fixture.invalid/unrelated",
				null,
			);
			const popup = browser.openTab(
				"https://fixture.invalid/popup",
				browser.firstPage(),
			);
			browser.openTab("https://fixture.invalid/nested", popup);
			browser.openTab("https://fixture.invalid/unrelated-popup", unrelated);
			expect(
				(await mcp.tool("tabs", { session_id })).json.tabs.map(
					({ url }: { url: string }) => url,
				),
			).toEqual([
				"about:blank",
				"https://fixture.invalid/popup",
				"https://fixture.invalid/nested",
			]);
			expect(
				(await mcp.tool("switch_tab", { session_id, index: 2 })).json.url,
			).toBe("https://fixture.invalid/nested");
		} finally {
			await mcp.closeAll();
		}
	});

	it("lets non-HTTP child refs inherit their parent's domain scope", async () => {
		const mcp = await connect({}, { allowedDomains: ["example.com"] });
		const session_id = await open(mcp);
		await mcp.tool("navigate", { session_id, url: "https://example.com/" });
		for (const url of [
			"about:srcdoc",
			"data:text/html,example",
			"blob:https://example.com/object",
		]) {
			fake.page.refFrameUrl = url;
			expect(
				(await mcp.tool("click", { session_id, ref: "f1e2" })).isError,
				url,
			).toBe(false);
		}
	});

	it("navigates to web pages only", async () => {
		const mcp = await connect();
		const session_id = await open(mcp);
		for (const url of ["file:///etc/passwd", "about:config", "data:,x"]) {
			const refused = await mcp.tool("navigate", { session_id, url });
			expect(refused.isError).toBe(true);
			expect(refused.text).toContain("navigate takes an http or https URL");
		}
		expect(pageCalls("goto")).toEqual([]);
	});

	it("refuses an unknown session and a failed action without dropping the session", async () => {
		const mcp = await connect();
		const unknown = await mcp.tool("snapshot", { session_id: "nope" });
		expect(unknown.isError).toBe(true);
		expect(unknown.json.message).toContain("No open session nope");

		const session_id = await open(mcp);
		const stale = await mcp.tool("click", { session_id, ref: "gone" });
		expect(stale.isError).toBe(true);
		expect(stale.json.message).toContain("stale ref");
		expect((await mcp.tool("snapshot", { session_id })).isError).toBe(false);
	});

	it("refuses a launch that fails", async () => {
		const mcp = await connect({
			NewBrowser: async () => {
				throw new Error("The launch failed");
			},
		});
		const refused = await mcp.tool("session_open");
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toBe("The launch failed");
	});

	it("closes a browser when its first tab cannot initialize", async () => {
		const close = vi.fn(async () => {});
		const mcp = await connect({
			NewBrowser: async () =>
				({
					newPage: async () => {
						throw new Error("first tab failed");
					},
					close,
				}) as unknown as Browser,
		});
		const result = await mcp.tool("session_open");
		expect(result.json.message).toBe("first tab failed");
		expect(close).toHaveBeenCalledOnce();
	});

	it("redacts issued one-time codes from snapshots and suppresses screenshots", async () => {
		const seed = "JBSWY3DPEHPK3PXP";
		const secrets = new Secrets({ "example.com": { otp: { totp: seed } } });
		const now = vi.spyOn(Date, "now").mockReturnValue(59_000);
		try {
			const code = secrets.valueFor("otp", "https://example.com/");
			expect(code).toBe(totp(seed, 59_000));
			now.mockReturnValue(90_000);
			const mcp = await connect({}, { secrets });
			const session_id = await open(mcp);
			fake.page.tree = `- textbox "Code" [ref=e2]: ${code}`;
			const snapshot = await mcp.tool("snapshot", { session_id });
			const shot = await mcp.tool("screenshot", { session_id });
			expect(snapshot.json.snapshot).toBe(
				'- textbox "Code" [ref=e2]: <secret:otp>',
			);
			expect(shot.isError).toBe(true);
		} finally {
			now.mockRestore();
		}
	});

	it("hides the entire password field unless its value exactly matches a secret", async () => {
		const seed = "JBSWY3DPEHPK3PXP";
		const fixed = "unconfigured-password";
		const secrets = new Secrets({
			"example.com": { password: "configured-password", otp: { totp: seed } },
		});
		const code = secrets.valueFor("otp", "https://example.com/");
		const mcp = await connect({}, { secrets });
		const session_id = await open(mcp);
		fake.page.passwordValues = [fixed + code, "configured-password", code];
		fake.page.tree = fake.page.passwordValues
			.map((value, index) => `- textbox "Password ${index}": ${value}`)
			.join("\n");
		const result = await mcp.tool("snapshot", { session_id });
		expect(result.json.snapshot).toBe(
			[
				'- textbox "Password 0": <hidden password>',
				'- textbox "Password 1": <secret:password>',
				'- textbox "Password 2": <secret:otp>',
			].join("\n"),
		);
	});

	it("hands off only a session with a window", async () => {
		const mcp = await connect();
		const headless = await open(mcp);
		const refused = await mcp.tool("hand_off", {
			session_id: headless,
			reason: "Log in",
		});
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toContain("visible: true");

		const visible = await open(mcp, { visible: true });
		const handed = await mcp.tool("hand_off", {
			session_id: visible,
			reason: "Log in",
		});
		expect(handed.json).toEqual({ handed_off: true, reason: "Log in" });
		expect(pageCalls("bringToFront")).toHaveLength(1);
	});

	it("forgets a session that was closed or whose browser went away", async () => {
		const mcp = await connect();
		const closed = await open(mcp);
		expect(
			(await mcp.tool("session_close", { session_id: closed })).json,
		).toEqual({
			closed: true,
		});
		expect(pageCalls("close")).toHaveLength(1);
		expect((await mcp.tool("snapshot", { session_id: closed })).isError).toBe(
			true,
		);

		const crashed = await open(mcp);
		mcp.launched[1].crash();
		expect((await mcp.tool("snapshot", { session_id: crashed })).isError).toBe(
			true,
		);
	});

	it("launches passthrough only on a launcher that takes it, and with no os", async () => {
		const refused = await connect();
		const old = await refused.tool("session_open", { passthrough: true });
		expect(old.isError).toBe(true);
		expect(old.json.message).toContain("does not take passthrough");
		expect(pageCalls("launch")).toEqual([]);
		await client?.close();

		const mcp = await connect({ PASSTHROUGH: true });
		const withOs = await mcp.tool("session_open", {
			passthrough: true,
			os: "macos",
		});
		expect(withOs.isError).toBe(true);
		expect(withOs.json.message).toContain("takes no `os`");
		await open(mcp, { passthrough: true });
		expect(pageCalls("launch")[0].options).toEqual({
			headless: true,
			humanize: true,
			passthrough: true,
		});
	});

	/** A Chromium profile as a running browser leaves it: locked, with a cache. */
	function makeProfile(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camoucore-mcp-test-"));
		fs.writeFileSync(path.join(dir, "Local State"), "{}");
		fs.writeFileSync(path.join(dir, "Cookies"), "cookies");
		fs.writeFileSync(path.join(dir, "SingletonLock"), "");
		fs.writeFileSync(path.join(dir, "SingletonSocket"), "");
		fs.mkdirSync(path.join(dir, "Cache"));
		fs.writeFileSync(path.join(dir, "Cache", "entry"), "cached");
		return dir;
	}

	it("offers profile only when one is configured", async () => {
		// session_open's arguments, on the client connected last.
		const schemaOf = async () => {
			const { tools } = await (client as Client).listTools();
			return Object.keys(
				tools.find((tool) => tool.name === "session_open")?.inputSchema
					.properties ?? {},
			);
		};
		const without = await connect();
		expect(await schemaOf()).not.toContain("profile");
		// An unknown argument is dropped by the schema, so nothing runs on a profile.
		await open(without, { profile: true });
		expect(pageCalls("launch")[0].options.user_data_dir).toBeUndefined();
		await client?.close();

		await connect({}, { profile: makeProfile() });
		expect(await schemaOf()).toContain("profile");
	});

	it("removes a partially written copy when copying a profile fails", async () => {
		const source = makeProfile();
		let copy: string | undefined;
		const cp = vi
			.spyOn(fs.promises, "cp")
			.mockImplementation(async (_, destination) => {
				copy = String(destination);
				fs.writeFileSync(path.join(copy, "Cookies"), "partial");
				throw new Error("copy interrupted");
			});
		try {
			const mcp = await connect({}, { profile: source });
			const result = await mcp.tool("session_open", { profile: true });
			expect(result.json.message).toBe("copy interrupted");
			expect(copy).toBeDefined();
			expect(fs.existsSync(copy as string)).toBe(false);
			expect(pageCalls("launch")).toEqual([]);
		} finally {
			cp.mockRestore();
			if (copy) fs.rmSync(copy, { recursive: true, force: true });
			fs.rmSync(source, { recursive: true, force: true });
		}
	});

	it("abandons a partially copied profile before launching when shutdown begins", async () => {
		const source = makeProfile();
		const entered = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const copyProfile = fs.promises.cp;
		const cp = vi
			.spyOn(fs.promises, "cp")
			.mockImplementationOnce(async (from, to, options) => {
				const directory = String(to);
				await fs.promises.writeFile(path.join(directory, "Cookies"), "partial");
				entered.resolve(directory);
				await release.promise;
				await copyProfile(from, to, options);
			});
		const mcp = await connect({}, { profile: source });
		const opening = mcp.tool("session_open", { profile: true });
		void opening.catch(() => undefined);
		try {
			const copy = await deadline(entered.promise, "the profile copy");
			const closing = mcp.closeAll();
			release.resolve();
			expect(await opening).toMatchObject({
				isError: true,
				json: { message: expect.stringContaining("The server is closing") },
			});
			await expect(closing).resolves.toBe(true);
			expect(pageCalls("launch")).toEqual([]);
			expect(fs.existsSync(copy)).toBe(false);
		} finally {
			release.resolve();
			await opening.catch(() => undefined);
			await mcp.closeAll();
			cp.mockRestore();
			fs.rmSync(source, { recursive: true, force: true });
		}
	});

	it("runs a session on a private copy of the profile, removed at close", async () => {
		const profile = makeProfile();
		fs.mkdirSync(path.join(profile, "Crashpad"));
		fs.writeFileSync(path.join(profile, "Crashpad", "old.dmp"), "");
		const mcp = await connect({}, { profile });
		const session_id = await open(mcp, { profile: true, visible: true });
		const { options } = pageCalls("launch")[0];
		expect(options.persistent_context).toBe(true);
		const copy: string = options.user_data_dir;
		expect(copy).not.toBe(profile);
		expect(fs.statSync(copy).mode & 0o077).toBe(0);
		expect(fs.readdirSync(copy).sort()).toEqual(["Cookies", "Local State"]);
		// The persistent context's own tab is the one the tools act on.
		expect((await mcp.tool("snapshot", { session_id })).isError).toBe(false);

		await mcp.tool("session_close", { session_id });
		expect(fs.existsSync(copy)).toBe(false);
		expect(fs.readdirSync(profile).sort()).toEqual([
			"Cache",
			"Cookies",
			"Crashpad",
			"Local State",
			"SingletonLock",
			"SingletonSocket",
		]);
	});

	it("joins a close started synchronously by the persistent context's close event", async () => {
		const source = makeProfile();
		const mcp = await connect({}, { profile: source });
		try {
			const session_id = await open(mcp, { profile: true });
			const copy: string = pageCalls("launch")[0].options.user_data_dir;
			const closing = Promise.withResolvers<boolean>();
			mcp.launched[0].once("close", () => closing.resolve(mcp.closeAll()));
			await expect(
				mcp.tool("session_close", { session_id }),
			).resolves.toMatchObject({
				isError: false,
				json: { closed: true },
			});
			await expect(
				deadline(closing.promise, "the reentrant close"),
			).resolves.toBe(true);
			expect(pageCalls("close")).toHaveLength(1);
			expect(fs.existsSync(copy)).toBe(false);
		} finally {
			await mcp.closeAll();
			fs.rmSync(source, { recursive: true, force: true });
		}
	});

	it("removes the profile copy when the browser goes away", async () => {
		const mcp = await connect({}, { profile: makeProfile() });
		const session_id = await open(mcp, { profile: true });
		const copy: string = pageCalls("launch")[0].options.user_data_dir;
		mcp.launched[0].crash();
		await expect.poll(() => fs.existsSync(copy)).toBe(false);
		expect((await mcp.tool("snapshot", { session_id })).isError).toBe(true);
	});

	it("reports a profile copy removal failure by class and keeps serving", async () => {
		const source = makeProfile();
		const logger = vi.fn<(line: string) => void>();
		const mcp = await connect({}, { profile: source, ...{ logger } });
		const session_id = await open(mcp, { profile: true });
		const copy: string = pageCalls("launch")[0].options.user_data_dir;
		const hidden = "private-fixture-message";
		const remove = vi
			.spyOn(fs.promises, "rm")
			.mockRejectedValueOnce(new TypeError(hidden));
		try {
			mcp.launched[0].crash();
			await expect
				.poll(() => logger.mock.calls.flat())
				.toContainEqual(expect.stringMatching(/profile copy.*TypeError/));
			expect(logger.mock.calls.flat().join("\n")).not.toContain(hidden);
			expect((await mcp.tool("snapshot", { session_id })).isError).toBe(true);
			expect((await mcp.tool("session_open")).isError).toBe(false);
		} finally {
			remove.mockRestore();
			await mcp.closeAll();
			for (const directory of [copy, source])
				fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it("refuses a profile that is not the engine's, and a failed launch keeps no copy", async () => {
		const otherProfile = fs.mkdtempSync(
			path.join(os.tmpdir(), "camoucore-mcp-test-"),
		);
		fs.writeFileSync(path.join(otherProfile, "prefs.js"), "{}");
		const wrong = await connect({}, { profile: otherProfile });
		const refused = await wrong.tool("session_open", { profile: true });
		expect(refused.isError).toBe(true);
		expect(refused.json.message).toContain("has no Local State");
		expect(pageCalls("launch")).toEqual([]);
		await client?.close();

		const before = new Set(fs.readdirSync(os.tmpdir()));
		const failing = await connect(
			{
				NewBrowser: async () => {
					throw new Error("no browser installed");
				},
			},
			{ profile: makeProfile() },
		);
		expect(
			(await failing.tool("session_open", { profile: true })).isError,
		).toBe(true);
		const left = fs
			.readdirSync(os.tmpdir())
			.filter(
				(name) =>
					!before.has(name) && name.startsWith("camoucore-mcp-profile-"),
			);
		expect(left).toEqual([]);
	});
});

it("sends the agent grant descriptors through the browser CDP session", async () => {
	calls.length = 0;
	const mcp = await connect();
	try {
		await open(mcp);
		const grants = pageCalls("Browser.setPermission").map(
			({ params }) => params,
		);
		expect(grants).toEqual(
			AGENT_GRANTS.map((permission) => ({
				permission,
				setting: "granted",
				browserContextId: "fixture-context",
			})),
		);
		expect(grants.map(({ permission }) => permission.name)).not.toContain(
			"camera",
		);
		expect(grants.map(({ permission }) => permission.name)).not.toContain(
			"microphone",
		);
		expect(pageCalls("detachBrowserCDP")).toHaveLength(0);
	} finally {
		await mcp.closeAll();
		await client?.close();
	}
});

it("closes a session whose launch completes during server closeAll", async () => {
	calls.length = 0;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let launches = 0;
	const mcp = await connect({
		NewBrowser: async (browserType, options) => {
			if (++launches === 2) {
				entered.resolve();
				await release.promise;
			}
			return fake.NewBrowser(browserType, options);
		},
	});
	const existing = await open(mcp);
	const pending = mcp.tool("session_open");
	void pending.catch(() => undefined);
	try {
		await entered.promise;
		const closing = mcp.closeAll();
		const refusal = await mcp.tool("session_open");
		expect(refusal.isError).toBe(true);
		expect(refusal.json.message).toContain("closing");
		await expect
			.poll(() => pageCalls("close"), { timeout: 1500 })
			.toHaveLength(1);
		expect((await mcp.tool("tabs", { session_id: existing })).isError).toBe(
			true,
		);
		release.resolve();
		await expect(
			deadline(pending, "the gated session open"),
		).resolves.toMatchObject({
			isError: true,
			json: { message: "The server is closing, so it opens no session." },
		});
		await expect(
			deadline(closing, "release of the opened sessions"),
		).resolves.toBe(true);
		expect(pageCalls("close")).toHaveLength(2);
	} finally {
		release.resolve();
		await pending.catch(() => undefined);
		await mcp.closeAll();
		await client?.close();
	}
});
