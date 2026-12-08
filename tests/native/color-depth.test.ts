import { expect } from "vitest";
import { test } from "../browser.js";

// A Mac reports 24 bits (8 a component) on an SDR display and 30 (10 a
// component) on an HDR one; `screen.colorDepth`, `screen.pixelDepth` and the
// `color` media feature read the same display, so they agree on both. Without
// hardware acceleration Chrome reports an HDR display as 24 bits, and all
// three move together.
test.for([
	[24, [], 24],
	[30, [], 30],
	[30, ["--disable-gpu"], 24],
] as const)("0004 claimed colour depth %i with %j reads as %i everywhere", async ([
	claimed,
	args,
	depth,
], { run }) => {
	await run.page(
		async (page) => {
			const seen = await page.evaluate(() => ({
				colorDepth: screen.colorDepth,
				pixelDepth: screen.pixelDepth,
				color: Array.from({ length: 17 }, (_, bits) => bits).filter((bits) =>
					matchMedia(`(color: ${bits})`).matches,
				),
				monochrome: matchMedia("(monochrome: 0)").matches,
			}));
			expect(seen).toEqual({
				colorDepth: depth,
				pixelDepth: depth,
				color: [depth / 3],
				monochrome: true,
			});
		},
		{
			config: { "screen.colorDepth": claimed },
			args: [...args],
			i_know_what_im_doing: true,
		},
	);
});
