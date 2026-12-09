/**
 * The service's MCP side: one MCP server instance per bridge connection on
 * /mcp, whose sessions end with it, plus the environment tools on the one
 * manager (docs/SERVICE.md, "Agent access").
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
	createServer,
	type EnvironmentSessions,
	type Holder,
	loadLauncher,
	Minted,
	type ServerOptions,
	type ToolResult,
} from "../../core/src/mcp/server.js";
import {
	EnvironmentError,
	type EnvironmentSummary,
	errorClass,
} from "./environment-manager.js";
import {
	createBody,
	ID,
	launchBody,
	OWN_SIGNALS,
	type ServiceManager,
	updateBody,
} from "./service.js";

// The shutdown's wait for sessions to close; a temporary browser still
// closing then ends with the service's process, as Playwright ends it.
const CLOSE_WAIT_MS = 10_000;

export interface McpConnections {
	/** Load the launcher, once, before the first serve(). */
	ready(): Promise<void>;
	/**
	 * Serve one bridge on this exchange until any side ends it. Synchronous,
	 * so the caller's check that the service is not stopping still holds when
	 * the connection is listed.
	 */
	serve(
		request: IncomingMessage,
		response: ServerResponse,
		options: ServerOptions,
	): void;
	/** Close every connection, its sessions first: the shutdown's first step. */
	closeAll(): Promise<void>;
}

export function mcpConnections({
	manager,
	headless,
	logger,
}: {
	manager: ServiceManager;
	/** The service's own: a session on an environment is headless with it too. */
	headless: boolean;
	logger: (line: string) => void;
}): McpConnections {
	// Each connection's cleanup, listed until it has released every session.
	const connections = new Set<() => Promise<void>>();
	let loading: ReturnType<typeof loadLauncher> | undefined;
	let loaded: Awaited<ReturnType<typeof loadLauncher>> | undefined;
	const environments = environmentSessions(manager, headless, logger);

	return {
		async ready() {
			loading ??= loadLauncher(new URL("./index.js", import.meta.url).href);
			loaded = await loading;
		},
		serve(request, response, options) {
			if (!loaded) throw new Error("The launcher is not loaded.");
			// The bridge left while its arguments were checked.
			if (request.destroyed || response.destroyed) return;
			const { server, closeAll, answer, refuse } = createServer(
				loaded.launcher,
				loaded.browserType,
				{
					...options,
					launchOptions: OWN_SIGNALS,
					environments,
					logger: (line) => logger(`service: MCP ${line}`),
				},
			);
			registerEnvironmentTools(server, {
				manager,
				headless,
				answer,
				refuse: (error) => refuse(asApiError(error, logger)),
			});
			// One cleanup however the connection ends: the bridge leaving, the
			// SDK closing its transport, or the shutdown. It ends the response,
			// so the bridge sees the end; one that could not release a session
			// stays listed, for the shutdown to try again.
			let cleaning: Promise<void> | undefined;
			const cleanup = (): Promise<void> => {
				cleaning ??= (async () => {
					let released = false;
					try {
						released = await closeAll();
						await server.close().catch(() => undefined);
					} finally {
						response.end();
						if (released) {
							connections.delete(cleanup);
							logger("service: an MCP bridge disconnected");
						} else {
							cleaning = undefined;
							logger(
								"service: an MCP bridge disconnected, and a session it opened could not be released",
							);
						}
					}
				})();
				return cleaning;
			};
			connections.add(cleanup);
			request.once("close", () => void cleanup());
			response.once("close", () => void cleanup());
			server.server.onclose = () => void cleanup();
			response.writeHead(200, { "Content-Type": "application/x-ndjson" });
			response.flushHeaders();
			server.connect(new StdioServerTransport(request, response)).then(
				() => logger("service: an MCP bridge connected"),
				() => void cleanup(),
			);
		},
		async closeAll() {
			const waited = new AbortController();
			await Promise.race([
				Promise.allSettled([...connections].map((close) => close())),
				sleep(CLOSE_WAIT_MS, undefined, { signal: waited.signal }).catch(
					() => undefined,
				),
			]);
			waited.abort();
		},
	};
}

