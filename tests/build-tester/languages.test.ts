import { expect, test } from "vitest";
import { headerLanguages } from "./expectations.js";
import { servedLanguages } from "./languages.js";

test.each([
	["de-DE,de", ["de-DE", "de", "en-US", "en"]],
	["ja-JP,ja", ["ja-JP", "en-US", "en"]],
	["fr-FR", ["fr-FR"]],
])("Chromium's incognito language list for --accept-lang=%s", (passed, served) => {
	expect(servedLanguages(["--lang=x", `--accept-lang=${passed}`])).toEqual(
		served,
	);
});

test.each([
	[
		["ja-JP", "en-US", "en"],
		["ja-JP", "ja", "en-US", "en"],
	],
	[["fr-FR"], ["fr-FR", "fr"]],
	[
		["de-DE", "de", "en-US", "en"],
		["de-DE", "de", "en-US", "en"],
	],
])("Chromium's Accept-Language expansion for %j", (languages, expanded) => {
	expect(headerLanguages(languages)).toEqual(expanded);
});
