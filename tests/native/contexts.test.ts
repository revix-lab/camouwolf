import { NewContext } from "dcodebrowser";
import { expect } from "vitest";
import { test } from "../browser.js";

// 0034 hands a renderer its context's identity in a memfd, which only Linux
// has. On this Mac NewContext refuses before creating a context, and the
// browser refuses the identity to any other CDP client, rather than answer a
// context as two machines.
test("0034 NewContext is refused and leaves no context behind", async ({
	run,
}) => {
	const browser = await run.launch({ locale: "en-US" });
	const before = browser.contexts().length;
	await expect(
		NewContext(browser, { i_know_what_im_doing: true }),
	).rejects.toThrow("A context identity is supported only on Linux");
	expect(browser.contexts()).toHaveLength(before);

	// A plain context still opens, with the launch's identity, and the browser
	// will not give it another.
	const session = await browser.newBrowserCDPSession();
	const { browserContextIds: existing } = await session.send(
		"Target.getBrowserContexts",
	);
	const context = await browser.newContext();
	const { browserContextIds } = await session.send("Target.getBrowserContexts");
	const [contextId] = browserContextIds.filter((id) => !existing.includes(id));
	await expect(
		(session as any).send("Target.setBrowserContextIdentity", {
			browserContextId: contextId,
			identity: "{}",
			languages: ["de-DE"],
		}),
	).rejects.toThrow(/Target\.setBrowserContextIdentity.*only on Linux/);
	await session.detach();
	const page = await context.newPage();
	expect(await page.evaluate(() => navigator.language)).toBe("en-US");
	await context.close();
});
