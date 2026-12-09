/**
 * A launcher's browser as MCP tools: open a session, read the page as an
 * accessibility tree with refs, act on those refs, type secrets the agent
 * never sees, and hand the window to a person for the rest.
 *
 * One session is one launch, so one identity. Nothing is pooled behind a
 * session id: two tasks sharing a browser would share its fingerprint and its
 * cookies. Input goes through the launcher's `humanize` engines, which plan the
 * pointer paths, key timing and scrolling in this process.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
	Browser,
	BrowserContext,
	BrowserType,
	Frame,
	Locator,
	Page,
} from "playwright-core";
import { z } from "zod";

import { LAUNCHER_ROOT } from "../data.js";
import { grantPermissions, type PermissionDescriptor } from "../permissions.js";
import { redactValue, Secrets, UrlPattern } from "./secrets.js";
import { findInTree } from "./tree.js";

const VERSION: string = JSON.parse(
	fs.readFileSync(path.join(LAUNCHER_ROOT, "package.json"), "utf8"),
).version;

/** What a launcher package exports for this server to drive it. */
export interface Launcher {
	PRODUCT: {
		readonly name: string;
		readonly title: string;
		readonly engine: { readonly name: "chromium" };
	};
	/**
	 * True when NewBrowser takes `passthrough`. A launcher without it would
	 * ignore the option and launch with an injected fingerprint, so the server
	 * asks rather than finding out from the page.
	 */
	PASSTHROUGH?: boolean;
	/** A Browser, or with `persistent_context` the profile's BrowserContext. */
	NewBrowser(
		browserType: BrowserType,
		options: Record<string, unknown>,
	): Promise<Browser | BrowserContext>;
}

/**
 * Imports a launcher by package name or path, and the Playwright browser type
 * it launches, from the Playwright the launcher itself resolves.
 */
export async function loadLauncher(
	specifier: string,
): Promise<{ launcher: Launcher; browserType: BrowserType }> {
	const module = await import(specifier);
	if (
		module.PRODUCT?.engine?.name !== "chromium" ||
		typeof module.NewBrowser !== "function"
	) {
		throw new Error(
			`${specifier} does not export PRODUCT and NewBrowser, so it is not a launcher this server can drive.`,
		);
	}
	const launcher = module as Launcher;
	const playwright = createRequire(import.meta.resolve(specifier))(
		"playwright-core",
	);
	return { launcher, browserType: playwright[launcher.PRODUCT.engine.name] };
}

/**
 * What a running browser leaves in its profile to keep a second one out, and
 * caches the copy does not need. Skipping the locks is what lets a session
 * open a profile the person's own browser has open.
 */
const PROFILE_SKIP = new Set([
	"SingletonLock",
	"SingletonSocket",
	"SingletonCookie",
	"Cache",
	"Code Cache",
	"GPUCache",
	"Crashpad",
]);

/**
 * A private copy of the person's profile for one session. The browser writes
 * to its profile (Playwright adds its own prefs), so the original is never
 * launched; what the session changes is thrown away with the copy.
 */
async function copyProfile(
	source: string,
	copy: string,
	closing: () => boolean,
): Promise<void> {
	const marker = "Local State";
	if (!(await fs.promises.stat(path.join(source, marker)).catch(() => null))) {
		throw new Error(
			`${source} has no ${marker}, so it is not a Chromium profile directory.`,
		);
	}
	// Asynchronous, so a large profile holds no one else up; stopped by a
	// shutdown, which must not wait on it.
	await fs.promises.cp(source, copy, {
		recursive: true,
		filter: (from) => {
			if (closing()) throw new Error("The server is closing.");
			return !PROFILE_SKIP.has(path.basename(from));
		},
	});
}

/**
 * The file `name` names inside `dir`, refused if it is anything else: a path
 * out of it, a link out of it, or not a file. A path out of it is refused
 * before it is looked at, so the refusal never says what exists elsewhere.
 */
function uploadable(dir: string, name: string): string {
	const root = fs.realpathSync(dir);
	const outside = (file: string) => {
		const inside = path.relative(root, file);
		return (
			!inside ||
			inside === ".." ||
			inside.startsWith(`..${path.sep}`) ||
			path.isAbsolute(inside)
		);
	};
	const refuseOutside = () =>
		new Error(`${name} is outside the uploads directory.`);
	const named = path.resolve(root, name);
	if (outside(named)) throw refuseOutside();
	let file: string;
	try {
		file = fs.realpathSync(named);
	} catch {
		throw new Error(`There is no ${name} in the uploads directory.`);
	}
	if (outside(file)) throw refuseOutside();
	if (!fs.statSync(file).isFile()) throw new Error(`${name} is not a file.`);
	return file;
}

/**
 * Playwright's Chromium permissions (playwright-core 1.62), each as the
 * Chromium descriptors that grant it: midi-sysex is midi with sysex, and
 * Chromium has split local-network-access in three. A test holds the keys to
 * Playwright's own map.
 */
export const CHROMIUM_PERMISSIONS: Record<string, PermissionDescriptor[]> = {
	geolocation: [{ name: "geolocation" }],
	midi: [{ name: "midi" }],
	notifications: [{ name: "notifications" }],
	camera: [{ name: "camera" }],
	microphone: [{ name: "microphone" }],
	"background-sync": [{ name: "background-sync" }],
	"ambient-light-sensor": [{ name: "ambient-light-sensor" }],
	accelerometer: [{ name: "accelerometer" }],
	gyroscope: [{ name: "gyroscope" }],
	magnetometer: [{ name: "magnetometer" }],
	"clipboard-read": [{ name: "clipboard-read" }],
	"clipboard-write": [{ name: "clipboard-write" }],
	"payment-handler": [{ name: "payment-handler" }],
	"midi-sysex": [{ name: "midi", sysex: true }],
	"storage-access": [{ name: "storage-access" }],
	"local-fonts": [{ name: "local-fonts" }],
	"local-network-access": [
		{ name: "local-network-access" },
		{ name: "local-network" },
		{ name: "loopback-network" },
	],
	"screen-wake-lock": [{ name: "screen-wake-lock" }],
};

