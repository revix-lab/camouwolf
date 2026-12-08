import { expect } from "vitest";
import { test } from "../browser.js";

// Chrome feeds ICU the UI locale and reads its own strings from that locale's
// pak, so a German identity's Intl and validation text are German whatever
// language this Mac's user picked. Each is what real Chrome shows in that UI
// language (blink_strings_*.xtb, IDS_FORM_VALIDATION_VALUE_MISSING).
test.for([
	["de-DE", "de", "Fülle dieses Feld aus."],
	["ja-JP", "ja", "このフィールドを入力してください。"],
	["en-GB", "en-GB", "Please fill in this field."],
] as const)("UI language follows the identity's first language (%s)", async ([
	locale,
	intl,
	valueMissing,
], { run }) => {
	await run.page(
		async (page) => {
			await page.route("https://locale.test/", (route) =>
				route.fulfill({
					body: "<title>locale</title><input required>",
					contentType: "text/html",
				}),
			);
			await page.goto("https://locale.test/");
			const seen = await page.evaluate(`(async () => {
   const source = "postMessage(Intl.DateTimeFormat().resolvedOptions().locale)";
   const worker = new Worker(URL.createObjectURL(new Blob([source])));
   const workerLocale = await new Promise(resolve => { worker.onmessage = e => resolve(e.data); });
   return {
    window: Intl.DateTimeFormat().resolvedOptions().locale,
    worker: workerLocale,
    valueMissing: document.querySelector("input").validationMessage,
   };
  })()`);
			expect(seen).toEqual({ window: intl, worker: intl, valueMissing });
		},
		{ locale },
	);
});
