import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ServiceState } from "dcodebrowser/dcodebrowser/service.js";
import { serviceRequest } from "dcodebrowser/dcodebrowser/service-cli.js";
import type { Browser, Page } from "playwright-core";
import { expect } from "vitest";
import * as uiLogic from "../../launcher/dcodebrowser/src/ui/logic.js";
import { test as browserTest } from "../browser.js";
import { startDaemon } from "./service-daemon.js";

const test = browserTest.extend<{
	management: {
		page: Page;
		browser: Browser;
		daemon: Awaited<ReturnType<typeof startDaemon>>;
	};
}>({
	management: async ({ run }, use) => {
		const daemon = await startDaemon(run);
		try {
			await run.page((page, browser) => use({ page, browser, daemon }));
		} finally {
			await daemon.close();
		}
	},
});

async function signIn(page: Page, state: ServiceState) {
	page.setDefaultTimeout(8_000);
	const session = await serviceRequest(state, "POST", "/api/session/code");
	expect(session.status).toBe(200);
	const code = (session.body as { code?: string })?.code;
	if (!code) throw new Error("Expected a sign-in code");

	const url = `http://127.0.0.1:${state.port}/`;
	await page.goto(`${url}#code=${encodeURIComponent(code)}`);
	return url;
}

async function create(page: Page, name: string) {
	await page.locator("#new").click();
	await page.locator("#name").fill(name);
	await page.locator("#save").click();
	const row = page.locator("#rows tr").filter({ hasText: name });
	await row.waitFor();
	return row;
}

test("manages a direct environment through the page", async ({
	management: { page, daemon },
}) => {
	const errors: Error[] = [];
	page.on("pageerror", (error) => errors.push(error));
	const url = await signIn(page, daemon.state);
	const row = await create(page, "Direct fixture");
	expect(page.url()).toBe(url);
	expect(await row.textContent()).toContain("直连");
	expect(await row.getAttribute("data-state")).toBe("stopped");

	await row.getByRole("button", { name: "编辑" }).click();
	await page.locator("#check").click();
	await page
		.locator("#exit")
		.getByText("203.0.113.7", { exact: true })
		.waitFor();
	expect(await page.locator("#exit").textContent()).toContain("Europe/Paris");
	await page.locator("#back").click();

	await row.getByRole("button", { name: "启动" }).click();
	await expect
		.poll(() => row.getAttribute("data-state"), { timeout: 15_000 })
		.toBe("running");
	await row.getByRole("button", { name: "关闭" }).click();
	await expect
		.poll(() => row.getAttribute("data-state"), { timeout: 15_000 })
		.toBe("stopped");

	await row.getByRole("button", { name: "删除" }).click();
	await page.locator("#confirm-ok").click();
	await row.waitFor({ state: "detached" });
	expect(await page.locator("#error").isVisible()).toBe(false);
	expect(await page.locator("#lost").isVisible()).toBe(false);
	expect(errors).toEqual([]);
});

test("erases invalid paste and blocks create until corrected or dismissed", async ({
	management: { page, daemon },
}) => {
	const posts: unknown[] = [];
	page.on("request", (request) => {
		if (
			request.method() === "POST" &&
			request.url().endsWith("/api/environments")
		)
			posts.push(request.postDataJSON());
	});
	await signIn(page, daemon.state);
	await page.locator("#new").click();
	await page.locator("#name").fill("Paste fixture");

	const raw = "ftp://fixture:raw-paste-marker@proxy.invalid";
	const paste = page.locator("#paste");
	const feedback = page.locator("#paste-error");
	const form = page.locator("#form-view");
	await paste.evaluate((input, text) => {
		const clipboardData = new DataTransfer();
		clipboardData.setData("text/plain", text);
		input.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
	}, raw);
	await feedback.waitFor();
	expect.soft(await paste.inputValue()).toBe("");
	expect.soft(await page.locator("body").innerText()).not.toContain(raw);

	await page.locator("#save").click();
	await page.waitForFunction(
		() =>
			!document.getElementById("error")?.hidden ||
			document.getElementById("form-view")?.hidden,
	);
	expect.soft(posts).toEqual([]);
	expect(await form.isVisible()).toBe(true);

	await page.locator('label:has(input[value="http"])').click();
	await feedback.waitFor({ state: "hidden" });
	await paste.fill(raw);
	await paste.press("Tab");
	await feedback.waitFor();
	await page.locator("#host").fill("proxy.invalid");
	await feedback.waitFor({ state: "hidden" });
	await paste.fill(raw);
	await paste.press("Tab");
	await feedback.waitFor();
	await page.locator("#paste-dismiss").click();
	await feedback.waitFor({ state: "hidden" });
	await page.locator("#save").click();
	await page
		.locator("#rows")
		.getByText("Paste fixture", { exact: true })
		.waitFor();
	expect(posts).toEqual([
		expect.objectContaining({
			proxy: { server: "http://proxy.invalid" },
		}),
	]);
});

test("ignores a system proxy reply after closing or replacing its form", async ({
	management: { page, daemon },
}) => {
	await page.addInitScript(() => {
		const fetcher = window.fetch.bind(window);
		window.fetch = (path, init) => {
			if (path !== "/api/system-proxy") return fetcher(path, init);
			return new Promise<Response>((resolve) => {
				document.addEventListener(
					"fixture-proxy-reply",
					() => {
						const response = new Response();
						response.json = async () => ({
							proxies: [{ scheme: "http", host: "stale.invalid", port: 8080 }],
						});
						resolve(response);
					},
					{ once: true },
				);
			});
		};
	});
	await signIn(page, daemon.state);

	for (const reopen of [false, true]) {
		await page.locator("#new").click();
		await page.locator("#system-proxy").click();
		await page.locator("#cancel").click();
		if (reopen) await page.locator("#new").click();

		await page.evaluate(async () => {
			document.dispatchEvent(new Event("fixture-proxy-reply"));
			await new Promise(requestAnimationFrame);
		});
		expect.soft(await page.locator("#host").inputValue()).toBe("");
		expect
			.soft(await page.locator('input[value="direct"]').isChecked())
			.toBe(true);
	}
});

