import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";

export function browserPids(executable: string): number[] {
	const program = realpathSync(executable);
	const bin = dirname(program);
	const contents = dirname(bin);
	const app = basename(bin) === "MacOS" && basename(contents) === "Contents";
	return execFileSync("/bin/ps", ["-axww", "-o", "pid=,comm="], {
		encoding: "utf8",
	})
		.split("\n")
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(.*)$/.exec(line);
			if (!match) return [];
			return match[2] === program ||
				(app && match[2].startsWith(`${contents}/`))
				? [Number(match[1])]
				: [];
		});
}
