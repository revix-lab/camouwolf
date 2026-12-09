/** Probe the WebGL GPU visible to the same local executable and launch mode. */
import { chromium } from "playwright-core";
import { launchWithCrashpad, rememberInheritedCrashpad } from "./crashpad.js";

/** A GPU as WEBGL_debug_renderer_info reports it: [vendor, renderer]. */
export type Gpu = [string, string];

// What the launcher adds to the environment, which the probe leaves out: it
// reads the device, not an identity's claim about it.
const LAUNCHER_ENV = "DCODEBROWSER_CONFIG_";

export const HOST_GPU_PROBE_TIMEOUT_MS = 30_000;
const HOST_GPU_CLOSE_TIMEOUT_MS = 1_000;

const probes = new Map<string, Promise<Gpu | null>>();

function within<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		timer.unref();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** Read the browser's own WebGL renderer before applying the launch identity. */
export function hostGpu(
	executablePath: string,
	headless: boolean,
	env: Record<string, string | number | boolean | undefined>,
	args: readonly string[] = [],
): Promise<Gpu | null> {
	const hostEnv = Object.entries(env)
		.filter(
			([key, value]) => value !== undefined && !key.startsWith(LAUNCHER_ENV),
		)
		.map(([key, value]) => [key, String(value)])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const key = JSON.stringify([executablePath, headless, hostEnv, args]);
	let gpu = probes.get(key);
	if (!gpu) {
		const probeEnv = rememberInheritedCrashpad(
			Object.fromEntries(hostEnv),
			env,
		);
		gpu = readHostGpu(executablePath, headless, probeEnv, [...args]);
		// Remember a reading, not a failure: the next call tries again.
		gpu.catch(() => probes.delete(key));
		probes.set(key, gpu);
	}
	return gpu;
}

/** Launch the binary once and read its WebGL vendor and renderer. */
async function readHostGpu(
	executablePath: string,
	headless: boolean,
	env: Record<string, string>,
	args: string[],
): Promise<Gpu | null> {
	const deadline = Date.now() + HOST_GPU_PROBE_TIMEOUT_MS;
	const display = env.DISPLAY ? ` (DISPLAY=${env.DISPLAY})` : "";
	const timeoutMessage =
		`Host GPU probe timed out after ${HOST_GPU_PROBE_TIMEOUT_MS / 1000} s ` +
		`while launching ${executablePath}${display}. The browser did not ` +
		"answer the WebGL probe.";
	const remaining = () => Math.max(1, deadline - Date.now());
	let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
	try {
		browser = await within(
			launchWithCrashpad(
				env,
				(crashEnv) =>
					chromium.launch({
						executablePath,
						headless,
						env: crashEnv,
						args,
						timeout: remaining(),
					}),
				(browser, cleanup) => browser.on("disconnected", cleanup),
			),
			remaining(),
			timeoutMessage,
		);
		const page = await within(browser.newPage(), remaining(), timeoutMessage);
		return await within(
			page.evaluate((): Gpu | null => {
				const gl = (globalThis as any).document
					.createElement("canvas")
					.getContext("webgl");
				const ext = gl?.getExtension("WEBGL_debug_renderer_info");
				if (!ext) return null;
				return [
					gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),
					gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
				];
			}),
			remaining(),
			timeoutMessage,
		);
	} catch (error) {
		if (error instanceof Error && error.message === timeoutMessage) throw error;
		throw new Error(
			`Host GPU probe failed while launching ${executablePath}:\n${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	} finally {
		if (browser) {
			await within(
				browser.close(),
				HOST_GPU_CLOSE_TIMEOUT_MS,
				"close timed out",
			).catch(() => {});
		}
	}
}
