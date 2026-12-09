import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { symlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

export async function sleepingProcess({
	args = [],
	executable = process.execPath,
	detached = true,
}: {
	args?: string[];
	executable?: string;
	detached?: boolean;
} = {}) {
	const child = spawn(
		executable,
		["-e", "setInterval(() => {}, 1000)", "--", ...args],
		{ detached, stdio: "ignore" },
	);
	const exited = once(child, "exit");
	await once(child, "spawn");
	if (!child.pid) throw new Error("Fixture process has no PID");
	return {
		pid: child.pid,
		exited,
		async close() {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exited;
		},
	};
}

export class FakePersistentContext extends EventEmitter {
	private closed = false;
	constructor(readonly process: Awaited<ReturnType<typeof sleepingProcess>>) {
		super();
	}

	pages() {
		return [];
	}

	isClosed() {
		return this.closed;
	}

	async close() {
		await this.process.close();
		this.closed = true;
		this.emit("close");
	}
}

export async function fakePersistentBrowser(profile: string) {
	const child = await sleepingProcess();
	try {
		await symlink(`${hostname()}-${child.pid}`, join(profile, "SingletonLock"));
		return new FakePersistentContext(child);
	} catch (error) {
		await child.close();
		throw error;
	}
}
