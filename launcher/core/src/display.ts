import { execFileSync } from "node:child_process";

/** Size of a monitor in CSS pixels. */
export interface DisplaySize {
	width: number;
	height: number;
}

function run(command: string, args: string[]): string | null {
	try {
		return execFileSync(command, args, {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
	} catch {
		return null;
	}
}

function enumerateMac(): DisplaySize[] {
	const out = run("system_profiler", ["-json", "SPDisplaysDataType"]);
	if (!out) return [];
	try {
		const data = JSON.parse(out);
		const monitors: DisplaySize[] = [];
		for (const gpu of data.SPDisplaysDataType ?? []) {
			for (const display of gpu.spdisplays_ndrvs ?? []) {
				// e.g. "2560 x 1440" or "2560 x 1440 @ 60.00Hz"
				const raw: string =
					display._spdisplays_resolution ?? display.spdisplays_resolution ?? "";
				const match = raw.match(/(\d+)\s*x\s*(\d+)/);
				if (!match) continue;
				monitors.push({
					width: Number.parseInt(match[1], 10),
					height: Number.parseInt(match[2], 10),
				});
			}
		}
		return monitors;
	} catch {
		return [];
	}
}

/**
 * Size of the roomiest attached monitor in CSS pixels, or null when the display
 * cannot be probed (no monitors, or enumeration failed).
 */
export function largestDisplay(): DisplaySize | null {
	let monitors: DisplaySize[];
	try {
		monitors = enumerateMac();
	} catch {
		return null;
	}
	if (!monitors.length) return null;

	// max() keeps the FIRST of equally large monitors, as Python's max() does.
	const monitor = monitors.reduce((prev, curr) =>
		curr.width * curr.height > prev.width * prev.height ? curr : prev,
	);
	return {
		width: Math.max(1, Math.trunc(monitor.width)),
		height: Math.max(1, Math.trunc(monitor.height)),
	};
}
