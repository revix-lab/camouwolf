import { PNG } from "pngjs";
import { expect } from "vitest";
import { type BrowserRun, test } from "../browser.js";

const PAINT = `() => {
  const canvas = document.createElement('canvas');
  canvas.width = 300; canvas.height = 60;
  const context = canvas.getContext('2d');
  context.textBaseline = 'top';
  context.font = '14px Arial';
  context.fillStyle = '#f60';
  context.fillRect(100, 1, 62, 20);
  context.fillStyle = '#069';
  context.fillText('Cwm fjordbank glyphs vext quiz', 2, 15);
  context.fillStyle = 'rgba(102, 204, 0, 0.2)';
  context.fillText('Cwm fjordbank glyphs vext quiz', 4, 30);
  return [0, 1, 2].map(() => Array.from(context.getImageData(0, 0, 300, 60).data));
}`;
const READS = `() => {
  const canvas = document.createElement('canvas');
  canvas.width = 300; canvas.height = 60;
  const context = canvas.getContext('2d');
  context.textBaseline = 'top';
  context.font = '14px Arial';
  context.fillStyle = '#f60';
  context.fillRect(100, 1, 62, 20);
  context.fillStyle = '#069';
  context.fillText('Cwm fjordbank glyphs vext quiz', 2, 15);
  const read = () => Array.from(context.getImageData(0, 0, 300, 60).data);
  const first = read();
  const urls = [canvas.toDataURL(), canvas.toDataURL()];
  return {reads: [first, read()], urls};
}`;

test("0037 first accelerated 2D read matches subsequent CPU readbacks", async ({
	run,
}) => {
	await run.page(
		async (page, browser) => {
			const session = await browser.newBrowserCDPSession();
			try {
				const { gpu } = await session.send("SystemInfo.getInfo");
				expect(
					gpu.featureStatus?.["2d_canvas"],
					JSON.stringify(gpu.featureStatus),
				).toMatch(/^enabled/);
			} finally {
				await session.detach();
			}
			const [first, second, third] = await page.evaluate<number[][]>(
				`(${PAINT})()`,
			);
			const different = (a: number[], b: number[]) =>
				a.filter((value, index) => value !== b[index]).length;
			expect(
				different(first, second),
				"channel values changed between read one and two",
			).toBe(0);
			expect(
				different(second, third),
				"channel values changed between read two and three",
			).toBe(0);
		},
		{ args: ["--ignore-gpu-blocklist"] },
	);
});

const sites = ["https://a.test/", "https://b.test/"];
type Read = { reads: number[][]; urls: string[] };
function pixels(url: string) {
	return Array.from(
		PNG.sync.read(Buffer.from(url.split(",")[1], "base64")).data,
	);
}

async function draw(run: BrowserRun, noise: boolean) {
	return run.page(
		async (page) => {
			await page.route("https://*.test/", (route) =>
				route.fulfill({
					body: "<title>canvas</title>",
					contentType: "text/html",
				}),
			);
			const readings: Read[] = [];
			for (const url of ["about:blank", ...sites]) {
				await page.goto(url);
				readings.push(await page.evaluate<Read>(`(${READS})()`));
			}
			return readings;
		},
		{ canvas_noise: noise },
	);
}

function flipped(reference: number[], read: number[]) {
	expect(read.length).toBe(reference.length);
	const changed: number[] = [];
	for (const [i, value] of read.entries()) {
		if (value !== reference[i]) {
			expect(Math.abs(reference[i] - value), `channel ${i}`).toBe(1);
			changed.push(i);
		}
	}
	return changed;
}

test("0047 farbling is stable across reads and differs by site and by launch", async ({
	run,
}) => {
	const observations = [await draw(run, true), await draw(run, true)];
	const launchFlips = observations.map(([control, ...readings]) => {
		const reference = control.reads[0];
		expect(pixels(control.urls[0])).toEqual(reference);
		const siteFlips = readings.map(({ reads, urls }) => {
			expect(reads[0]).toEqual(reads[1]);
			expect(urls[0]).toBe(urls[1]);
			const changes = flipped(reference, reads[0]);
			const pngChanges = flipped(reference, pixels(urls[0]));
			for (const count of [changes.length, pngChanges.length]) {
				expect(count).toBeGreaterThan(0);
				expect(count).toBeLessThanOrEqual(512);
			}
			return changes;
		});
		expect(siteFlips[0]).not.toEqual(siteFlips[1]);
		return siteFlips[0];
	});
	expect(launchFlips[0]).not.toEqual(launchFlips[1]);
});

test("0047 actual pixels are returned without a token", async ({ run }) => {
	const [control, ...readings] = await draw(run, false);
	const reference = control.reads[0];
	for (const { reads, urls } of readings) {
		expect(reads).toEqual([reference, reference]);
		expect(pixels(urls[0])).toEqual(reference);
	}
});
