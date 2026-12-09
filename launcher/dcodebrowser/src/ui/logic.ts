// The management page's logic, free of the DOM: what it sends, how it reads
// the service's answers and events. The service checks everything again.

export const AGAIN = "连不上 DCodeBrowser 服务，请重新运行 `dcodebrowser ui`。";
const TOKEN_HEADER = "X-DCodeBrowser-Token";
const TOKEN_KEY = "dcodebrowserToken";

export type State = "stopped" | "starting" | "running" | "stopping";

export interface Exit {
	ip: string;
	country: string;
	timezone: string;
}

/** An environment as `GET /api/environments` shows it: no password. */
export interface Environment {
	id: string;
	name: string;
	memo: string;
	createdAt: string;
	lastUsedAt: string | null;
	proxy: { server: string; username?: string; bypass?: string } | false;
	os: string;
	exit: Exit;
	state: State;
	canvasNoise: boolean;
}

export interface EnvironmentEvent {
	id: string;
	state: State;
	exit?: Exit;
	warning?: string;
	/** The list itself changed: it is read again. */
	change?: "created" | "updated" | "deleted";
}

export interface ProxyForm {
	scheme: "direct" | "http" | "https" | "socks5";
	host: string;
	port: string;
	username: string;
	password: string;
}

export interface EnvironmentForm {
	name: string;
	memo: string;
	proxy: ProxyForm;
	os: string;
	locale: string;
	width: string;
	height: string;
	canvasNoise: boolean;
}

const decoded = (value: string) => {
	try {
		return decodeURIComponent(value);
	} catch {
		// A password given raw may hold a `%` that encodes nothing.
		return value;
	}
};

type Scheme = Exclude<ProxyForm["scheme"], "direct">;

/**
 * `host:port[:username:password]`, the form proxy sellers hand out. It names
 * no scheme, so the one the form already has is kept.
 */
function splitColons(address: string, scheme: Scheme) {
	const match =
		/^([a-z0-9-]+(?:\.[a-z0-9-]+)*):(\d{1,5})(?::([^:\s]+):(\S+))?$/i.exec(
			address,
		);
	if (!match) return null;
	const [, host, port, username = "", password = ""] = match;
	if (Number(port) < 1 || Number(port) > 65535) return null;
	return { scheme, host, port, username, password };
}

/**
 * `scheme://[account@]host[:port]` as the form's fields, read by the URL
 * parser so the host is the address's own authority, or the colon form
 * with `scheme`; null for anything else.
 */
