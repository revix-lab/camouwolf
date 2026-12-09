import { serviceRequest } from "camouwolf/camouwolf/service-cli.js";
import { expect } from "vitest";
import { test } from "../browser.js";
import { startDaemon } from "./service-daemon.js";

test("manages a direct environment through the page", async ({ run }) => {
	const daemon = await startDaemon(run);
	try {
		await run.page(async (page) => {
			page.setDefaultTimeout(15_000);
			const errors: Error[] = [];
			page.on("pageerror", (error) => errors.push(error));
			const session = await serviceRequest(
				daemon.state,
				"POST",
				"/api/session/code",
			);
			expect(session.status).toBe(200);
			const code = (session.body as { code?: string })?.code;
			if (!code) throw new Error("Expected a sign-in code");

			const url = `http://127.0.0.1:${daemon.state.port}/`;
			await page.goto(`${url}#code=${encodeURIComponent(code)}`);
			await page.locator("#new").click();
			expect(page.url()).toBe(url);
			await page.locator("#name").fill("Direct fixture");
			await page.locator("#save").click();

			const row = page
				.locator("#rows tr")
				.filter({ hasText: "Direct fixture" });
			await row.waitFor({ state: "visible" });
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
	} finally {
		await daemon.close();
	}
});
