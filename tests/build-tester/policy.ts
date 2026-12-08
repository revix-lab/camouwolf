import type { Report } from "./expectations.js";

export const required: ReadonlySet<string> = new Set([
	"Launch",
	"Automation Detection",
	"Lie Detection",
	"JS Engine",
	"Navigator",
	"Client Hints",
	"Worker",
	"Timezone & Locale",
	"WebGL",
	"Editing",
	"Platform APIs",
	"Screen & Window",
	"Fonts",
	"Voices",
	"Other Surfaces",
	"Media Codecs",
	"Battery",
]);

export const reported: ReadonlyMap<string, string> = new Map([
	["Headless Detection", "Fingerprints of an actual headless or GPU-less run."],
	[
		"WebGPU",
		"A browser without a host GPU may have no adapter regardless of the claim.",
	],
]);

export function summarize(results: Report) {
	const failures: string[] = [];
	const observations: string[] = [];
	let passed = 0;
	for (const [category, checks] of Object.entries(results)) {
		const reason = reported.get(category);
		if (!reason && !required.has(category))
			failures.push(`Unclassified category: ${category}`);
		for (const [name, check] of Object.entries(checks)) {
			if (check.passed) {
				passed++;
				continue;
			}
			const summary = `${category} :: ${name} :: ${check.detail.slice(0, 600)}`;
			if (reason) observations.push(`${summary} (${reason})`);
			else failures.push(summary);
		}
	}
	return { passed, failures, observations };
}
