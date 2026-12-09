import { expect, it, vi } from "vitest";
import {
	AGAIN,
	type Api,
	createApi,
	createBody,
	type Environment,
	type EnvironmentEvent,
	type EnvironmentForm,
	editBody,
	errorText,
	launch,
	proxyForm,
	readEvents,
	splitProxy,
	takeToken,
} from "../src/ui/logic.js";

it.each([
	[
		"https://fixture%40user:pass%3Aword@proxy.invalid:443",
		{
			scheme: "https",
			host: "proxy.invalid",
			port: "443",
			username: "fixture@user",
			password: "pass:word",
		},
	],
	[
		"socks5h://fixture:raw%password@[2001:db8::1]:1080",
		{
			scheme: "socks5",
			host: "[2001:db8::1]",
			port: "1080",
			username: "fixture",
			password: "raw%password",
		},
	],
	["not a proxy", null],
	["ftp://proxy.invalid:21", null],
])("splits pasted proxy address %s", (text, expected) => {
	expect(splitProxy(text)).toEqual(expected);
});

it("reads host:port:username:password with the scheme the form has", () => {
	expect(splitProxy(" 192.0.2.10:40445:FIXTUSER:pa:ss ", "socks5")).toEqual({
		scheme: "socks5",
		host: "192.0.2.10",
		port: "40445",
		username: "FIXTUSER",
		password: "pa:ss",
	});
	expect(splitProxy("proxy.invalid:8080")).toEqual({
		scheme: "http",
		host: "proxy.invalid",
		port: "8080",
		username: "",
		password: "",
	});
	for (const input of [
		"proxy.invalid",
		"proxy.invalid:0",
		"proxy.invalid:65536",
		"proxy.invalid:8080:user",
		"proxy.invalid:8080:user:",
		"proxy.invalid:http",
		"user:pass@proxy.invalid:8080",
		"proxy invalid:8080",
		"2001:db8::1:1080",
	]) {
		expect.soft(splitProxy(input), input).toBeNull();
	}
});

it("accepts only a proxy authority with an explicit supported scheme", () => {
	for (const input of [
		"http:proxy.invalid",
		"http:///proxy.invalid",
		"http://real.invalid/x@other.invalid:80",
		"http://real.invalid/x/..",
		"http://proxy.invalid?",
		"https://proxy.invalid#fragment",
	]) {
		expect.soft(splitProxy(input), input).toBeNull();
	}
	expect.soft(splitProxy("http://proxy.invalid/")).toMatchObject({
		host: "proxy.invalid",
		port: "80",
	});
	expect
		.soft(splitProxy("https://proxy.invalid"))
		.toMatchObject({ port: "443" });
	expect(proxyForm({ server: "proxy.invalid:8080" })).toMatchObject({
		scheme: "http",
		host: "proxy.invalid",
		port: "8080",
	});
});

const opened: Environment = {
	id: "fixture-id",
	name: "Saved environment",
	memo: "",
	createdAt: "2026-01-01T00:00:00Z",
	lastUsedAt: null,
	proxy: {
		server: "http://proxy.invalid:8080",
		username: "fixture",
		bypass: "localhost",
	},
	os: "macos",
	exit: { ip: "203.0.113.7", country: "FR", timezone: "Europe/Paris" },
	state: "stopped",
	canvasNoise: false,
};
const form: EnvironmentForm = {
	name: opened.name,
	memo: opened.memo,
	proxy: proxyForm(opened.proxy),
	os: "",
	locale: "",
	width: "",
	height: "",
	canvasNoise: false,
};

it("sends the canvas switch only when checked at creation or changed in an edit", () => {
	const off = { ...form, canvasNoise: false };
	const on = { ...form, canvasNoise: true };
	expect(createBody(off)).not.toHaveProperty("canvasNoise");
	expect.soft(createBody(on)).toMatchObject({ canvasNoise: true });
	expect(editBody({ ...opened, canvasNoise: false }, off)).toEqual({});
	expect
		.soft(editBody({ ...opened, canvasNoise: false }, on))
		.toEqual({ canvasNoise: true });
	expect(editBody({ ...opened, canvasNoise: true }, on)).toEqual({});
	expect(editBody({ ...opened, canvasNoise: true }, off)).toEqual({
		canvasNoise: false,
	});
});

it("creates with separate proxy credentials and a complete numeric window size", () => {
	expect(
		createBody({
			...form,
			proxy: { ...form.proxy, host: "2001:db8::1", password: "raw%password" },
			width: "1280",
			height: "720",
		}),
	).toEqual({
		name: form.name,
		memo: form.memo,
		proxy: {
			server: "http://[2001:db8::1]:8080",
			username: "fixture",
			password: "raw%password",
		},
		window: [1280, 720],
	});
	expect(createBody(form).proxy).toEqual({
		server: "http://proxy.invalid:8080",
		username: "fixture",
	});
	expect(createBody({ ...form, proxy: proxyForm(false) })).toEqual({
		name: form.name,
		memo: form.memo,
		proxy: false,
	});
});

it.each([
	"width",
	"height",
])("refuses a window with only its %s", (dimension) => {
	expect(() => createBody({ ...form, [dimension]: "720" })).toThrow("窗口");
});

