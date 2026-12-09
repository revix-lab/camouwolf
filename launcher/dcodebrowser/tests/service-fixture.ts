import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type RequestOptions, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import {
	type Service,
	type ServiceManager,
	type ServiceOptions,
	startService,
	TOKEN_HEADER,
} from "../src/service.js";

export function fakeManager() {
	return Object.assign(new EventEmitter(), {
		runningCount: vi.fn<ServiceManager["runningCount"]>().mockReturnValue(0),
		running: vi.fn<ServiceManager["running"]>(),
		state: vi.fn<ServiceManager["state"]>().mockReturnValue("stopped"),
		has: vi.fn<ServiceManager["has"]>().mockResolvedValue(false),
		list: vi.fn<ServiceManager["list"]>().mockResolvedValue({
			environments: [],
			unreadable: [],
		}),
		create: vi.fn<ServiceManager["create"]>(),
		update: vi.fn<ServiceManager["update"]>(),
		delete: vi.fn<ServiceManager["delete"]>(),
		check: vi.fn<ServiceManager["check"]>(),
		launch: vi.fn<ServiceManager["launch"]>(),
		stop: vi.fn<ServiceManager["stop"]>().mockResolvedValue(undefined),
		stopAll: vi.fn<ServiceManager["stopAll"]>().mockResolvedValue(undefined),
	});
}

export async function serviceFixture() {
	const sandbox = await mkdtemp(join(tmpdir(), "dcodebrowser-service-test-"));
	const root = join(sandbox, "config");
	const trash = join(sandbox, "trash");
	const staticDir = join(sandbox, "ui");
	const logFile = join(sandbox, "service.log");
	await mkdir(root, { mode: 0o700 });
	await mkdir(trash, { mode: 0o700 });
	await mkdir(staticDir);
	await writeFile(join(staticDir, "index.html"), "<title>Fixture UI</title>");
	await writeFile(join(sandbox, "outside.txt"), "outside fixture");

	const manager = fakeManager();
	const logger = vi.fn<(line: string) => void>();
	const options: ServiceOptions = {
		root,
		trash,
		staticDir,
		manager,
		headless: true,
		logger,
		systemProxy: async () => [],
	};
	const services = new Set<Service>();
	async function start(overrides: ServiceOptions = {}) {
		const service = await startService({ ...options, ...overrides });
		if (service) services.add(service);
		return service;
	}
	return {
		root,
		trash,
		sandbox,
		staticDir,
		logFile,
		manager,
		logger,
		options,
		start,
		async launch(overrides?: ServiceOptions) {
			const service = await start(overrides);
			if (!service)
				throw new Error("Expected to acquire the test service lock");
			return service;
		},
		async cleanup() {
			try {
				await Promise.all([...services].map((service) => service.shutdown()));
			} finally {
				await rm(sandbox, { force: true, recursive: true });
			}
		},
	};
}

type LocalRequestOptions = Omit<
	RequestOptions,
	"hostname" | "port" | "path"
> & {
	token?: string | false;
	chunks?: Buffer[];
};

export function withoutCors(headers: Iterable<string>) {
	expect(
		[...headers].filter((name) =>
			name.toLowerCase().startsWith("access-control-"),
		),
	).toEqual([]);
}

/** http.request preserves the original path and can send a missing or foreign Host. */
export async function ask(
	service: Pick<Service, "port" | "token">,
	path: string,
	{
		token = service.token,
		chunks = [],
		headers,
		...options
	}: LocalRequestOptions = {},
) {
	const response = await new Promise<{
		status: number | undefined;
		headers: import("node:http").IncomingHttpHeaders;
		body: string;
	}>((resolve, reject) => {
		const outgoing = request(
			{
				hostname: "127.0.0.1",
				port: service.port,
				path,
				signal: AbortSignal.timeout(5000),
				headers: {
					...(token === false ? {} : { [TOKEN_HEADER]: token }),
					...headers,
				},
				...options,
			},
			(incoming) => {
				const body: Buffer[] = [];
				incoming.on("data", (chunk: Buffer) => body.push(chunk));
				incoming.on("error", reject);
				incoming.on("end", () =>
					resolve({
						status: incoming.statusCode,
						headers: incoming.headers,
						body: Buffer.concat(body).toString("utf8"),
					}),
				);
			},
		);
		outgoing.on("error", reject);
		for (const chunk of chunks) outgoing.write(chunk);
		outgoing.end();
	});
	withoutCors(Object.keys(response.headers));
	expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
	return response;
}

export function deadline<T>(
	promise: Promise<T>,
	label: string,
	ms = 5000,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Timed out waiting for ${label}`)),
			ms,
		);
	});
	return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}
