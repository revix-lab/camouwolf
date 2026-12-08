import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const script = await readFile(
	new URL("../data/ui/app.js", import.meta.url),
	"utf8",
);

it.each([
	"fetch rejection",
	"storage failure",
	"success",
] as const)("reports the service UI state after %s", async (outcome) => {
	const status = { textContent: "Connecting" };
	const location = { pathname: "/", hash: "#code=fixture-code" };
	const replaceState = vi.fn((_state, _title, pathname: string) => {
		location.pathname = pathname;
		location.hash = "";
	});
	const stored = new Map<string, string>();
	const setItem = vi.fn((key: string, value: string) => {
		if (outcome === "storage failure") throw new Error("Storage unavailable");
		stored.set(key, value);
	});
	const fetch = vi.fn(async (pathname: string) => {
		if (outcome === "fetch rejection") throw new Error("Connection failed");
		switch (pathname) {
			case "/api/session":
				return { ok: true, json: async () => ({ token: "fixture-token" }) };
			case "/api/health":
				return { ok: true };
			default:
				throw new Error("Unexpected request");
		}
	});
	const document = {
		getElementById: (id: string) => (id === "status" ? status : null),
	};
	const completion = runInNewContext(script, {
		URLSearchParams,
		document,
		location,
		history: { replaceState },
		sessionStorage: {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem,
		},
		fetch,
	});
	await Promise.resolve(completion).catch(() => undefined);

	expect(status.textContent).toBe(
		outcome === "success"
			? "The Camouwolf service is running."
			: "Could not reach the Camouwolf service. Run `camouwolf ui` again.",
	);
	expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/");
	expect(location.hash).toBe("");
	expect(fetch).toHaveBeenCalledWith("/api/session", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: "fixture-code" }),
	});
	if (outcome === "success") {
		expect(stored.get("camouwolfToken")).toBe("fixture-token");
		expect(fetch).toHaveBeenNthCalledWith(2, "/api/health", {
			headers: { "X-Camouwolf-Token": "fixture-token" },
		});
	} else {
		expect(stored.size).toBe(0);
		expect(fetch).toHaveBeenCalledTimes(1);
	}
});
