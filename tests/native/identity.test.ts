import { createIdentity } from "dcodebrowser";
import { utilsDeps } from "dcodebrowser/dcodebrowser/utils.js";
import { Geolocation, Locale } from "dcodebrowser/locales.js";
import type { Page } from "playwright-core";
import { expect, vi } from "vitest";
import { test, withIdentitySeed } from "../browser.js";

async function readIdentity(page: Page) {
	const url = "https://identity.test/";
	await page.route(url, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<title>Identity</title>",
		}),
	);
	await page.goto(url);
	return page.evaluate(() => ({
		userAgent: navigator.userAgent,
		platform: navigator.platform,
		languages: [...navigator.languages],
		hardwareConcurrency: navigator.hardwareConcurrency,
		deviceMemory: (navigator as Navigator & { deviceMemory: number })
			.deviceMemory,
		screen: {
			width: screen.width,
			height: screen.height,
			availWidth: screen.availWidth,
			availHeight: screen.availHeight,
			colorDepth: screen.colorDepth,
		},
		devicePixelRatio,
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
	}));
}

test("replays a saved identity across two browser launches", async ({
	run,
}) => {
	const place = new Geolocation(
		new Locale("fr", "FR", "Latn"),
		2.35,
		48.85,
		"Europe/Paris",
	);
	const ip = vi
		.spyOn(utilsDeps, "freshPublicIp")
		.mockResolvedValue("203.0.113.7");
	vi.spyOn(utilsDeps, "getGeolocation").mockResolvedValue(place);
	vi.spyOn(utilsDeps, "geoipAllowed").mockImplementation(() => {});
	vi.spyOn(utilsDeps, "publicIpv6").mockResolvedValue(null);
	const probe = vi.spyOn(utilsDeps, "hostGpu");
	const download = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(
			new Error(
				"Install the cached fpgen model before running the native identity test",
			),
		);
	try {
		const { executable_path, os } = run.options();
		const identity = await withIdentitySeed(4, () =>
			createIdentity({ executable_path, os }),
		);
		expect(download).not.toHaveBeenCalled();
		expect(probe).toHaveBeenCalledExactlyOnceWith(
			executable_path,
			true,
			expect.any(Object),
		);

		const first = await run.page(readIdentity, { identity });
		const second = await run.page(readIdentity, { identity });
		expect(second).toEqual(first);
		expect(first.timezone).toBe(identity.timezone);
		expect(first.languages).toEqual(identity.locale);
		expect(first.deviceMemory).toEqual(expect.any(Number));
		expect(ip).toHaveBeenCalledTimes(3);
	} finally {
		vi.restoreAllMocks();
	}
});
