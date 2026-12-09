import { execFileSync } from "node:child_process";

const rows = execFileSync("/bin/ps", ["-axo", "pid=,comm="], {
	encoding: "utf8",
}).split("\n");

const alive = rows.flatMap((row) => {
	const match = /^\s*(\d+)\s+(.*)$/.exec(row);
	if (!match) return [];
	const [, pid, command] = match;
	return /(?:^|\/)DCodeBrowser\.app\/|(?:^|[/(])DCodeBrowser(?: Helper[^/()]*(?:\([^/()]*\))?)?\)?$/i.test(
		command,
	)
		? [pid]
		: [];
});

if (alive.length) {
	console.error(
		`DCodeBrowser processes remain after the browser suite: ${alive.join(", ")}`,
	);
	process.exitCode = 1;
} else {
	console.log("No DCodeBrowser processes remain after the browser suite.");
}
