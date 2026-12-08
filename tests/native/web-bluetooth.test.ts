import { execFileSync } from "node:child_process";
import { expect } from "vitest";
import { test } from "../browser.js";

test("0019 does not expose the Apple Silicon host's Bluetooth adapter", async ({
	run,
}) => {
	const profile = JSON.parse(
		execFileSync(
			"/usr/sbin/system_profiler",
			["-json", "SPBluetoothDataType"],
			{ encoding: "utf8", timeout: 10_000 },
		),
	);
	const controllers =
		profile.SPBluetoothDataType?.map(
			(entry: Record<string, unknown>) => entry.controller_properties,
		) ?? [];
	expect(
		controllers.some((controller: unknown) => !!controller),
		"macOS did not enumerate a Bluetooth controller",
	).toBe(true);

	await run.page(async (page) => {
		await page.route("https://bluetooth.test/", (route) =>
			route.fulfill({
				body: "<title>Bluetooth</title>",
				contentType: "text/html",
			}),
		);
		await page.goto("https://bluetooth.test/");
		const result = await page.evaluate(`(async () => {
   const availability = await navigator.bluetooth.getAvailability();
   const request = navigator.bluetooth.requestDevice({ acceptAllDevices: true }).then(
     () => "resolved", error => error.name + ": " + error.message);
   return { availability, requestDevice: await Promise.race([
    request, new Promise(resolve => setTimeout(() => resolve("still pending after 5s"), 5000))
   ]) };
  })()`);
		expect(result).toEqual({
			availability: false,
			requestDevice: "NotFoundError: Bluetooth adapter not available.",
		});
	});
});
