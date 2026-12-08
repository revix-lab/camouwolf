import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright-core";
import { PNG } from "pngjs";
import { expect } from "vitest";
import { test } from "../browser.js";

test.for([
	[true, "finished"],
	[false, "running"],
] as const)("0043 instant animations=%s", async ([instant, state], { run }) => {
	await run.page(
		async (page) => {
			const actual = await page.evaluate(() => {
				const animation = document.body.animate({ opacity: [0, 1] }, 60_000);
				return Promise.race([
					animation.finished.then(() => "finished"),
					new Promise((resolve) =>
						window.setTimeout(() => resolve(animation.playState), 2_000),
					),
				]);
			});
			expect(actual).toBe(state);
		},
		{ instant_animations: instant },
	);
});

test("0015 configured network estimates use Chromium's rounding grid", async ({
	run,
}) => {
	await run.page(
		async (page) => {
			const connection = await page.evaluate<{ rtt: number; downlink: number }>(
				"({rtt: navigator.connection.rtt, downlink: navigator.connection.downlink})",
			);
			expect([100, 150], JSON.stringify(connection)).toContain(connection.rtt);
			expect(Number((connection.downlink * 20).toFixed(6)) % 1).toBe(0);
			expect(connection.downlink).toBeGreaterThanOrEqual(1.45);
			expect(connection.downlink).toBeLessThanOrEqual(1.8);
		},
		{ config: { "connection.rtt": 120, "connection.downlink": 1.63 } },
	);
});

test.for([
	true,
	false,
])("0044 allows extension-created tabs and windows only when requested (%s)", async (allow, {
	run,
}) => {
	const extension = join(run.directory, "extension");
	mkdirSync(extension);
	writeFileSync(
		join(extension, "manifest.json"),
		JSON.stringify({
			manifest_version: 3,
			name: "opens tabs",
			version: "1",
			background: { service_worker: "background.js" },
		}),
	);
	writeFileSync(
		join(extension, "background.js"),
		`
  self.outcome = Promise.all([
   chrome.tabs.create({ url: 'about:blank' }), chrome.windows.create({ url: 'about:blank' })
  ].map(opening => opening.then(() => 'opened', error => error.message)));
 `,
	);
	const context = await run.persistent({
		addons: [extension],
		allow_addon_new_tab: allow,
	});
	try {
		const worker =
			context.serviceWorkers()[0] ??
			(await context.waitForEvent("serviceworker"));
		expect(await worker.evaluate("self.outcome")).toEqual(
			Array(2).fill(allow ? "opened" : "Opening a tab is disabled"),
		);
	} finally {
		await run.close(context);
	}
});

const tlsHost = "127.0.0.1";
const tlsBody = "<!doctype html><title>trusted</title>";

function issue(directory: string) {
	const ca = join(directory, "ca.pem");
	const key = join(directory, "leaf.key");
	const cert = join(directory, "leaf.pem");
	const config = join(directory, "cert.cnf");
	writeFileSync(
		config,
		`
[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical, CA:true
keyUsage = critical, keyCertSign
[leaf]
basicConstraints = critical, CA:false
subjectAltName = IP:${tlsHost}
`,
	);
	const openssl = (...args: string[]) =>
		execFileSync("/usr/bin/openssl", args, { timeout: 10_000, stdio: "pipe" });
	const caKey = join(directory, "ca.key");
	const csr = join(directory, "leaf.csr");
	openssl(
		"req",
		"-sha256",
		"-new",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-pkeyopt",
		"ec_param_enc:named_curve",
		"-nodes",
		"-subj",
		"/CN=Test CA",
		"-x509",
		"-days",
		"30",
		"-config",
		config,
		"-extensions",
		"ca",
		"-keyout",
		caKey,
		"-out",
		ca,
	);
	openssl(
		"req",
		"-sha256",
		"-new",
		"-newkey",
		"ec",
		"-pkeyopt",
		"ec_paramgen_curve:P-256",
		"-pkeyopt",
		"ec_param_enc:named_curve",
		"-nodes",
		"-subj",
		`/CN=${tlsHost}`,
		"-config",
		config,
		"-keyout",
		key,
		"-out",
		csr,
	);
	openssl(
		"x509",
		"-sha256",
		"-req",
		"-in",
		csr,
		"-CA",
		ca,
		"-CAkey",
		caKey,
		"-set_serial",
		"1",
		"-days",
		"30",
		"-extfile",
		config,
		"-extensions",
		"leaf",
		"-out",
		cert,
	);
	return { ca, key: readFileSync(key), cert: readFileSync(cert) };
}

