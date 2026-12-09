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
	type EnvironmentSession,
	type EnvironmentSessions,
	loadLauncher,
	type ServerOptions,
	type ToolResult,
} from "../../core/src/mcp/server.js";
import { EnvironmentError, errorClass } from "./environment-manager.js";
import {
	createBody,
	HttpError,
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
	/** Serve one bridge on this exchange until either side ends it. */
	serve(
		request: IncomingMessage,
		response: ServerResponse,
		options: ServerOptions,
	): Promise<void>;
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
	const connections = new Set<() => Promise<void>>();
	let stopping = false;
	let launcher: ReturnType<typeof loadLauncher> | undefined;
	const environments = environmentSessions(manager, headless, logger);

	return {
		async serve(request, response, options) {
			launcher ??= loadLauncher(new URL("./index.js", import.meta.url).href);
			const loaded = await launcher;
			// A shutdown that began while the launcher loaded has already
			// listed the connections it closes.
			if (stopping)
				throw new HttpError(503, "stopping", "The service is stopping.");
			const { server, closeAll, answer, refuse } = createServer(
				loaded.launcher,
				loaded.browserType,
				{ ...options, launchOptions: OWN_SIGNALS, environments },
			);
			registerEnvironmentTools(server, {
				manager,
				headless,
				answer,
				refuse: (error) => refuse(asApiError(error, logger)),
			});
			let closing: Promise<void> | undefined;
			const close = () => {
				// Listed until closed, so a shutdown joins a disconnect's close.
				closing ??= (async () => {
					try {
						await closeAll();
						await server.close().catch(() => undefined);
						response.end();
						logger("service: an MCP bridge disconnected");
					} finally {
						connections.delete(close);
					}
				})();
				return closing;
			};
			connections.add(close);
			// The connection is the session: its end, from either side, ends
			// everything it opened.
			request.once("close", () => void close());
			response.once("close", () => void close());
			response.writeHead(200, { "Content-Type": "application/x-ndjson" });
			response.flushHeaders();
			await server.connect(new StdioServerTransport(request, response));
			logger("service: an MCP bridge connected");
		},
		async closeAll() {
			stopping = true;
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
	if (error instanceof EnvironmentError) return error;
	logger(`service: an MCP environment call failed: ${errorClass(error)}`);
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
	return {
		async open(environment, { visible, takeOver, confirmDrift }) {
			try {
				return await openEnvironment(environment);
			} catch (error) {
				throw asApiError(error, logger);
			}

			async function openEnvironment(
				environmentId: string,
			): Promise<EnvironmentSession> {
				if (!id.test(environmentId))
					throw new EnvironmentError(
						`${environmentId} is not an environment id.`,
						"invalid",
					);
				const state = manager.state(environmentId);
				if (state !== "stopped") {
					const context = takeOver
						? manager.contextOf(environmentId)
						: undefined;
					if (!context)
						throw new EnvironmentError(
							takeOver
								? `Environment ${environmentId} is ${state}: wait until it runs or stops, then open again.`
								: `Environment ${environmentId} is ${state}. Open again with take_over: true to drive its browser, or wait until it stops.`,
							"state",
						);
					return {
						context,
						launched: false,
						visible: !headless,
						release: async () => undefined,
					};
				}
				if (takeOver) {
					const { environments } = await manager.list();
					if (!environments.some((saved) => saved.id === environmentId))
						throw new EnvironmentError(
							`There is no environment ${environmentId}.`,
							"missing",
						);
					throw new EnvironmentError(
						`Environment ${environmentId} is not running, so there is nothing to take over.`,
						"state",
					);
				}
				const windowless = headless || !visible;
				const result = await manager.launch(environmentId, {
					confirmDrift,
					headless: windowless,
				});
				if ("needsConfirm" in result)
					throw new EnvironmentError(
						`This Mac changed since the environment was saved: ${result.needsConfirm.join(", ")}. ` +
							`Open again with confirm_drift: ${JSON.stringify(result.needsConfirm)} to launch it anyway.`,
						"state",
					);
				const context = manager.contextOf(environmentId);
				if (!context)
					throw new EnvironmentError(
						`Environment ${environmentId} stopped as it started.`,
						"failed",
					);
				return {
					context,
					launched: true,
					visible: !windowless,
					// This launch only: one the person made since is theirs.
					release: () => manager.stop(environmentId, { context }),
				};
			}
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
			{ description, inputSchema, annotations },
			async (args: unknown) => {
				try {
					return answer(await run(args as A));
				} catch (error) {
					return refuse(error);
				}
			},
		);

	tool(
		"environment_list",
		"The saved environments, each with its state and exit, its proxy without the password, and any that cannot be read.",
		{},
		() => manager.list(),
		{ readOnlyHint: true },
	);
	tool<z.infer<typeof createBody>>(
		"environment_create",
		"Save a new environment: a name, a proxy (or false for a direct connection) and optionally an OS, locale and window. Its identity is drawn at its proxy's exit.",
		createBody.shape,
		(body) => manager.create(body),
	);
	tool<{ id: string } & z.infer<typeof updateBody>>(
		"environment_update",
		"Change an environment's name or memo at any time, or its proxy while it is stopped. A proxy without a password keeps the saved one for the same account; an exit in another region is refused.",
		{ id, ...updateBody.shape },
		({ id: environment, ...patch }) => manager.update(environment, patch),
	);
	tool<{ id: string }>(
		"environment_delete",
		"Move a stopped environment into the Trash.",
		{ id },
		async ({ id: environment }) => {
			await manager.delete(environment);
			return { deleted: environment };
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
			return { stopped: environment };
		},
	);
}
