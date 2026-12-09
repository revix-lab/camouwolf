import childProcess from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [group, command] = process.argv.slice(2);
const gate = process.env.DCODEBROWSER_TEST_SERVICE_GATE;

async function waitForGate(file) {
	const deadline = Date.now() + 8000;
	while (!existsSync(file)) {
		if (Date.now() >= deadline) throw new Error("Service start gate timed out");
		await sleep(20);
	}
}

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
	const publication = process.env.DCODEBROWSER_TEST_PAUSE_PUBLICATION;
	if (publication) {
		const { storeDeps } = await import(
			"../../dist/dcodebrowser/src/environment-store.js"
		);
		const { SERVICE_FILE } = await import(
			"../../dist/dcodebrowser/src/service.js"
		);
		const root = process.argv[process.argv.indexOf("--root") + 1];
		const rename = storeDeps.rename;
		storeDeps.rename = async (from, to) => {
			await rename(from, to);
			if (to === join(root, SERVICE_FILE)) {
				writeFileSync(join(publication, "recorded"), "");
				await waitForGate(join(publication, "resume"));
			}
		};
		process.on("message", (message) => {
			if (message === "cancel")
				writeFileSync(join(publication, "cancel-received"), "");
		});
	}
	if (
		gate &&
		process.env.DCODEBROWSER_TEST_HOLD_SERVICE_CHANNEL === "1" &&
		process.disconnect
	) {
		// Keep IPC open so the test can deliver a disconnect after publication.
		const disconnect = process.disconnect.bind(process);
		process.disconnect = () => {
			process.disconnect = disconnect;
			appendFileSync(join(gate, "disconnect-deferred"), "");
		};
		process.once("disconnect", () =>
			appendFileSync(join(gate, "disconnected"), ""),
		);
	}
	if (process.send)
		process.once("SIGTERM", () => process.send("SIGTERM received"));
	if (gate) {
		let permit = "publish";
		try {
			writeFileSync(join(gate, "winner"), String(process.pid), {
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			permit = "release";
		}
		await waitForGate(join(gate, permit));
	}
}