/** The API's error rule: a manager refusal as it is, anything else by class only. */
function asApiError(error: unknown, logger: (line: string) => void): unknown {
	if (!(error instanceof EnvironmentError))
		logger(`service: an MCP environment call failed: ${errorClass(error)}`);
	return apiError(error);
}

function apiError(error: unknown): unknown {
	if (error instanceof EnvironmentError) return error;
	return Object.assign(new Error("The service failed; see its log."), {
		code: "internal",
	});
}

/**
 * session_open on an environment: a stopped one is launched for the session,
 * which then owns that launch; a running one is held only on `takeOver`.
 */
function environmentSessions(
	manager: ServiceManager,
	headless: boolean,
	logger: (line: string) => void,
): EnvironmentSessions {
	const id = new RegExp(`^${ID}$`);
	// Two agent sessions on one context would contend for its tabs. A hold
	// stays until its holder's release succeeds, keeping that release for the
	// next open to join or retry: no hold is left without a way to end it.
	const holds = new Map<
		string,
		{ holder: Holder; retry?: () => Promise<void> }
	>();
	return {
		explain: (error) => asApiError(error, logger),
		async free(environmentId) {
			await holds
				.get(environmentId)
				?.retry?.()
				.catch(() => undefined);
		},
		hold(environmentId, holder) {
			const current = holds.get(environmentId);
			if (current) {
				// A reply lost to a late cancel leaves the bridge a session it
				// cannot name; its own server names it. Another bridge's stays
				// unnamed.
				const own =
					current.holder.server === holder.server
						? current.holder.session()
						: undefined;
				if (own)
					throw Object.assign(
						new EnvironmentError(
							"This connection already holds the environment as this session: use it, or session_close it.",
							"held",
						),
						{ session_id: new Minted(own) },
					);
				throw new EnvironmentError(
					"Another agent session is using the environment: wait until it closes, then open again.",
					"held",
				);
			}
			const entry: { holder: Holder; retry?: () => Promise<void> } = {
				holder,
			};
			holds.set(environmentId, entry);
			return {
				releasing: (retry) => {
					entry.retry = retry;
				},
				release: () => {
					if (holds.get(environmentId) === entry) holds.delete(environmentId);
				},
			};
		},
		async open(environmentId, { visible, takeOver, confirmDrift }) {
			if (!id.test(environmentId))
				throw new EnvironmentError("That is not an environment id.", "invalid");
			const state = manager.state(environmentId);
			if (state !== "stopped") {
				const held = takeOver ? manager.running(environmentId) : undefined;
				if (!held)
					throw new EnvironmentError(
						takeOver
							? `The environment is ${state}: wait until it runs or stops, then open again.`
							: `The environment is ${state}. Open again with take_over: true to drive its browser, or wait until it stops.`,
						"state",
					);
				return {
					context: held.context,
					launched: false,
					visible: !held.headless,
					release: async () => undefined,
				};
			}
			if (takeOver) {
				if (!(await manager.has(environmentId)))
					throw new EnvironmentError(
						"There is no environment with that id.",
						"missing",
					);
				throw new EnvironmentError(
					"The environment is not running, so there is nothing to take over.",
					"state",
				);
			}
			const result = await manager.launch(environmentId, {
				confirmDrift,
				headless: headless || !visible,
			});
			if ("needsConfirm" in result)
				throw new EnvironmentError(
					`This Mac changed since the environment was saved: ${result.needsConfirm.join(", ")}. ` +
						`Open again with confirm_drift: ${JSON.stringify(result.needsConfirm)} to launch it anyway.`,
					"state",
				);
			const held = manager.running(environmentId);
			if (!held)
				throw new EnvironmentError(
					"The environment stopped as it started.",
					"failed",
				);
			const { context } = held;
			return {
				context,
				launched: true,
				visible: !held.headless,
				// This launch only: one the person made since is theirs.
				release: async () => {
					try {
						await manager.stop(environmentId, { context });
					} catch (error) {
						logger(
							`service: an MCP session could not stop environment ${environmentId}: ${errorClass(error)}`,
						);
						throw apiError(error);
					}
				},
			};
		},
	};
}