it("edits only changed fields and keeps the bypass when changing a proxy", () => {
	expect(
		editBody(opened, { ...form, name: "Renamed", memo: "Changed" }),
	).toEqual({
		name: "Renamed",
		memo: "Changed",
	});
	expect(
		editBody(opened, { ...form, proxy: { ...form.proxy, port: "9090" } }),
	).toEqual({
		proxy: {
			server: "http://proxy.invalid:9090",
			username: "fixture",
			bypass: "localhost",
		},
	});
	expect(editBody(opened, { ...form, proxy: proxyForm(false) })).toEqual({
		proxy: false,
	});
});

it.each([
	"success",
	"fetch rejection",
	"storage failure",
] as const)("drops the code fragment before exchanging it on %s", async (outcome) => {
	const location = { pathname: "/", hash: "#code=fixture-code" };
	const replaceState = vi.fn(() => {
		location.hash = "";
	});
	const saved = new Map<string, string>();
	const storage = {
		getItem: (key: string) => saved.get(key) ?? null,
		setItem: (key: string, value: string) => {
			if (outcome === "storage failure") throw new Error("Storage unavailable");
			saved.set(key, value);
		},
	};
	const fetcher = vi.fn(async () => {
		expect(location.hash).toBe("");
		if (outcome === "fetch rejection") throw new Error("Connection failed");
		return Response.json({ token: "fixture-token" });
	});
	const args = {
		location,
		history: { replaceState },
		storage: () => storage,
		fetcher,
	};
	const exchange = takeToken(args);
	expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/");
	expect(location.hash).toBe("");
	expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/session", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: "fixture-code" }),
	});
	if (outcome === "success") {
		await expect(exchange).resolves.toBe("fixture-token");
		expect(saved.get("dcodebrowserToken")).toBe("fixture-token");
		await expect(takeToken(args)).resolves.toBe("fixture-token");
		expect(fetcher).toHaveBeenCalledTimes(1);
	} else {
		await expect(exchange).resolves.toBeNull();
		expect(saved.size).toBe(0);
	}
});

it("launches after confirming and asks again when the drift changes", async () => {
	const running = { state: "running", exit: opened.exit };
	const api = vi
		.fn<Api>()
		.mockResolvedValueOnce({ needsConfirm: ["fonts"] })
		.mockResolvedValueOnce({ needsConfirm: ["screen"] })
		.mockResolvedValueOnce(running);
	const confirm = vi.fn(async () => true);
	const path = "/api/environments/fixture-id/launch";
	await expect(launch(api, opened.id, confirm)).resolves.toEqual(running);
	expect(confirm.mock.calls).toEqual([[["fonts"]], [["screen"]]]);
	expect(api.mock.calls).toEqual([
		["POST", path, {}],
		["POST", path, { confirmDrift: ["fonts"] }],
		["POST", path, { confirmDrift: ["screen"] }],
	]);
});

it("gives up launching when confirmation is declined", async () => {
	const api = vi.fn<Api>().mockResolvedValueOnce({ needsConfirm: ["fonts"] });
	const confirm = vi.fn(async () => false);
	await expect(launch(api, opened.id, confirm)).resolves.toBeNull();
	expect(confirm).toHaveBeenCalledExactlyOnceWith(["fonts"]);
	expect(api).toHaveBeenCalledTimes(1);
});

it.each([
	["moved", "出口的国家或时区和这个环境的身份对不上，请改为新建一个环境。\n"],
	["in-use", "这个环境正被另一个浏览器占用，请关掉它再试。\n"],
	["failed", ""],
])("shows the server message for %s without a stack", async (code, advice) => {
	const message = "Fixture service error.";
	const api = createApi(
		async () => Response.json({ error: { code, message } }, { status: 409 }),
		"fixture-token",
	);
	await expect(api("GET", "/api/environments").catch(errorText)).resolves.toBe(
		advice + message,
	);
});

it.each([
	[
		"a fetch rejection",
		async () => {
			throw new Error("Network error");
		},
	],
	["HTTP 401", async () => new Response(null, { status: 401 })],
] as const)("reports service loss after %s", async (_, fetcher) => {
	const api = createApi(fetcher, "fixture-token");
	await expect(api("GET", "/api/environments").catch(errorText)).resolves.toBe(
		AGAIN,
	);
});

it("reads event frames across byte boundaries and ignores heartbeats", async () => {
	const starting: EnvironmentEvent = { id: opened.id, state: "starting" };
	const running: EnvironmentEvent = {
		...starting,
		state: "running",
		warning: "共享出口",
	};
	const encode = (text: string) => new TextEncoder().encode(text);
	const first = `data: ${JSON.stringify(starting)}\n\n`;
	const second = `: heartbeat\n\ndata: ${JSON.stringify(running)}\n\n`;
	const bytes = encode(first + second);
	const insideWarning =
		encode(first + second.slice(0, second.indexOf("共"))).length + 1;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.slice(0, first.length - 1));
			controller.enqueue(bytes.slice(first.length - 1, insideWarning));
			controller.enqueue(bytes.slice(insideWarning));
			controller.close();
		},
	});
	const onEvent = vi.fn();
	await readEvents(stream, onEvent);
	expect(onEvent.mock.calls).toEqual([[starting], [running]]);
});