export function splitProxy(text: string, scheme: Scheme = "http") {
	const address = text.trim();
	if (!address.includes("://")) return splitColons(address, scheme);
	// URL normalizes paths such as `/x/..` to `/`.
	if (!/^(https?|socks5h?):\/\/[^/\\?#]+\/?$/i.test(address)) return null;
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return null;
	}
	const host = url.hostname.startsWith("[")
		? url.hostname
		: decoded(url.hostname);
	if (!host || (!host.startsWith("[") && /[\s/\\?#@:%]/.test(host)))
		return null;
	const protocol = url.protocol.slice(0, -1);
	return {
		scheme: (protocol === "socks5h" ? "socks5" : protocol) as Scheme,
		host,
		// The URL parser drops an http(s) address's default port.
		port: url.port || ({ http: "80", https: "443" }[protocol] ?? ""),
		username: decoded(url.username),
		password: decoded(url.password),
	};
}

export const proxyLabel = (saved: Environment["proxy"]): string =>
	saved ? saved.server : "直连";

/** A saved proxy as the form shows it. The password is never known here. */
export function proxyForm(saved: Environment["proxy"]): ProxyForm {
	const empty = { host: "", port: "", username: "", password: "" };
	if (!saved) return { scheme: "direct", ...empty };
	const { server, username = "" } = saved;
	// The core reads a server without a scheme as http.
	const parts = splitProxy(
		server.includes("://") ? server : `http://${server}`,
	);
	return {
		scheme: parts?.scheme ?? "http",
		host: parts?.host ?? server,
		port: parts?.port ?? "",
		username,
		password: "",
	};
}

/**
 * The request's `proxy`. The account goes in its own fields, as the service
 * refuses it inside `server`, and a blank one is left out: only a missing
 * password lets the service keep the saved one.
 */
export function proxyBody(
	{ scheme, host, port, username, password }: ProxyForm,
	bypass?: string,
) {
	if (scheme === "direct") return false;
	let name = host.trim();
	if (name.split(":").length > 2 && !name.startsWith("[")) name = `[${name}]`;
	return {
		server: `${scheme}://${name}${port.trim() ? `:${port.trim()}` : ""}`,
		...(username ? { username } : {}),
		...(password ? { password } : {}),
		...(bypass === undefined ? {} : { bypass }),
	};
}

export function createBody(form: EnvironmentForm) {
	const { name, memo, proxy, os, width, height } = form;
	const locales = form.locale.split(/[,，\s]+/).filter(Boolean);
	if (!width !== !height) throw new Error("窗口的宽和高要么都填，要么都留空。");
	return {
		name,
		memo,
		proxy: proxyBody(proxy),
		...(os ? { os } : {}),
		...(locales.length
			? { locale: locales.length === 1 ? locales[0] : locales }
			: {}),
		...(width ? { window: [Number(width), Number(height)] } : {}),
		...(form.canvasNoise ? { canvasNoise: true } : {}),
	};
}

/**
 * Only what changed since the form was opened: an unchanged proxy sent again
 * would be refused while running, and costs an exit lookup while stopped.
 */
export function editBody(opened: Environment, form: EnvironmentForm) {
	const before = proxyForm(opened.proxy);
	const proxyChanged = (Object.keys(before) as (keyof ProxyForm)[]).some(
		(key) => before[key] !== form.proxy[key],
	);
	const { bypass } = opened.proxy || {};
	return {
		...(form.name === opened.name ? {} : { name: form.name }),
		...(form.memo === opened.memo ? {} : { memo: form.memo }),
		...(proxyChanged ? { proxy: proxyBody(form.proxy, bypass) } : {}),
		...(form.canvasNoise === opened.canvasNoise
			? {}
			: { canvasNoise: form.canvasNoise }),
	};
}

export class ServiceLost extends Error {
	constructor() {
		super(AGAIN);
	}
}

export class ApiError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

const ADVICE: Record<string, string> = {
	moved: "出口的国家或时区和这个环境的身份对不上，请改为新建一个环境。",
	"in-use": "这个环境正被另一个浏览器占用，请关掉它再试。",
};

/** What to show for a failure: a message, never a stack. */
export function errorText(error: unknown): string {
	if (error instanceof ApiError && Object.hasOwn(ADVICE, error.code))
		return `${ADVICE[error.code]}\n${error.message}`;
	return error instanceof Error ? error.message : String(error);
}

export type Api = <T = unknown>(
	method: string,
	path: string,
	body?: unknown,
) => Promise<T>;

/** A request with the token; the raw response, so the events can be streamed. */
export async function request(
	fetcher: typeof fetch,
	token: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<Response> {
	let response: Response;
	try {
		response = await fetcher(path, {
			method,
			headers: {
				[TOKEN_HEADER]: token,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	} catch {
		throw new ServiceLost();
	}
	if (response.ok) return response;
	// A token this service does not know is an earlier service's.
	if (response.status === 401) throw new ServiceLost();
	const answer = await response.json().catch(() => null);
	throw new ApiError(
		answer?.error?.code ?? "",
		answer?.error?.message ?? `HTTP ${response.status}`,
	);
}

export function createApi(fetcher: typeof fetch, token: string): Api {
	return async (method, path, body) => {
		const response = await request(fetcher, token, method, path, body);
		if (response.status === 204) return undefined as never;
		try {
			return await response.json();
		} catch {
			throw new ServiceLost();
		}
	};
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether the service has routes for `id`: an unreadable entry's may be any name. */
export const isId = (id: string): boolean => ID.test(id);

export const environmentPath = (
	id: string,
	action?: "check" | "launch" | "stop",
) => `/api/environments/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;

/**
 * The token for this tab: from the one-time code in the fragment, which is
 * dropped from the address bar and the history, or from before a reload.
 */
export async function takeToken({
	location,
	history,
	storage,
	fetcher,
}: {
	location: { hash: string; pathname: string };
	history: Pick<History, "replaceState">;
	/** Read late: where storage is denied, reading `sessionStorage` throws. */
	storage: () => Pick<Storage, "getItem" | "setItem">;
	fetcher: typeof fetch;
}): Promise<string | null> {
	const code = new URLSearchParams(location.hash.slice(1)).get("code");
	history.replaceState(null, "", location.pathname);
	try {
		const store = storage();
		if (code) {
			const response = await fetcher("/api/session", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code }),
			});
			if (response.ok)
				store.setItem(TOKEN_KEY, (await response.json()).token as string);
		}
		return store.getItem(TOKEN_KEY);
	} catch {
		return null;
	}
}

/**
 * Launch, asking `confirm` about changed host facts. Null when it declines;
 * a fact that changes again is asked about again.
 */
export async function launch(
	api: Api,
	id: string,
	confirm: (keys: string[]) => Promise<boolean>,
): Promise<{ state: State; exit: Exit } | null> {
	let body: { confirmDrift?: string[] } = {};
	for (;;) {
		const answer = await api<
			{ state: State; exit: Exit } | { needsConfirm: string[] }
		>("POST", environmentPath(id, "launch"), body);
		if (!("needsConfirm" in answer)) return answer;
		if (!(await confirm(answer.needsConfirm))) return null;
		body = { confirmDrift: answer.needsConfirm };
	}
}

/** The events of `GET /api/events`, until its stream ends. */
export async function readEvents(
	stream: ReadableStream<Uint8Array>,
	onEvent: (event: EnvironmentEvent) => void,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		buffer += decoder.decode(value, { stream: true });
		const blocks = buffer.split("\n\n");
		buffer = blocks.pop() ?? "";
		// A comment, such as the heartbeat, has no data line.
		for (const block of blocks)
			if (block.startsWith("data: ")) onEvent(JSON.parse(block.slice(6)));
	}
}
