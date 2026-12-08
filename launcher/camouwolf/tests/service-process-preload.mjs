import childProcess from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [group, command] = process.argv.slice(2);
const gate = process.env.CAMOUWOLF_TEST_SERVICE_GATE;

if (group === "service" && command === "start" && gate) {
	const spawn = childProcess.spawn;
	childProcess.spawn = (...args) => {
		const child = spawn(...args);
		if (args[1]?.[1] === "service" && args[1]?.[2] === "run" && child.pid)
			appendFileSync(join(gate, "pids"), `${child.pid}\n`);
		return child;
	};
	syncBuiltinESMExports();
}

if (group === "service" && command === "run") {
	if (process.send)
		process.once("SIGTERM", () => process.send("SIGTERM received"));
	if (gate) {
		let permit = "publish";
		try {
			closeSync(openSync(join(gate, "winner"), "wx", 0o600));
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			permit = "release";
		}
		const deadline = Date.now() + 8000;
		while (!existsSync(join(gate, permit))) {
			if (Date.now() >= deadline)
				throw new Error("Service start gate timed out");
			await sleep(20);
		}
	}
}
