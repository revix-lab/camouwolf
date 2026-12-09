import { execFileSync } from "node:child_process";
import { hostFact } from "./host-facts.js";

const script =
	'ObjC.import("CoreText"); JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CTFontManagerCopyAvailableFontFamilyNames())))';

export const fontDeps = {
	readFamilies: () =>
		execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
			encoding: "utf8",
			timeout: 5000,
		}),
};

export function installedFontFamilies(): ReadonlySet<string> {
	return hostFact("fonts", () => {
		const families: unknown = JSON.parse(fontDeps.readFamilies());
		if (
			!Array.isArray(families) ||
			!families.every((family) => typeof family === "string")
		) {
			throw new Error("CoreText did not return an array of font family names");
		}
		return new Set(families.map((family) => family.toLowerCase()));
	});
}

/** Intersect with CoreText's families in the order the identity names them. */
export function filterInstalledFonts(fonts: readonly unknown[]): string[] {
	const available = installedFontFamilies();
	const kept = new Map<string, string>();
	for (const family of fonts) {
		if (typeof family !== "string") continue;
		const key = family.toLowerCase();
		if (available.has(key) && !kept.has(key)) kept.set(key, family);
	}
	return [...kept.values()];
}
