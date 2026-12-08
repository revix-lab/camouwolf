import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { reported, required } from "./policy.js";

test("the Build Tester policy names every emitted category exactly once", () => {
	const read = (file: string) =>
		readFileSync(new URL(file, import.meta.url), "utf8");
	const driver = read("./build-tester.test.ts");
	const page = read("./page/checks.js");
	const expectations = read("./expectations.ts");
	const emitted = new Set([
		...Array.from(driver.matchAll(/^\s+(Launch): \{/gm), ([, name]) => name),
		...Array.from(
			page.matchAll(/checks\["([^"]+)"\] = \{\}/g),
			([, name]) => name,
		),
		...Array.from(
			expectations.matchAll(/\bcategory\("([^"]+)"\)/g),
			([, name]) => name,
		),
	]);
	const configured = [...required, ...reported.keys()];
	expect(new Set(configured).size).toBe(configured.length);
	expect([...emitted].sort()).toEqual(configured.sort());
});
