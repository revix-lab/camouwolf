import { expect } from "vitest";
import { test } from "../browser.js";

// Every macOS ships these families; an identity that does not list one must
// not render it, or a page measuring text reads the host's whole font set.
const unlisted = ["Avenir", "Futura", "Optima"];

test("0021 renders the listed fonts and no other installed family", async ({
	run,
}) => {
	await run.page(
		async (page) => {
			await page.setContent(
				'<span id="probe" style="font-size:48px">mmmmmmmmmmlli1WwQ</span>',
			);
			const renders = await page.evaluate((families) => {
				const span = document.getElementById("probe") as HTMLElement;
				const context = document.createElement("canvas").getContext("2d");
				if (!context) throw new Error("no 2d context");
				const dom = (family: string) => {
					span.style.fontFamily = family;
					return span.getBoundingClientRect().width;
				};
				const canvas = (family: string) => {
					context.font = `48px ${family}`;
					return context.measureText(span.textContent ?? "").width;
				};
				return Object.fromEntries(
					families.map((family) => [
						family,
						[dom, canvas].map(
							(width) => width(`"${family}", monospace`) !== width("monospace"),
						),
					]),
				);
			}, ["Helvetica", "BlinkMacSystemFont", ...unlisted]);
			expect(renders).toEqual({
				Helvetica: [true, true],
				// Chrome's name for the Mac system font, which every Mac renders.
				BlinkMacSystemFont: [true, true],
				...Object.fromEntries(unlisted.map((family) => [family, [false, false]])),
			});
		},
		{ config: { fonts: ["Helvetica", "Arial"] }, i_know_what_im_doing: true },
	);
});