test.for([
	true,
	false,
])("0045 accepts locally issued certificates only with the configured CA (%s)", async (trusted, {
	run,
}) => {
	const { ca, key, cert } = issue(run.directory);
	const tlsErrors: string[] = [];
	const server = createServer({ key, cert }, (_, response) => {
		response.setHeader("Content-Type", "text/html");
		response.end(tlsBody);
	});
	server.on("tlsClientError", (error) => tlsErrors.push(error.message));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const url = `https://${tlsHost}:${(server.address() as AddressInfo).port}/`;
		const status = await new Promise<number | undefined>((resolve, reject) => {
			const request = get(
				url,
				{ ca: readFileSync(ca), timeout: 5_000 },
				(response) => {
					response.resume();
					response.once("end", () => resolve(response.statusCode));
				},
			);
			request.once("error", reject);
			request.once("timeout", () =>
				request.destroy(new Error("TLS fixture timed out")),
			);
		});
		expect(status, `Node TLS control: ${tlsErrors.join(", ")}`).toBe(200);
		await run.page(
			async (page) => {
				if (trusted) expect(await (await page.goto(url))?.text()).toBe(tlsBody);
				else
					await expect(page.goto(url)).rejects.toThrow(
						/ERR_CERT_AUTHORITY_INVALID/,
					);
			},
			{ config: trusted ? { certificatePaths: [ca] } : {} },
		);
	} catch (error) {
		throw new Error(`TLS control fixture errors: ${tlsErrors.join(", ")}`, {
			cause: error,
		});
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

async function clickFrames(page: Page) {
	await page.setContent("<body style='background:#fff'></body>");
	const session = await page.context().newCDPSession(page);
	const frames: PNG[] = [];
	session.on("Page.screencastFrame", ({ data, sessionId }) => {
		frames.push(PNG.sync.read(Buffer.from(data, "base64")));
		void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
	});
	const first = new Promise<void>((resolve) =>
		session.once("Page.screencastFrame", () => resolve()),
	);
	try {
		await session.send("Page.startScreencast", { format: "png" });
		await first;
		await page.mouse.click(200, 150);
		await setTimeout(1_000);
		const scale = frames[0].width / (await page.evaluate(() => innerWidth));
		return frameDifferences(frames, scale);
	} finally {
		await session.send("Page.stopScreencast");
		await session.detach();
	}
}

function frameDifferences([before, ...frames]: PNG[], scale: number) {
	return frames.flatMap((frame) => {
		let left = frame.width,
			right = 0,
			top = frame.height,
			bottom = 0;
		for (let offset = 0; offset < frame.data.length; offset += 4) {
			if (
				frame.data
					.subarray(offset, offset + 3)
					.equals(before.data.subarray(offset, offset + 3))
			)
				continue;
			const index = offset / 4;
			const x = index % frame.width;
			const y = Math.floor(index / frame.width);
			left = Math.min(left, x);
			top = Math.min(top, y);
			right = Math.max(right, x + 1);
			bottom = Math.max(bottom, y + 1);
		}
		return left < right
			? [[left, top, right, bottom].map((edge) => edge / scale)]
			: [];
	});
}

test("0046 the configured click ripple is visible in screencast frames", async ({
	run,
}) => {
	const boxes = await run.page(clickFrames, { show_cursor: true });
	expect(boxes.length).toBeGreaterThan(0);
	expect(
		boxes.every(
			([left, top, right, bottom]) =>
				left <= 200 && right >= 200 && top <= 150 && bottom >= 150,
		),
		JSON.stringify(boxes),
	).toBe(true);
	expect(await run.page(clickFrames)).toEqual([]);
});