test("only offers delete for unreadable UUID entries and encodes environment paths", async ({
	management: { page, daemon },
}) => {
	const id = randomUUID();
	const invalid = "broken%entry";
	for (const name of [id, invalid])
		await mkdir(join(daemon.root, "environments", name), {
			mode: 0o700,
			recursive: true,
		});
	await signIn(page, daemon.state);
	const rows = page.locator("#unreadable-rows li");
	await rows.filter({ hasText: invalid }).waitFor();
	expect
		.soft(await rows.filter({ hasText: invalid }).getByRole("button").count())
		.toBe(0);
	expect(
		await rows
			.filter({ hasText: id })
			.getByRole("button", { name: "删除" })
			.isVisible(),
	).toBe(true);
	expect(uiLogic.environmentPath?.("broken/id?#", "check")).toBe(
		"/api/environments/broken%2Fid%3F%23/check",
	);
});

test("retains a checked exit after a memo save and drops it after a proxy change", async ({
	management: { page, daemon },
}) => {
	await page.route("**/api/environments/*/check", (route) =>
		route.fulfill({
			json: {
				ip: "203.0.113.8",
				country: "FR",
				timezone: "Europe/Paris",
				verdict: "ip-changed",
			},
		}),
	);
	await signIn(page, daemon.state);
	const row = await create(page, "Exit fixture");
	const edit = row.getByRole("button", { name: "编辑" });

	await edit.click();
	await page.locator("#check").click();
	await page
		.locator("#exit")
		.getByText("203.0.113.8", { exact: true })
		.waitFor();
	await page.locator("#memo").fill("Updated memo");
	await page.locator("#save").click();
	await row.getByText("Updated memo", { exact: true }).waitFor();
	expect.soft(await row.textContent()).toContain("203.0.113.8");

	await edit.click();
	await page.locator("#paste").fill("http://proxy.invalid:8080");
	await page.locator("#paste").press("Tab");
	await page.locator("#save").click();
	await row.getByText("http://proxy.invalid:8080", { exact: true }).waitFor();
	expect(await row.textContent()).toContain("203.0.113.7");
	expect(await row.textContent()).not.toContain("203.0.113.8");
});

test("reflects another page's creates, renames, and deletes without reloading", async ({
	management: { page, browser, daemon },
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(document, "hidden", { get: () => false });
	});
	await signIn(page, daemon.state);
	await page.locator("#new").waitFor();
	const navigations: string[] = [];
	page.on("framenavigated", (frame) => navigations.push(frame.url()));
	const editor = await browser.newPage();
	try {
		await signIn(editor, daemon.state);
		const row = await create(editor, "Before rename");
		const observed = page.locator("#rows tr");
		await observed.getByText("Before rename", { exact: true }).waitFor();

		await row.getByRole("button", { name: "编辑" }).click();
		await editor.locator("#name").fill("After rename");
		await editor.locator("#save").click();
		const renamed = editor
			.locator("#rows tr")
			.filter({ hasText: "After rename" });
		await renamed.waitFor();
		await observed.getByText("After rename", { exact: true }).waitFor();

		await renamed.getByRole("button", { name: "删除" }).click();
		await editor.locator("#confirm-ok").click();
		await renamed.waitFor({ state: "detached" });
		await observed.waitFor({ state: "detached" });
		expect(navigations).toEqual([]);
	} finally {
		await editor.context().close();
	}
});

test("clears the sign-in fragment before handling a denied storage read", async ({
	management: { page, daemon },
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "sessionStorage", {
			get() {
				throw new DOMException("Fixture storage denial", "SecurityError");
			},
		});
	});
	const url = await signIn(page, daemon.state);
	await page.locator("#connecting").waitFor({ state: "hidden" });
	expect.soft(page.url() === url, "sign-in fragment was cleared").toBe(true);
	const lost = page.locator("#lost");
	expect.soft(await lost.isVisible()).toBe(true);
	expect.soft(await lost.innerText()).toContain("dcodebrowser ui");
	expect(await page.locator("#error").isVisible()).toBe(false);
});

test("opens event streams only while visible and refreshes the list on return", async ({
	management: { page, daemon },
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(document, "hidden", {
			get: () => document.documentElement.dataset.visibility !== "visible",
		});
	});
	const setVisible = (visible: boolean) =>
		page.evaluate((show) => {
			document.documentElement.dataset.visibility = show ? "visible" : "hidden";
			document.dispatchEvent(new Event("visibilitychange"));
		}, visible);
	const events = (request: { url(): string }) =>
		request.url().endsWith("/api/events");
	let streams = 0;
	page.on("request", (request) => {
		if (events(request)) streams++;
	});
	await signIn(page, daemon.state);
	await page.locator("#new").waitFor();
	expect(streams).toBe(0);

	for (const count of [1, 2]) {
		const connected = page.waitForResponse(events);
		const refreshed = page.waitForResponse((response) =>
			response.url().endsWith("/api/environments"),
		);
		await setVisible(true);
		const stream = await connected;
		expect(stream.status()).toBe(200);
		expect((await refreshed).status()).toBe(200);
		expect(streams).toBe(count);

		const aborted = page.waitForEvent(
			"requestfailed",
			(request) => request === stream.request(),
		);
		await setVisible(false);
		await aborted;
		expect(await page.locator("#lost").isVisible()).toBe(false);
	}
});