/** The page's environment operations, as tools on the same manager. */
function registerEnvironmentTools(
	server: McpServer,
	{
		manager,
		headless,
		answer,
		refuse,
	}: {
		manager: ServiceManager;
		headless: boolean;
		answer: (value: object) => ToolResult;
		refuse: (error: unknown) => ToolResult;
	},
): void {
	const id = z
		.string()
		.regex(new RegExp(`^${ID}$`), "an environment id")
		.describe("An environment's id, from environment_list.");
	const tool = <A>(
		name: string,
		description: string,
		inputSchema: z.ZodRawShape,
		run: (args: A) => Promise<object>,
		annotations: Record<string, boolean> = {},
	) =>
		server.registerTool(
			name,
			// Strict, as the API's bodies are: a misspelled field is refused,
			// not dropped.
			{ description, inputSchema: z.object(inputSchema).strict(), annotations },
			async (args: unknown) => {
				try {
					return answer(await run(args as A));
				} catch (error) {
					return refuse(error);
				}
			},
		);

	// A readable record's id passed the store's check; an unreadable one's is
	// only a directory's name, so it is text.
	const shown = (environment: EnvironmentSummary) => ({
		...environment,
		id: new Minted(environment.id),
	});
	tool(
		"environment_list",
		"The saved environments, each with its state and exit, its proxy without the password, and any that cannot be read.",
		{},
		async () => {
			const { environments, unreadable } = await manager.list();
			return { environments: environments.map(shown), unreadable };
		},
		{ readOnlyHint: true },
	);
	tool<z.infer<typeof createBody>>(
		"environment_create",
		"Save a new environment: a name, a proxy (or false for a direct connection) and optionally an OS, locale, window and canvasNoise. Its identity is drawn at its proxy's exit. canvasNoise (default false) farbles the canvas on this Mac's OS too: environments on one Mac then differ, but a page may see the farbling.",
		createBody.shape,
		async (body) => shown(await manager.create(body)),
	);
	tool<{ id: string } & z.infer<typeof updateBody>>(
		"environment_update",
		"Change an environment's name or memo at any time, or its proxy or canvasNoise while it is stopped. A proxy without a password keeps the saved one for the same account; an exit in another region is refused.",
		{ id, ...updateBody.shape },
		async ({ id: environment, ...patch }) =>
			shown(await manager.update(environment, patch)),
	);
	tool<{ id: string }>(
		"environment_delete",
		"Move a stopped environment into the Trash.",
		{ id },
		async ({ id: environment }) => {
			await manager.delete(environment);
			return { deleted: new Minted(environment) };
		},
		{ destructiveHint: true },
	);
	tool<{ id: string }>(
		"environment_check",
		"Where an environment's exit is now, through its proxy, against where it was saved.",
		{ id },
		({ id: environment }) => manager.check(environment),
		{ readOnlyHint: true },
	);
	tool<{ id: string } & z.infer<typeof launchBody>>(
		"environment_launch",
		"Launch an environment for the person, as the page's launch button does; session_open with `environment` opens one for you to drive. A changed host fact comes back in needsConfirm, to pass in confirmDrift.",
		{ id, ...launchBody.shape },
		({ id: environment, ...body }) =>
			manager.launch(environment, { ...body, headless }),
	);
	tool<{ id: string }>(
		"environment_stop",
		"Stop an environment's browser; sessions on it end.",
		{ id },
		async ({ id: environment }) => {
			await manager.stop(environment);
			return { stopped: new Minted(environment) };
		},
	);
}