/**
 * The person's decision: a context an agent session launches is granted every
 * permission above but these, which stay `prompt`. The rest let a page read
 * this Mac's own installed fonts, clipboard, local network and MIDI devices
 * without asking. docs/SERVICE.md, "Permissions".
 */
export const AGENT_DENIED = ["camera", "microphone"];

export const AGENT_GRANTS = Object.entries(CHROMIUM_PERMISSIONS)
	.filter(([name]) => !AGENT_DENIED.includes(name))
	.flatMap(([, descriptors]) => descriptors);

/** A session's hold on a saved environment's running context. */
export interface EnvironmentSession {
	/** The tools act on its pages; it is never handed to the agent. */
	context: BrowserContext;
	/** This session launched it: it is granted AGENT_GRANTS and stopped by release. */
	launched: boolean;
	/** It has a window a person can see, for hand_off. */
	visible: boolean;
	/** At the session's end: stop the launch it made, or leave a take-over as it was. */
	release(): Promise<void>;
}

/**
 * An id the service minted, or validated against its grammar, made only
 * where that happens: it comes back exactly, never redacted, since a short
 * secret can occur inside a random id. Every other string is text, whatever
 * its key. A message names no minted id; one that needs it carries it so.
 */
export class Minted {
	constructor(readonly id: string) {}
	toJSON(): string {
		return this.id;
	}
}

/** Playwright's ref grammar: `e12`, or `f2e12` in a frame. */
export const REF = /^(?:f\d+)?e\d+$/;

/** `value` as JSON, every string redacted but a Minted id. */
function redactResult(
	value: unknown,
	redact: (text: string) => string,
): unknown {
	if (value instanceof Minted) return value.id;
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value))
		return value.map((item) => redactResult(item, redact));
	if (value !== null && typeof value === "object") {
		if (typeof (value as { toJSON?: unknown }).toJSON === "function")
			return redactResult(JSON.parse(JSON.stringify(value)), redact);
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				redactResult(item, redact),
			]),
		);
	}
	return value;
}

/** Who asks for an environment's hold: a server instance, one per bridge. */
export interface Holder {
	server: object;
	/** The session it published on the hold: its reply went out. */
	session(): string | undefined;
}

/** Sessions on saved environments, which a launcher's service provides. */
export interface EnvironmentSessions {
	/**
	 * Hold the environment for one agent session, across every bridge; refused
	 * while another session holds it. The holder's release, once it begins, is
	 * told to the hold, which keeps it until the release succeeds. The holder's
	 * own server is told the session it published, so it can always name it.
	 */
	hold(id: string, holder: Holder): Resource;
	/**
	 * Settle a hold whose holder is being released, or whose release failed:
	 * join that release, or retry it once.
	 */
	free(id: string): Promise<void>;
	/**
	 * Launch a stopped environment for a session, or with `takeOver` hold the
	 * one running; one not stopped is refused otherwise.
	 */
	open(
		id: string,
		options: { visible: boolean; takeOver: boolean; confirmDrift?: string[] },
	): Promise<EnvironmentSession>;
	/** The service's error rule, for any failure of such a session. */
	explain(error: unknown): unknown;
}

interface OpenArgs {
	os?: "windows" | "macos" | "linux" | undefined;
	visible?: boolean | undefined;
	humanize?: boolean | undefined;
	passthrough?: boolean | undefined;
	profile?: boolean | undefined;
	environment?: string | undefined;
	take_over?: boolean | undefined;
	confirm_drift?: string[] | undefined;
}

/** Something a session holds, given back only by the session's release. */
export interface Resource {
	release(): Promise<void> | void;
	/** Told, once its holding's release begins, how to join or retry it. */
	releasing?(retry: () => Promise<void>): void;
}

/**
 * What a session_open holds from its first step: every resource, registered
 * as it is acquired, and the tool calls under way.
 */
interface Holding {
	/** For the log: what it runs on. */
	label: string;
	/** Released last-first; each leaves only once released. */
	resources: Resource[];
	/** It owns its browser, whose close cancels its tool calls; a take-over does not. */
	owned: boolean;
	/** Tool calls under way, which the release waits for. */
	actions: Set<Promise<unknown>>;
	/** Its release began: only session_close takes it, to release it again if that failed. */
	closing: boolean;
	releasing?: Promise<void>;
	/** Its session_open's steps, while they run: a release waits for them. */
	setup?: Promise<void>;
	/** Its session_open's reply went out, naming the session to its agent. */
	published?: boolean;
}

/** A holding the agent was given an id for. */
interface Session extends Holding {
	id: string;
	/** Its tabs, oldest first: the one it opened and those its tabs opened. */
	pages: Page[];
	/** The one the tools act on. */
	page: Page;
	visible: boolean;
}

/** Any Playwright object's events, as a session subscribes to them. */
interface Emitter {
	on(event: string, handler: (...args: never[]) => unknown): unknown;
	off(event: string, handler: (...args: never[]) => unknown): unknown;
}

/**
 * The page's accessibility tree, with what any password field holds hidden: a
 * field's value is in the tree, masked or not, and one the person typed during
 * a hand_off, or the browser filled in, is no configured secret to redact.
 */
async function treeOf(
	page: Page,
	secrets: Secrets,
	root: Page | Locator,
	depth?: number,
): Promise<string> {
	let tree = await root.ariaSnapshot({
		mode: "ai",
		...(depth === undefined ? {} : { depth }),
	});
	for (const frame of page.frames()) {
		for (const field of await frame.locator("input[type=password]").all()) {
			const value = await field.inputValue().catch(() => "");
			// A configured secret keeps its name, from the redaction of every result.
			if (value && !secrets.matchesValue(value)) {
				tree = redactValue(tree, value, "<hidden password>");
			}
		}
	}
	return tree;
}

