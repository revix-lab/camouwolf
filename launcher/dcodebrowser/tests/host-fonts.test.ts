import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
	vi.resetModules();
});

afterEach(() => {
	vi.restoreAllMocks();
});

it("keeps installed families in input order with the first spelling of each", async () => {
	const { filterInstalledFonts, fontDeps } = await import(
		"../src/host-fonts.js"
	);
	const read = vi
		.spyOn(fontDeps, "readFamilies")
		.mockReturnValue('["Arial","Helvetica Neue","Arial"]');

	expect(
		filterInstalledFonts([
			"helvetica neue",
			"Missing Family",
			"ARIAL",
			"Helvetica Neue",
			"Arial",
		]),
	).toEqual(["helvetica neue", "ARIAL"]);
	expect(filterInstalledFonts(["Arial", "Missing Family"])).toEqual(["Arial"]);
	expect(read).toHaveBeenCalledTimes(2);
});

it("reads the families once per launch", async () => {
	const { filterInstalledFonts, fontDeps } = await import(
		"../src/host-fonts.js"
	);
	const { oneLaunch } = await import("../src/host-facts.js");
	const read = vi.spyOn(fontDeps, "readFamilies").mockReturnValue('["Arial"]');
	const launch = () =>
		oneLaunch(async () => {
			filterInstalledFonts(["Arial"]);
			filterInstalledFonts(["Arial"]);
		});

	await launch();
	expect(read).toHaveBeenCalledTimes(1);
	await launch();
	expect(read).toHaveBeenCalledTimes(2);
});

it("propagates an enumeration error and allows a later read", async () => {
	const { filterInstalledFonts, fontDeps } = await import(
		"../src/host-fonts.js"
	);
	const error = new Error("osascript failed");
	const read = vi
		.spyOn(fontDeps, "readFamilies")
		.mockImplementationOnce(() => {
			throw error;
		})
		.mockReturnValue('["Arial"]');

	expect(() => filterInstalledFonts(["Arial"])).toThrow(error);
	expect(filterInstalledFonts(["Arial"])).toEqual(["Arial"]);
	expect(read).toHaveBeenCalledTimes(2);
});

it.each([
	["a non-array result", '"Arial"'],
	["a mixed-type array", '["Arial",17]'],
])("rejects %s and allows a later read", async (_label, invalid) => {
	const { filterInstalledFonts, fontDeps } = await import(
		"../src/host-fonts.js"
	);
	const read = vi
		.spyOn(fontDeps, "readFamilies")
		.mockReturnValueOnce(invalid)
		.mockReturnValue('["Arial"]');

	expect(() => filterInstalledFonts(["Arial"])).toThrow(
		"CoreText did not return an array of font family names",
	);
	expect(filterInstalledFonts(["Arial"])).toEqual(["Arial"]);
	expect(read).toHaveBeenCalledTimes(2);
});
