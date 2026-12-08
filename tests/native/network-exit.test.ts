import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";
import { test } from "../browser.js";

test("a browser launched direct still takes a context's proxy", async ({
	run,
}) => {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		requests.push(request.url ?? "");
		response.end("through the context's proxy");
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	try {
		const browser = await run.launch();
		const [command] = run.arguments(run.processes().roots);
		expect(command.split(" ")).toContain("--no-proxy-server");

		const context = await browser.newContext({
			proxy: { server: `http://127.0.0.1:${port}` },
		});
		const page = await context.newPage();
		// A name only the proxy can answer.
		await page.goto("http://exit.invalid/");
		expect(await page.textContent("body")).toBe("through the context's proxy");
		expect(requests).toContain("http://exit.invalid/");
	} finally {
		server.closeAllConnections();
		server.close();
	}
});