export interface ServerOptions {
	/**
	 * The person's own browser profile, which a session opened with
	 * `profile: true` runs on a copy of; without one, that is refused.
	 */
	profile?: string;
	secrets?: Secrets;
	/** URL patterns for pages the tools can use. Subresource requests are unrestricted. */
	allowedDomains?: string[];
	/**
	 * The one directory upload_file may attach files from; without one there
	 * is no upload_file, since a page could otherwise be sent any file here.
	 */
	uploads?: string;
	/** Added to every launch's options, as a service's own signal handling. */
	launchOptions?: Record<string, unknown>;
	/** With it, session_open takes `environment`. */
	environments?: EnvironmentSessions;
	/** Gets a session's release failures, by class. */
	logger?: (line: string) => void;
	/** How long a release waits for the session's tool calls under way. */
	actionWaitMs?: number;
}

type Content =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };
export type ToolResult = { content: Content[]; isError?: boolean };

export function createServer(
	launcher: Launcher,
	browserType: BrowserType,
	{
		secrets = new Secrets({}),
		allowedDomains = [],
		profile,
		uploads,
		launchOptions = {},
		environments,
		logger = (line) => console.error(`camoucore-mcp: ${line}`),
		// Well inside the service's wait for a shutdown's sessions.
		actionWaitMs = 2500,
	}: ServerOptions = {},
): {
	server: McpServer;
	/**
	 * Refuse new sessions, release the open ones, then those still opening as
	 * they open: whether every one was released. A failed one stays, for the
	 * next call to release again.
	 */
	closeAll(): Promise<boolean>;
	/** A tool result as this server's own: redacted, an error with its code. */
	answer(value: object): ToolResult;
	refuse(error: unknown): ToolResult;
} {
	const { PRODUCT } = launcher;
	// Every holding with something to release, an id given or not yet; the
	// tools see only the sessions.
	const holdings = new Set<Holding>();
	const sessions = new Map<string, Session>();
	// session_open calls under way: closeAll waits for them, and closes what
	// they open, so none leaves a browser no one closes.
	const opening = new Set<Promise<unknown>>();
	let shuttingDown = false;
	const allowed = allowedDomains.map((pattern) => new UrlPattern(pattern));
	const isAllowed = (url: string) =>
		!allowed.length ||
		url === "about:blank" ||
		allowed.some((pattern) => pattern.matches(url));
	const frameInScope = (frame: Frame): boolean => {
		const url = frame.url();
		const parent = frame.parentFrame();
		if (parent && !/^https?:/i.test(url)) return frameInScope(parent);
		return isAllowed(url);
	};
	const crossedScope = () =>
		new Error(
			"A frame navigated outside the allowed domains during this tool call.",
		);
	const scope = new WeakMap<
		Page,
		{ blocked?: string; disallowedCommits: number }
	>();

	// Every result's text passes through redaction, so a secret the page shows
	// back (a field's value in the snapshot, an echo in an error) reaches the
	// model as <secret:name>. An id the service minted is not text.
	const answer = (value: object, extra: Content[] = []): ToolResult => ({
		content: [
			{
				type: "text",
				text: JSON.stringify(
					redactResult(value, (text) => secrets.redact(text)),
					null,
					2,
				),
			},
			...extra,
		],
	});
	// The error's class and code are the service's fixed words.
	const refuse = (error: unknown): ToolResult => {
		const failure = error as Error & { code?: unknown; session_id?: unknown };
		const text = JSON.stringify(
			{
				error: failure.name,
				...(typeof failure.code === "string" ? { code: failure.code } : {}),
				...(failure.session_id instanceof Minted
					? { session_id: failure.session_id }
					: {}),
				message: secrets.redact(failure.message),
			},
			null,
			2,
		);
		return { content: [{ type: "text", text }], isError: true };
	};

	const outside = (url: string) =>
		new Error(
			`${url} is outside the allowed domains: ${allowedDomains.join(", ")}.`,
		);

	const assertAllowedPage = (page: Page) => {
		const frame = page.frames().find((frame) => !frameInScope(frame));
		if (frame) throw outside(frame.url());
	};

	const closingError = () =>
		new Error("The server is closing, so it opens no session.");
	const cancelled = () => new Error("The call was cancelled.");

	/** A session_open's holding, from its first step, which closeAll sees. */
	function hold(label: string): Holding {
		const holding: Holding = {
			label,
			resources: [],
			owned: true,
			actions: new Set(),
			closing: shuttingDown,
		};
		holdings.add(holding);
		return holding;
	}

	/**
	 * Register what was just acquired, then refuse to go on if the holding is
	 * closing: registered first, so the release that is closing it has it.
	 */
	function acquire(holding: Holding, resource: Resource): void {
		holdings.add(holding);
		holding.resources.push(resource);
		if (holding.closing) throw closingError();
	}

	function forget(holding: Holding, resource: Resource): void {
		const at = holding.resources.indexOf(resource);
		if (at >= 0) holding.resources.splice(at, 1);
	}

	/** `target`'s `event` as a resource: releasing it unsubscribes. */
	function listen<T>(
		target: T,
		event: string,
		handler: (...args: never[]) => unknown,
	): Resource {
		const emitter = target as unknown as Emitter;
		emitter.on(event, handler);
		return { release: () => void emitter.off(event, handler) };
	}

	/** Whether every tool call under way settled within actionWaitMs. */
	async function settled(holding: Holding): Promise<boolean> {
		if (!holding.actions.size) return true;
		let timer: NodeJS.Timeout | undefined;
		const result = await Promise.race([
			Promise.allSettled([...holding.actions]).then(() => true),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), actionWaitMs);
			}),
		]);
		clearTimeout(timer);
		return result;
	}

	/**
	 * The one way anything a session holds is given back. It waits for the
	 * session's tool calls; a take-over whose call still runs releases nothing,
	 * since its watcher must stay on the person's tab. Then every resource,
	 * last-first, each forgotten only once released, until none is left: one
	 * acquired meanwhile is released too. It is done, and forgotten, only once
	 * all that settled; a failure is logged and kept for session_close or the
	 * next closeAll to retry, and a busy one finishes when its calls do.
	 */
	function release(holding: Holding): Promise<void> {
		holding.closing = true;
		if (holding.releasing) return holding.releasing;
		for (const resource of holding.resources)
			resource.releasing?.(() => release(holding));
		const busy = new Error("A tool call on this session is still running.");
		// Recorded before anything runs: an event it fires joins this attempt.
		const attempt = Promise.resolve().then(async () => {
			await holding.setup;
			if (!(await settled(holding)) && !holding.owned) throw busy;
			for (
				let resource = holding.resources.at(-1);
				resource;
				resource = holding.resources.at(-1)
			) {
				await resource.release();
				forget(holding, resource);
			}
			// An owned browser's close ended its calls.
			if (!(await settled(holding))) throw busy;
			holdings.delete(holding);
			if ("id" in holding) sessions.delete((holding as Session).id);
		});
		holding.releasing = attempt;
		attempt.then(
			() => {
				holding.releasing = undefined;
			},
			(error) => {
				holding.releasing = undefined;
				const id = "id" in holding ? ` session ${(holding as Session).id}` : "";
				logger(
					`${holding.label}:${id} could not be released: ${error instanceof Error ? error.name : typeof error}`,
				);
				// Closing, it admits no new call, so its last one settling
				// finishes the release, with no other trigger needed.
				if (error === busy)
					void Promise.allSettled([...holding.actions])
						.then(() => release(holding))
						.catch(() => undefined);
			},
		);
		return attempt;
	}

	/**
	 * Run a session_open's steps on its holding. A release meanwhile marks it
	 * closing and waits for the steps, which are still using what they
	 * acquired (a launch writes to its profile copy) and give up at their next
	 * step; only then does it release, with everything acquired. A failure
	 * rolls back through that same release, and so does a cancelled call,
	 * whose reply never goes out to name the session to its agent.
	 */
	async function setUp(
		holding: Holding,
		signal: AbortSignal,
		steps: () => Promise<ToolResult>,
		explain: (error: unknown) => unknown = (error) => error,
	): Promise<ToolResult> {
		const cancel = () => void release(holding).catch(() => undefined);
		signal.addEventListener("abort", cancel, { once: true });
		const running = steps();
		holding.setup = running.then(
			() => undefined,
			() => undefined,
		);
		try {
			const result = await running;
			// The reply is next, with no I/O between: a cancel cannot land after.
			if (signal.aborted) throw cancelled();
			holding.published = true;
			return result;
		} catch (error) {
			await release(holding).catch(() => undefined);
			return refuse(explain(error));
		} finally {
			holding.setup = undefined;
			signal.removeEventListener("abort", cancel);
		}
	}

	/**
	 * Give the holding an id and its first tab; one closing meanwhile is
	 * refused. A session that owns its context owns every tab in it, since a
	 * tab opened with a modifier chord has no opener and fires no popup.
	 */
	function admit(holding: Holding, page: Page, visible: boolean): Session {
		const session = Object.assign(holding, {
			id: randomUUID(),
			pages: [],
			page,
			visible,
		}) as Session;
		sessions.set(session.id, session);
		if (session.owned) {
			const context = page.context();
			session.resources.push(
				listen(context, "page", (opened: Page) => watch(session, opened)),
			);
			for (const open of new Set([page, ...context.pages()]))
				watch(session, open);
		} else watch(session, page);
		if (session.closing) throw closingError();
		return session;
	}

	/**
	 * A tab of the session's: in a take-over, the one it opened or one its tabs
	 * opened, never the person's. Its listeners are one resource, released
	 * when the tab closes or the session ends. The tool boundary applies to
	 * committed documents, including subframes.
	 */
	function watch(session: Session, page: Page): void {
		if (session.closing) return;
		const subscribed: Resource[] = [];
		const group: Resource = {
			release: () => {
				for (const listener of subscribed.splice(0)) listener.release();
			},
		};
		session.resources.push(group);
		const on = (event: string, handler: (...args: never[]) => unknown) =>
			subscribed.push(listen(page, event, handler));
		if (!session.owned) on("popup", (opened: Page) => watch(session, opened));
		session.pages.push(page);
		on("close", () => {
			session.pages = session.pages.filter((open) => open !== page);
			if (session.page === page && session.pages.length) {
				session.page = session.pages[session.pages.length - 1];
			}
			group.release();
			forget(session, group);
		});
		const state: { blocked?: string; disallowedCommits: number } = {
			disallowedCommits: 0,
		};
		scope.set(page, state);
		if (!allowed.length) return;
		const checkFrame = (frame: Frame) => {
			const url = frame.url();
			if (frameInScope(frame)) {
				if (frame === page.mainFrame() && url !== "about:blank")
					delete state.blocked;
				return;
			}
			state.disallowedCommits++;
			if (frame === page.mainFrame()) state.blocked = url;
			void frame.goto("about:blank").catch(() => {});
		};
		on("framenavigated", checkFrame);
		for (const frame of page.frames()) checkFrame(frame);
	}

	/**
	 * A tool on an open session: an unknown id and any failure are refusals.
	 * Unscoped is session_close alone, the one tool a closing session takes.
	 */
	function onSession<A extends { session_id: string }>(
		work: (session: Session, args: A) => Promise<ToolResult>,
		scoped = true,
	): (args: A) => Promise<ToolResult> {
		return async (args) => {
			const session = sessions.get(args.session_id);
			if (!session) {
				return refuse(
					new Error(
						"There is no open session with that id. session_open starts one.",
					),
				);
			}
			// Its tabs are no longer watched, so no tool may act on them.
			if (session.closing && scoped)
				return refuse(
					new Error(
						"This session is closing. session_close releases it again if that failed.",
					),
				);
			const page = session.page;
			const call = (async () => {
				try {
					if (!scoped || !allowed.length) return await work(session, args);
					await keepInside(page);
					const before = scope.get(page)?.disallowedCommits;
					const result = await work(session, args);
					await keepInside(page);
					if (scope.get(page)?.disallowedCommits !== before)
						throw crossedScope();
					return result;
				} catch (error) {
					if (scoped && allowed.length) {
						try {
							await keepInside(page);
						} catch (blocked) {
							return refuse(blocked);
						}
					}
					return refuse(error);
				}
			})();
			// Tracked in the step that found it open, so a release that began
			// since waits for it; session_close is not, or it would wait on itself.
			if (scoped) {
				session.actions.add(call);
				void call.finally(() => session.actions.delete(call));
			}
			return call;
		};
	}

	async function keepInside(page: Page): Promise<void> {
		const state = scope.get(page);
		const url = page.url();
		const blocked = state?.blocked ?? (isAllowed(url) ? undefined : url);
		if (blocked !== undefined) {
			if (state) delete state.blocked;
			// The tab's watcher may be blanking it already, which interrupts this;
			// the next call checks the tab again before it acts.
			if (!isAllowed(url)) await page.goto("about:blank").catch(() => {});
			throw outside(blocked);
		}
		assertAllowedPage(page);
	}

	const locate = async (session: Session, ref: string) => {
		const target = session.page.locator(`aria-ref=${ref}`);
		if (allowed.length) {
			const handle = await target.elementHandle();
			try {
				const frame = await handle.ownerFrame();
				if (!frame) throw new Error("That element is no longer in the page.");
				if (!frameInScope(frame)) throw outside(frame.url());
			} finally {
				await handle.dispose();
			}
		}
		return target;
	};
	const sessionId = z.string().describe("From session_open.");
	// The whole grammar, so the ref a result echoes is a canonical one.
	const ref = z
		.string()
		.regex(REF, "an element ref, like e12")
		.describe("An element ref, like e12, from the latest snapshot.");

	const server = new McpServer(
		{ name: `${PRODUCT.name}-mcp`, version: VERSION },
		{
			instructions:
				`A ${PRODUCT.title} browser. session_open, then navigate, snapshot to read the page and ` +
				"get refs, and click, type, select, scroll and hover by ref. On a large page, snapshot " +
				"with `find` or `ref` to read only the part you need. Type a password or " +
				"one-time code only with type_secret, by name: you never see the values, and the " +
				"person must never be asked to paste one into the chat. For a secret that is not " +
				"configured, payment details, or anything you should not do yourself, hand_off the " +
				"window to the person. Always session_close when done." +
				(secrets.empty
					? " No secrets are configured."
					: ` Secrets, by the URLs they may be typed on: ${JSON.stringify(secrets.names())}.`) +
				(allowed.length
					? ` Tools open, read and act only on pages matching: ${allowedDomains.join(", ")}. ` +
						"This is not a network firewall. Allowed pages can load resources from elsewhere."
					: "") +
				(uploads
					? ` upload_file attaches files from ${uploads}, by name.`
					: ""),
		},
	);

	server.registerTool(
		"session_open",
		{
			title: "Open a browser session",
			description:
				"Launch one browser with a fresh identity. `os` is the identity's OS; left out, the " +
				"launcher draws one. `visible` opens a window a person can see and take over with " +
				"hand_off. `humanize` (default true) moves, types and scrolls like a person; false " +
				"sends each action as Playwright does, which is faster and easier to detect. " +
				"`passthrough` launches with this machine's own fingerprint instead of a drawn one." +
				(profile
					? " `profile` runs on a copy of the person's own browser profile, signed in where " +
						"they are; nothing the session changes is saved back. Use passthrough with it, " +
						"since the sites know that profile with this machine's fingerprint."
					: "") +
				(environments
					? " `environment` opens the session on a saved environment instead, by its id from " +
						"environment_list, with its own identity, proxy and profile, so it takes no `os`, " +
						"`passthrough`, `profile` or `humanize`. One that is not stopped " +
						"is refused unless `take_over` is true, which drives its running browser in a new " +
						"tab and leaves it running afterwards; one this session launches stops when the " +
						"session ends. One another agent session is using is refused as `held`: wait " +
						"and open again; one this connection holds is refused with its `session_id`. A launch refused for a changed host fact names the keys to pass in " +
						"`confirm_drift`."
					: ""),
			inputSchema: {
				os: z.literal("macos").optional(),
				visible: z.boolean().optional(),
				humanize: z.boolean().optional(),
				passthrough: z.boolean().optional(),
				...(profile ? { profile: z.boolean().optional() } : {}),
				...(environments
					? {
							environment: z.string().optional(),
							take_over: z.boolean().optional(),
							confirm_drift: z.array(z.string()).optional(),
						}
					: {}),
			},
			annotations: { title: "Open a browser session", openWorldHint: true },
		},
		(args: OpenArgs, { signal }) => {
			if (shuttingDown)
				return refuse(
					new Error("The server is closing, so it opens no session."),
				);
			// Cancelled in the same write: its abort event has already fired.
			if (signal.aborted) return refuse(cancelled());
			const opened = (
				args.environment === undefined ? openTemporary : openOnEnvironment
			)(args, signal);
			opening.add(opened);
			void opened.finally(() => opening.delete(opened));
			return opened;
		},
	);

	async function openTemporary(
		args: OpenArgs,
		signal: AbortSignal,
	): Promise<ToolResult> {
		if (args.take_over !== undefined || args.confirm_drift !== undefined)
			return refuse(
				new Error(
					"take_over and confirm_drift are for a session on an environment.",
				),
			);
		{
			const {
				os: identityOs,
				visible = false,
				humanize = true,
				passthrough = false,
			} = args;
			const holding = hold("a temporary browser");
			return setUp(holding, signal, async () => {
				if (passthrough && !launcher.PASSTHROUGH) {
					throw new Error(
						`This ${PRODUCT.title} launcher does not take passthrough, so it would launch ` +
							"with an injected fingerprint. A release that exports PASSTHROUGH does.",
					);
				}
				if (passthrough && identityOs !== undefined) {
					throw new Error(
						"passthrough launches with this machine's own OS, so it takes no `os`.",
					);
				}
				let copy: string | undefined;
				if (args.profile) {
					if (!profile) throw new Error("No profile is configured.");
					// mkdtemp makes the directory 0700: the copy holds the person's
					// cookies. Registered as made, so a failed copy or removal
					// keeps it for a retry.
					const dir = await fs.promises.mkdtemp(
						path.join(os.tmpdir(), "camoucore-mcp-profile-"),
					);
					acquire(holding, {
						release: () =>
							fs.promises.rm(dir, {
								recursive: true,
								force: true,
								maxRetries: 5,
								retryDelay: 200,
							}),
					});
					await copyProfile(profile, dir, () => holding.closing);
					copy = dir;
				}
				if (holding.closing) throw closingError();
				const launched = await launcher.NewBrowser(browserType, {
					...launchOptions,
					headless: !visible,
					humanize,
					...(identityOs === undefined ? {} : { os: identityOs }),
					...(passthrough ? { passthrough: true } : {}),
					...(copy ? { persistent_context: true, user_data_dir: copy } : {}),
				});
				// Released before the copy, which the browser writes to until closed.
				acquire(holding, { release: () => launched.close() });
				// A persistent launch is its profile's context, and opens with a tab.
				const context: BrowserContext | undefined = copy
					? (launched as BrowserContext)
					: undefined;
				const browser = context ? undefined : (launched as Browser);
				const page = context
					? (context.pages()[0] ?? (await context.newPage()))
					: await (browser as Browser).newPage();
				await grantPermissions(page, AGENT_GRANTS);
				const session = admit(holding, page, visible);
				// A browser that ends by itself ends its session the same way.
				acquire(
					session,
					listen(
						context ?? browser,
						context ? "close" : "disconnected",
						() => void release(session).catch(() => undefined),
					),
				);
				return answer({ session_id: new Minted(session.id) });
			});
		}
	}

	/**
	 * A session on a saved environment: launched for it, and granted as any
	 * agent launch, or a take-over of the running one in a new tab, granted
	 * nothing, whose other tabs are the person's and not the session's.
	 */
	async function openOnEnvironment(
		args: OpenArgs,
		signal: AbortSignal,
	): Promise<ToolResult> {
		if (
			args.os !== undefined ||
			args.passthrough ||
			args.profile ||
			args.humanize !== undefined
		)
			return refuse(
				new Error(
					"An environment has its own identity, profile and launch, so it takes no os, passthrough, profile or humanize.",
				),
			);
		const service = environments as EnvironmentSessions;
		const holding = hold(`environment ${args.environment}`);
		return setUp(
			holding,
			signal,
			async () => {
				// Held, or refused, before anything else: one agent session per
				// environment, so its tabs are never contended. A holder being
				// released, or whose release failed, is given back first.
				await service.free(args.environment as string);
				acquire(
					holding,
					service.hold(args.environment as string, {
						// One per server instance, so it stands for this one.
						server: sessions,
						session: () =>
							holding.published ? (holding as Session).id : undefined,
					}),
				);
				const held = await service.open(args.environment as string, {
					visible: args.visible ?? false,
					takeOver: args.take_over ?? false,
					confirmDrift: args.confirm_drift,
				});
				const { context, launched } = held;
				// A take-over's context is the person's: its close does not end
				// the session's calls, which its release waits for instead.
				holding.owned = launched;
				// Registered before anything else can fail, so a failed setup's
				// stop is the same retryable release.
				acquire(holding, { release: () => held.release() });
				const page = launched
					? (context.pages()[0] ?? (await context.newPage()))
					: await context.newPage();
				if (launched) await grantPermissions(page, AGENT_GRANTS);
				const session = admit(holding, page, held.visible);
				// Stopped by the person: the session ends, and its release finds
				// nothing left of its launch to stop.
				acquire(
					session,
					listen(
						context,
						"close",
						() => void release(session).catch(() => undefined),
					),
				);
				return answer({
					session_id: new Minted(session.id),
					...(launched ? {} : { taken_over: true }),
				});
			},
			service.explain,
		);
	}

	// A web page only: file:, about:, data: and javascript: URLs would hand the
	// agent the machine's files and the browser's own internals.
	const webUrl = z
		.string()
		.url()
		.refine((url) => ["http:", "https:"].includes(new URL(url).protocol), {
			message: "navigate takes an http or https URL",
		});

	server.registerTool(
		"navigate",
		{
			title: "Navigate",
			description: "Go to an http or https URL and wait for it to load.",
			inputSchema: { session_id: sessionId, url: webUrl },
			annotations: { title: "Navigate", openWorldHint: true },
		},
		onSession(async (session, { url }: { session_id: string; url: string }) => {
			if (!isAllowed(url)) throw outside(url);
			const response = await session.page.goto(url);
			return answer({
				url: session.page.url(),
				title: await session.page.title(),
				status: response?.status() ?? null,
			});
		}),
	);

	server.registerTool(
		"snapshot",
		{
			title: "Snapshot",
			description:
				"The page as an accessibility tree, with a ref on every element: read this rather " +
				"than a screenshot. Refs last until the next snapshot or navigation. Read only what " +
				"you need: `ref` gives one element's subtree, `depth` stops that many levels down, " +
				"and `find` keeps only the lines containing its text (ignoring case), under their " +
				"named ancestors.",
			inputSchema: {
				session_id: sessionId,
				ref: ref
					.optional()
					.describe("Only this element and what is inside it."),
				depth: z.number().int().min(1).optional(),
				find: z.string().min(1).optional(),
			},
			annotations: {
				title: "Snapshot",
				readOnlyHint: true,
				openWorldHint: true,
			},
		},
		onSession(
			async (
				session,
				args: {
					session_id: string;
					ref?: string | undefined;
					depth?: number | undefined;
					find?: string | undefined;
				},
			) => {
				const url = session.page.url();
				// Searched once redacted, so `find` cannot test for a secret's value.
				const root = args.ref ? await locate(session, args.ref) : session.page;
				let snapshot = secrets.redact(
					await treeOf(session.page, secrets, root, args.depth),
				);
				if (args.find !== undefined) {
					snapshot =
						findInTree(snapshot, args.find) ||
						`Nothing here contains ${JSON.stringify(args.find)}.`;
				}
				return answer({
					url,
					title: await session.page.title(),
					...(session.pages.length > 1 ? { tabs: session.pages.length } : {}),
					...(secrets.empty ? {} : { secrets_here: secrets.namesFor(url) }),
					snapshot,
				});
			},
		),
	);

	server.registerTool(
		"click",
		{
			title: "Click",
			description: "Click an element by ref.",
			inputSchema: { session_id: sessionId, ref },
			annotations: { title: "Click", openWorldHint: true },
		},
		onSession(async (session, args: { session_id: string; ref: string }) => {
			await (await locate(session, args.ref)).click();
			return answer({
				clicked: new Minted(args.ref),
				url: session.page.url(),
			});
		}),
	);

	server.registerTool(
		"type",
		{
			title: "Type",
			description:
				"Type into an element by ref, key by key. `submit` presses Enter afterwards.",
			inputSchema: {
				session_id: sessionId,
				ref,
				text: z.string(),
				submit: z.boolean().optional(),
			},
			annotations: { title: "Type", openWorldHint: true },
		},
		onSession(
			async (
				session,
				args: {
					session_id: string;
					ref: string;
					text: string;
					submit?: boolean | undefined;
				},
			) => {
				if (/<secret[:>]/.test(args.text)) {
					throw new Error(
						"type sends its text as written. type_secret types a secret by name.",
					);
				}
				const target = await locate(session, args.ref);
				await target.click();
				await target.pressSequentially(args.text);
				if (args.submit) await target.press("Enter");
				return answer({
					typed: new Minted(args.ref),
					url: session.page.url(),
				});
			},
		),
	);

	if (!secrets.empty) {
		server.registerTool(
			"type_secret",
			{
				title: "Type a secret",
				description:
					"Type a configured secret into an element by ref, key by key, without seeing it. " +
					"Only on a field whose frame is at a URL the secret is configured for; a one-time " +
					"code secret types the current code. `submit` presses Enter afterwards.",
				inputSchema: {
					session_id: sessionId,
					ref,
					name: z.string().describe("The secret's name, as configured."),
					submit: z.boolean().optional(),
				},
				annotations: { title: "Type a secret", openWorldHint: true },
			},
			onSession(
				async (
					session,
					args: {
						session_id: string;
						ref: string;
						name: string;
						submit?: boolean | undefined;
					},
				) => {
					const target = await locate(session, args.ref);
					// The frame the keys go to, which for a field in an iframe is
					// not the page's URL.
					const handle = await target.elementHandle();
					const frame = await handle.ownerFrame();
					await handle.dispose();
					if (!frame) throw new Error("That element is no longer in the page.");
					if (allowed.length && !frameInScope(frame))
						throw outside(frame.url());
					const value = secrets.valueFor(args.name, frame.url());
					await target.click();
					await target.pressSequentially(value);
					if (args.submit) await target.press("Enter");
					return answer({
						typed_secret: args.name,
						ref: new Minted(args.ref),
					});
				},
			),
		);
	}

	server.registerTool(
		"select_option",
		{
			title: "Select an option",
			description:
				"Choose options in a <select> by ref, by their label or value. Several for a multiple select.",
			inputSchema: {
				session_id: sessionId,
				ref,
				options: z.array(z.string()).min(1),
			},
			annotations: { title: "Select an option", openWorldHint: true },
		},
		onSession(
			async (
				session,
				args: { session_id: string; ref: string; options: string[] },
			) => {
				const selected = await (await locate(session, args.ref)).selectOption(
					args.options,
				);
				return answer({ selected });
			},
		),
	);

	server.registerTool(
		"press_key",
		{
			title: "Press a key",
			description:
				"Press a key or chord on the focused element, such as Enter, Escape, ArrowDown, Tab or Control+a.",
			inputSchema: { session_id: sessionId, key: z.string() },
			annotations: { title: "Press a key", openWorldHint: true },
		},
		onSession(async (session, args: { session_id: string; key: string }) => {
			await session.page.keyboard.press(args.key);
			return answer({ pressed: args.key, url: session.page.url() });
		}),
	);

	server.registerTool(
		"go_back",
		{
			title: "Go back",
			description: "Go back one page in the tab's history.",
			inputSchema: { session_id: sessionId },
			annotations: { title: "Go back", openWorldHint: true },
		},
		onSession(async (session) => {
			await session.page.goBack();
			return answer({
				url: session.page.url(),
				title: await session.page.title(),
			});
		}),
	);

	server.registerTool(
		"tabs",
		{
			title: "List tabs",
			description:
				"The session's open tabs, by index, and which one the tools act on.",
			inputSchema: { session_id: sessionId },
			annotations: { title: "List tabs", readOnlyHint: true },
		},
		onSession(async (session) =>
			answer({
				tabs: await Promise.all(
					session.pages.map(async (page, index) => {
						const state = scope.get(page);
						const commits = state?.disallowedCommits;
						const url = page.url();
						const title =
							!state?.blocked && isAllowed(url) ? await page.title() : "";
						const hidden =
							state?.blocked !== undefined ||
							state?.disallowedCommits !== commits ||
							!isAllowed(page.url());
						return {
							index,
							url: hidden ? "about:blank" : url,
							title: hidden ? "" : title,
							current: page === session.page,
						};
					}),
				),
			}),
		),
	);

	server.registerTool(
		"switch_tab",
		{
			title: "Switch tab",
			description:
				"Act on another tab, by its index from tabs; `close` closes the current one first.",
			inputSchema: {
				session_id: sessionId,
				index: z.number().int().min(0),
				close: z.boolean().optional(),
			},
			annotations: { title: "Switch tab" },
		},
		onSession(
			async (
				session,
				args: {
					session_id: string;
					index: number;
					close?: boolean | undefined;
				},
			) => {
				const target = session.pages[args.index];
				if (!target) {
					throw new Error(
						`There is no tab ${args.index}; the session has ${session.pages.length}.`,
					);
				}
				const state = scope.get(target);
				const commits = state?.disallowedCommits;
				const checkTarget = () => {
					if (!allowed.length) return;
					if (state?.blocked !== undefined) throw outside(state.blocked);
					assertAllowedPage(target);
					if (state?.disallowedCommits !== commits) throw crossedScope();
				};
				checkTarget();
				const url = target.url();
				const title = await target.title();
				checkTarget();
				if (args.close && target !== session.page) {
					await session.page.close();
					checkTarget();
				}
				if (session.visible) {
					await target.bringToFront();
					checkTarget();
				}
				session.page = target;
				return answer({ url, title });
			},
		),
	);

	server.registerTool(
		"scroll",
		{
			title: "Scroll",
			description:
				"Scroll an element into view by ref; with `delta_y`, then wheel that many pixels " +
				"from it (positive is down).",
			inputSchema: {
				session_id: sessionId,
				ref,
				delta_y: z.number().optional(),
			},
			annotations: { title: "Scroll", openWorldHint: true },
		},
		onSession(
			async (
				session,
				args: { session_id: string; ref: string; delta_y?: number | undefined },
			) => {
				const target = await locate(session, args.ref);
				await target.scrollIntoViewIfNeeded();
				if (args.delta_y !== undefined) {
					await target.hover();
					await session.page.mouse.wheel(0, args.delta_y);
				}
				return answer({ scrolled: new Minted(args.ref) });
			},
		),
	);

	server.registerTool(
		"hover",
		{
			title: "Hover",
			description: "Move the pointer over an element by ref.",
			inputSchema: { session_id: sessionId, ref },
			annotations: { title: "Hover", openWorldHint: true },
		},
		onSession(async (session, args: { session_id: string; ref: string }) => {
			await (await locate(session, args.ref)).hover();
			return answer({ hovered: new Minted(args.ref) });
		}),
	);

	server.registerTool(
		"screenshot",
		{
			title: "Screenshot",
			description:
				"A PNG of the viewport. Use snapshot unless the pixels themselves matter.",
			inputSchema: { session_id: sessionId },
			annotations: {
				title: "Screenshot",
				readOnlyHint: true,
				openWorldHint: true,
			},
		},
		onSession(async (session) => {
			// Pixels cannot be redacted, so no screenshot while the page holds a
			// secret: the tree has every field's value, masked ones included.
			if (
				!secrets.empty &&
				secrets.contains(await session.page.ariaSnapshot({ mode: "ai" }))
			) {
				throw new Error(
					"The page holds a secret, so it cannot be shown as pixels. snapshot shows it redacted.",
				);
			}
			const image = await session.page.screenshot({ type: "png" });
			return answer({ url: session.page.url() }, [
				{
					type: "image",
					data: image.toString("base64"),
					mimeType: "image/png",
				},
			]);
		}),
	);

	if (uploads) {
		server.registerTool(
			"upload_file",
			{
				title: "Upload files",
				description:
					"Attach files from the uploads directory, by name, to a file input by ref, or to " +
					"the button or field that opens the page's file picker. Several for a multiple input.",
				inputSchema: {
					session_id: sessionId,
					ref,
					files: z
						.array(z.string())
						.min(1)
						.describe("Names inside the uploads directory."),
				},
				annotations: { title: "Upload files", openWorldHint: true },
			},
			onSession(
				async (
					session,
					args: { session_id: string; ref: string; files: string[] },
				) => {
					const paths = args.files.map((name) => uploadable(uploads, name));
					const target = await locate(session, args.ref);
					const isInput = await target.evaluate(
						(element) =>
							element instanceof HTMLInputElement && element.type === "file",
					);
					if (isInput) {
						await target.setInputFiles(paths);
					} else {
						// Listening takes the picker over, so no dialog opens.
						const [chooser] = await Promise.all([
							session.page.waitForEvent("filechooser", { timeout: 10_000 }),
							target.click(),
						]);
						await chooser.setFiles(paths);
					}
					return answer({ uploaded: args.files, ref: new Minted(args.ref) });
				},
			),
		);
	}

	server.registerTool(
		"hand_off",
		{
			title: "Hand the window to the person",
			description:
				"Bring a visible session's window to the front for the person to act in: a secret " +
				"that is not configured, a payment, a captcha. Then stop, tell them `reason`, and wait until " +
				"they say they are done; snapshot again before acting, since the page has changed.",
			inputSchema: {
				session_id: sessionId,
				reason: z.string().describe("What the person needs to do."),
			},
			annotations: { title: "Hand the window to the person" },
		},
		onSession(async (session, args: { session_id: string; reason: string }) => {
			if (!session.visible) {
				throw new Error(
					"This session has no window. session_open with visible: true opens one a person can use.",
				);
			}
			await session.page.bringToFront();
			return answer({ handed_off: true, reason: args.reason });
		}),
	);

	server.registerTool(
		"session_close",
		{
			title: "Close a browser session",
			description: "Close the browser.",
			inputSchema: { session_id: sessionId },
			annotations: {
				title: "Close a browser session",
				destructiveHint: true,
				openWorldHint: true,
			},
		},
		onSession(async (session) => {
			await release(session);
			return answer({ closed: true });
		}, false),
	);

	return {
		server,
		closeAll: async () => {
			shuttingDown = true;
			// Every holding now, opened or still opening; each open still under
			// way then finds itself closing, and releases what it acquires.
			await Promise.allSettled([...holdings].map(release));
			while (opening.size) await Promise.allSettled([...opening]);
			return holdings.size === 0;
		},
		answer,
		refuse,
	};
}
