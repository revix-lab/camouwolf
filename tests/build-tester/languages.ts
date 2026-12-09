import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const root = dirname(
	createRequire(import.meta.url).resolve("dcodebrowser/package.json"),
);
const known: { lists: Record<string, string[]>; fallback: string } = JSON.parse(
	readFileSync(
		join(root, "dcodebrowser", "data", "data", "chrome-languages.json"),
		"utf8",
	),
);

/** Chromium's off-the-record profile substitutes a stock list for a multi-tag pref. */
export function servedLanguages(args: string[]): string[] | null {
	const passed = args
		.find((arg) => arg.startsWith("--accept-lang="))
		?.slice("--accept-lang=".length)
		.split(",");
	if (!passed?.length) return null;
	if (passed.length === 1) return passed;
	return known.lists[passed[0]] ?? [passed[0], ...known.lists[known.fallback]];
}
