import { NewContext } from "camouwolf";
import { expect } from "vitest";
import { test } from "../browser.js";

// 0034 hands a renderer its context's identity in a memfd, which only Linux
// has; on this Mac the browser refuses the identity rather than answer a
// context as two machines, and NewContext gives back no context.
test("0034 NewContext is refused and leaves no context behind", async ({
	run,
}) => {
	const browser = await run.launch({ locale: "en-US" });
	const before = browser.contexts().length;
	await expect(
		NewContext(browser, { i_know_what_im_doing: true }),
	).rejects.toThrow(/Target\.setBrowserContextIdentity.*only on Linux/);
	expect(browser.contexts()).toHaveLength(before);

	// A plain context still opens, with the launch's identity.
	const context = await browser.newContext();
	const page = await context.newPage();
	expect(await page.evaluate(() => navigator.language)).toBe("en-US");
	await context.close();
});
