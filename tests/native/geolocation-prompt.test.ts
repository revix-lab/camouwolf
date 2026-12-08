import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";
import { test } from "../browser.js";

async function withOrigin(fn: (url: string) => Promise<void>) {
	const server = createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/html" });
		res.end("<!doctype html><title>geo</title>");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	try {
		await fn(`http://127.0.0.1:${port}/`);
	} finally {
		server.close();
	}
}

test("geolocation permission defaults to prompt on a fresh page", async ({
	run,
}) => {
	await withOrigin(async (url) => {
		const browser = await run.launch({
			i_know_what_im_doing: true,
			config: {
				"geolocation:latitude": 35.6762,
				"geolocation:longitude": 139.6503,
			},
		});
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto(url);

		const state = await page.evaluate(
			async () =>
				(await navigator.permissions.query({ name: "geolocation" })).state,
		);
		expect(state).toBe("prompt");

		await context.grantPermissions(["geolocation"]);
		const coords = await page.evaluate(
			() =>
				new Promise<{ latitude: number; longitude: number }>(
					(resolve, reject) =>
						navigator.geolocation.getCurrentPosition(
							(pos) =>
								resolve({
									latitude: pos.coords.latitude,
									longitude: pos.coords.longitude,
								}),
							(err) => reject(new Error(err.message)),
						),
				),
		);
		expect(coords).toEqual({
			latitude: 35.6762,
			longitude: 139.6503,
		});
	});
});
