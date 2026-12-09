/**
 * A persistent browser's processes, found from what launched them, never by
 * searching command lines: the browser is this process's child, names itself
 * in its profile's SingletonLock and leads its own process group, and its
 * helpers are in that group. Its Crashpad handlers double-fork out of the
 * group and exit once their client is gone.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const BROWSER_PID = Symbol("dcodebrowserBrowserPid");

/**
 * `profile`'s SingletonLock, which Chromium points at `<hostname>-<pid>`; null
 * when there is none that parses: no lock, a file in its place, or a profile
 * that is not a directory.
 */
async function profileLock(
	profile: string,
): Promise<{ host: string; pid: number } | null> {
	let target: string;
	try {
		target = await fs.readlink(path.join(profile, "SingletonLock"));
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "EINVAL" || code === "ENOTDIR")
			return null;
		throw error;
	}
	const at = target.lastIndexOf("-");
	const pid = Number(target.slice(at + 1));
	return Number.isInteger(pid) && pid > 0
		? { host: target.slice(0, at), pid }
		: null;
}

/** `ps -o <fields> -p <pid>` for one pid; null when it is gone. */
async function processFields(
	pid: number,
	fields: string,
): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync("/bin/ps", [
			"-o",
			fields,
			"-p",
			String(pid),
		]);
		return stdout.trim();
	} catch (error) {
		if ((error as { code?: unknown }).code === 1) return null;
		throw error;
	}
}

/**
 * The live browser holding `profile`, or null when its lock is absent or
 * stale: another host's, a dead pid's, or a pid since given to a program other
 * than `executable`. Chromium takes over a stale lock itself.
 */
export async function profileHolder(
	profile: string,
	executable: string,
): Promise<number | null> {
	const lock = await profileLock(profile);
	if (!lock || lock.host !== os.hostname()) return null;
	try {
		process.kill(lock.pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return null;
	}
	const command = await processFields(lock.pid, "comm=");
	return command && path.basename(command) === path.basename(executable)
		? lock.pid
		: null;
}

/**
 * Attach to `context` the browser this process launched on `profile`: the
 * pid its lock names, a child of this process leading its own group.
 */
export async function attachLaunchedBrowser<T extends object>(
	context: T,
	profile: string,
): Promise<T> {
	const lock = await profileLock(profile);
	const fields =
		lock && (await processFields(lock.pid, "ppid=,pgid="))?.split(/\s+/);
	if (
		!lock ||
		Number(fields?.[0]) !== process.pid ||
		Number(fields?.[1]) !== lock.pid
	) {
		throw new Error(
			"The browser holding the profile is not one this process launched",
		);
	}
	return attachBrowserPid(context, lock.pid);
}

export function attachBrowserPid<T extends object>(context: T, pid: number): T {
	(context as any)[BROWSER_PID] = pid;
	return context;
}

/** The pid of the browser a persistent context was launched with. */
export function browserPidOf(context: unknown): number | undefined {
	return (context as any)?.[BROWSER_PID];
}

/** SIGKILL `pid`'s process group, and wait until no process is left in it. */
export async function endProcessGroup(
	pid: number,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (let signal: NodeJS.Signals | 0 = "SIGKILL"; ; signal = 0) {
		try {
			process.kill(-pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
			throw error;
		}
		if (Date.now() > deadline)
			throw new Error(`Process group ${pid} did not end`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
