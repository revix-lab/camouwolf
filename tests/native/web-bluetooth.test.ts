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
	const controllers = profile.SPBluetoothDataType as
		| { controller_properties?: { controller_state?: string } }[]
		| undefined;
	// This proves macOS has a powered controller while the page reports none.
	// It does not show whether the browser queried the controller.
	expect(
		controllers?.some(
			({ controller_properties }) =>
				controller_properties?.controller_state === "attrib_on",
		),
		"macOS did not report a powered Bluetooth controller",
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
