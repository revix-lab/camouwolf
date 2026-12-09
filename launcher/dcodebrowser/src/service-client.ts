/**
 * Talking to a service: service.json, where it says it listens, and requests
 * to it. Both the clients and a starting service use it, to tell whether a
 * service already answers.
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { z } from "zod";

export const SERVICE_FILE = "service.json";
export const TOKEN_HEADER = "X-DCodeBrowser-Token";

/** What service.json holds: where the service listens, and its token. */
export interface ServiceState {
	pid: number;
	port: number;
	token: string;
	startedAt: string;
}

/** `GET /api/health`: which service this is, and how many environments run. */
export interface ServiceHealth {
	ok: true;
	pid: number;
	startedAt: string;
	environments: number;
}

const stateShape = z
	.object({
		pid: z.number().int(),
		port: z.number().int().min(1).max(65535),
		token: z.string().min(1),
		startedAt: z.string(),
	})
	.strict();
const healthShape = z
	.object({
		ok: z.literal(true),
		pid: z.number().int(),
		startedAt: z.string(),
		environments: z.number().int(),
	})
	.strict();
const ANSWER_LIMIT = 64 * 1024;

/**
 * A request to the service: straight to 127.0.0.1 through no proxy, never
 * following a redirect, its answer at most 64 KB of JSON, and given up after
 * `timeoutMs` however the answer trickles in.
 */
export function serviceRequest(
	service: ServiceState,
	method: string,
	pathname: string,
	timeoutMs = 5000,
): Promise<{ status: number; body: unknown }> {
	return new Promise((resolve, reject) => {
		const request = http.request(
			{
				host: "127.0.0.1",
				port: service.port,
				path: pathname,
				method,
				// Its own agent: the global one may go through NODE_USE_ENV_PROXY's proxy.
				agent: false,
				headers: { [TOKEN_HEADER]: service.token },
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size <= ANSWER_LIMIT) return void chunks.push(chunk);
					request.destroy(new Error("The service's answer is too large."));
				});
				response.once("error", reject);
				response.once("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					try {
						resolve({
							status: response.statusCode ?? 0,
							body: text ? JSON.parse(text) : undefined,
						});
					} catch {
						reject(new Error("The service's answer is not JSON."));
					}
				});
			},
		);
		const timer = setTimeout(
			() => request.destroy(new Error("The service did not answer in time.")),
			Math.max(timeoutMs, 1),
		);
		request.once("close", () => clearTimeout(timer));
		request.once("error", reject);
		request.end();
	});
}

/** The service `root`'s service.json names, or null when it names none. */
export async function recordedService(
	root: string,
): Promise<ServiceState | null> {
	try {
		return stateShape.parse(
			JSON.parse(await fs.readFile(path.join(root, SERVICE_FILE), "utf8")),
		);
	} catch {
		return null;
	}
}

/** `service`'s health, when the answer names it: another server may have its port since. */
export async function healthOf(
	service: ServiceState,
	timeoutMs = 5000,
): Promise<ServiceHealth | null> {
	try {
		const { status, body } = await serviceRequest(
			service,
			"GET",
			"/api/health",
			timeoutMs,
		);
		const health = healthShape.safeParse(body);
		return status === 200 &&
			health.success &&
			health.data.pid === service.pid &&
			health.data.startedAt === service.startedAt
			? health.data
			: null;
	} catch {
		return null;
	}
}
