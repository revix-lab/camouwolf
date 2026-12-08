import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { test } from "../browser.js";
import { basic, httpProxy, site, siteBody } from "./network-fixture.js";

const credentials = { username: "fixture", password: `päss ${randomUUID()}` };

test.for([
	false,
	true,
])("0050 the browser answers its HTTP proxy, and only it, with proxy:credentials (persistent=%s)", async (persistent, {
	run,
}) => {
	const proxy = await httpProxy(credentials);
	const sites = await site(run.directory);
	try {
		const options = {
			proxy: { server: proxy.url, ...credentials },
			config: { certificatePaths: [sites.ca] },
		};
		const browser = persistent
			? await run.persistent(options)
			: await run.launch(options);
		// The browser's children take their switches from its command line;
		// a short-lived child may be gone before ps reads it.
		expect(
			run
				.arguments(run.processes().roots)
				.some((args) => args.includes(credentials.password)),
			"proxy credential appeared in process arguments",
		).toBe(false);

		const page = await browser.newPage();
		for (const origin of [sites.http, sites.https]) {
			for (let load = 0; load < 2; load++) {
				expect(await (await page.goto(`${origin}/`))?.text()).toBe(siteBody);
				expect(await page.evaluate("window.cached")).toBe(true);
			}
			// The second load takes the script from the HTTP cache, which a
			// driver answering auth challenges would have turned off.
			expect(
				sites.seen.filter(
					(request) => request.origin === origin && request.path === "/cached.js",
				),
			).toHaveLength(1);
		}
		// A login prompt may hold this navigation; the site's log is the answer.
		await page
			.goto(`${sites.http}/private`, { waitUntil: "commit", timeout: 5_000 })
			.catch(() => undefined);
		await expect
			.poll(() => sites.seen.some(({ path }) => path === "/private"))
			.toBe(true);
		await run.close(browser);

		expect(
			sites.seen.filter(
				({ headers }) =>
					headers.authorization || headers["proxy-authorization"],
			),
		).toEqual([]);
		expect(
			new Set(proxy.requests.map(({ authorization }) => authorization)),
		).toEqual(new Set([undefined, basic(credentials)]));
		expect(
			new Set(
				proxy.requests
					.filter(({ authorization }) => authorization)
					.map(({ method }) => method),
			),
		).toEqual(new Set(["GET", "CONNECT"]));
	} finally {
		await proxy.close();
		await sites.close();
	}
});

test("0050 a refused proxy answer fails the request without a second answer", async ({
	run,
}) => {
	const proxy = await httpProxy(credentials);
	const sites = await site(run.directory);
	const sent = { ...credentials, password: randomUUID() };
	try {
		await run.page(
			async (page, browser) => {
				// Chrome's own prompt fails a navigation with the same error, so a
				// subresource tells them apart: a prompt would hold it.
				for (const origin of [sites.http, sites.https])
					await expect(page.goto(`${origin}/`)).rejects.toThrow(
						"ERR_INVALID_AUTH_CREDENTIALS",
					);
				expect(
					await (await browser.newPage()).evaluate(
						`Promise.race([
							fetch(${JSON.stringify(`${sites.http}/cached.js`)}, {mode: "no-cors"})
								.then(() => "loaded", (error) => error.message),
							new Promise((settle) => setTimeout(() => settle("held"), 10000)),
						])`,
					),
				).toBe("Failed to fetch");
			},
			{
				proxy: { server: proxy.url, ...sent },
				config: { certificatePaths: [sites.ca] },
			},
		);
		expect(
			proxy.requests
				.filter(({ authorization }) => authorization)
				.map(({ method, target, authorization }) => [
					method,
					target,
					authorization,
				]),
		).toEqual([
			["GET", `${sites.http}/`, basic(sent)],
			["CONNECT", new URL(sites.https).host, basic(sent)],
			["GET", `${sites.http}/cached.js`, basic(sent)],
		]);
		expect(sites.seen).toEqual([]);
	} finally {
		await proxy.close();
		await sites.close();
	}
});

test("0050 a proxy offering Negotiate before Basic still gets the Basic answer", async ({
	run,
}) => {
	const proxy = await httpProxy(credentials);
	proxy.challenges = ["Negotiate", 'Basic realm="proxy"'];
	const sites = await site(run.directory);
	try {
		await run.page(
			async (page) => {
				for (const origin of [sites.http, sites.https])
					expect(await (await page.goto(`${origin}/`))?.text()).toBe(siteBody);
			},
			{
				proxy: { server: proxy.url, ...credentials },
				config: { certificatePaths: [sites.ca] },
			},
		);
		expect(
			proxy.requests.filter(
				({ authorization }) => authorization === basic(credentials),
			).length,
		).toBeGreaterThan(0);
	} finally {
		await proxy.close();
		await sites.close();
	}
});

test("0050 credentials the proxy revokes are not sent twice to one request", async ({
	run,
}) => {
	const proxy = await httpProxy(credentials);
	const sites = await site(run.directory);
	const revoked = `${sites.http}/?revoked`;
	try {
		await run.page(
			async (page) => {
				expect(await (await page.goto(`${sites.http}/`))?.text()).toBe(
					siteBody,
				);
				proxy.accepts = { ...credentials, password: randomUUID() };
				// The auth cache sends the accepted credentials preemptively; once
				// refused, they are the launch's one answer for this request.
				await expect(page.goto(revoked)).rejects.toThrow(
					"ERR_INVALID_AUTH_CREDENTIALS",
				);
			},
			{
				proxy: { server: proxy.url, ...credentials },
				config: { certificatePaths: [sites.ca] },
			},
		);
		expect(
			proxy.requests
				.filter(({ target }) => target === revoked)
				.map(({ authorization }) => authorization),
		).toEqual([basic(credentials)]);
	} finally {
		await proxy.close();
		await sites.close();
	}
});
