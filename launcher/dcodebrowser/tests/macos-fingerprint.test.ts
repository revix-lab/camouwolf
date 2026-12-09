import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { drawFingerprint, utilsDeps } from "../src/utils.js";

const intelGpu = {
	vendor: "Google Inc. (Intel)",
	renderer:
		"ANGLE (Intel, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics, Unspecified Version)",
};
const appleGpu = {
	vendor: "Google Inc. (Apple)",
	renderer:
		"ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)",
};

const samantha = {
	name: "Samantha",
	lang: "en-US",
	voiceURI: "Samantha",
	localService: true,
	default: true,
};

function macRecord(
	gpu: typeof appleGpu,
	hardwareConcurrency: number,
	voices: unknown[] = [samantha],
) {
	// Both architectures report MacIntel; the GPU identifies the architecture.
	return {
		voices,
		navigator: {
			platform: "MacIntel",
			userAgent:
				"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
			hardwareConcurrency,
		},
		gpu,
		webgl: { renderer: gpu.renderer },
		webgl2: { renderer: gpu.renderer },
	};
}

beforeEach(() => {
	vi.spyOn(utilsDeps, "ensureModel").mockResolvedValue(undefined);
	// A draw has no more cores than the host; a CI runner has fewer than a Mac.
	vi.spyOn(utilsDeps, "hostCpu").mockReturnValue({ cpuCount: 16 });
});

afterEach(() => {
	vi.restoreAllMocks();
});

it("asks fpgen for macOS records and restricts the GPU to Apple Silicon", async () => {
	const appleRecord = macRecord(appleGpu, 8);
	const generate = vi
		.spyOn(utilsDeps, "generateFingerprint")
		.mockReturnValue(appleRecord);

	expect(await drawFingerprint(undefined, null, null, null)).toBe(appleRecord);
	const options = generate.mock.calls[0]?.[0];
	expect(options).toMatchObject({ os: "macos", gpu: expect.any(Function) });

	// fpgen passes lowercased strings to its predicates.
	expect(
		options?.gpu({
			vendor: intelGpu.vendor.toLowerCase(),
			renderer: intelGpu.renderer.toLowerCase(),
		}),
	).toBe(false);
	expect(
		options?.gpu({
			vendor: appleGpu.vendor.toLowerCase(),
			renderer: appleGpu.renderer.toLowerCase(),
		}),
	).toBe(true);
});

it("redraws if fpgen returns an Intel Mac despite the GPU condition", async () => {
	const appleRecord = macRecord(appleGpu, 8);
	const generate = vi
		.spyOn(utilsDeps, "generateFingerprint")
		.mockReturnValue(appleRecord)
		.mockReturnValueOnce(macRecord(intelGpu, 4));

	expect(await drawFingerprint("macos", null, null, null)).toBe(appleRecord);
	expect(generate).toHaveBeenCalledTimes(2);
});

it("redraws a Mac recorded with no local voice, since macOS ships them", async () => {
	const appleRecord = macRecord(appleGpu, 8);
	const network = {
		name: "Google US English",
		lang: "en-US",
		voiceURI: "Google US English",
		localService: false,
	};
	const generate = vi
		.spyOn(utilsDeps, "generateFingerprint")
		.mockReturnValue(appleRecord)
		.mockReturnValueOnce(macRecord(appleGpu, 8, []))
		.mockReturnValueOnce(macRecord(appleGpu, 8, [network]));

	expect(await drawFingerprint("macos", null, null, null)).toBe(appleRecord);
	expect(generate).toHaveBeenCalledTimes(3);
});
