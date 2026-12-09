/**
 * Site permissions granted at run time, for an agent's session.
 */
import type { Page } from "playwright-core";

/**
 * Grant `names` to every origin in `page`'s context, one by one, through
 * CDP's Browser.setPermission. Playwright's grantPermissions denies every
 * permission it does not name, so a page would read `denied` for a camera it
 * was never asked about; this leaves the others as they were, `prompt`.
 * Either is the context's override for that run, never written to the
 * profile. Nothing CDP leaves this function.
 */
export async function grantPermissions(
	page: Page,
	names: readonly string[],
): Promise<void> {
	const context = page.context();
	const browser = context.browser();
	if (!browser) throw new Error("This context has no browser to grant in.");
	const target = await context.newCDPSession(page);
	let browserContextId: string | undefined;
	try {
		({
			targetInfo: { browserContextId },
		} = await target.send("Target.getTargetInfo"));
	} finally {
		await target.detach().catch(() => undefined);
	}
	// Left attached: Chromium drops a session's permission overrides when it
	// detaches. It ends with the browser.
	const session = await browser.newBrowserCDPSession();
	for (const name of names)
		await session.send("Browser.setPermission", {
			permission: { name },
			setting: "granted",
			browserContextId,
		});
}
