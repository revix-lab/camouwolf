import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import type { LaunchOptions } from "dcodebrowser";
import { expect } from "vitest";
import { type BrowserRun, test } from "../browser.js";
import {
	exitAddress,
	localStun,
	proxiedBody,
	socksProxy,
	stunAddress,
	stunName,
	stunPort,
} from "./network-fixture.js";

const GATHER = `async ([urls, capture]) => {
  const stream = capture ? await navigator.mediaDevices.getUserMedia({audio: true}) : null;
  const pc = new RTCPeerConnection({iceServers: [{urls}]});
  if (stream) stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  else pc.createDataChannel('x');
  const candidates = [];
  const ended = new Promise((done) => {
    setTimeout(done, 30000);
    pc.onicecandidate = (e) => e.candidate ? candidates.push(e.candidate.candidate) : done();
  });
  await pc.setLocalDescription(await pc.createOffer());
  await ended;
  const stats = [];
  (await pc.getStats()).forEach((s) => s.type === 'local-candidate' && stats.push(s));
  const sdp = pc.localDescription.sdp;
  pc.close();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  return {candidates, sdp, stats};
}`;

type Gathered = {
	candidates: string[];
	sdp: string;
	stats: { candidateType: string; address: string; port: number }[];
};
const stunURL = (host: string) => `stun:${host}:${stunPort}`;

async function gather(
	run: BrowserRun,
	urls: string | string[],
	capture: boolean,
	proxy?: Exclude<LaunchOptions["proxy"], false>,
) {
	return run.page(
		async (page, browser) => {
			let visited: string | undefined;
			const addresses = run.processes();
			if (proxy?.username) {
				const args = run.arguments(addresses.pids);
				expect(args.length).toBeGreaterThan(0);
				expect(
					args.some((args) => args.includes(proxy.password ?? "")),
					"proxy credential appeared in process arguments",
				).toBe(false);
				try {
					visited = await (await page.goto("http://exit.test/"))?.text();
				} catch (error) {
					visited = error instanceof Error ? error.message : String(error);
				}
			}

			const context = await browser.newContext({
				permissions: capture ? ["microphone"] : [],
			});
			try {
				const probe = await context.newPage();
				const url = "http://127.0.0.1:18080/webrtc";
				await probe.route(url, (route) =>
					route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
				);
				await probe.goto(url);
				// Evaluate an ordinary page function with the fixture's two local parameters.
				const js = `(${GATHER})(${JSON.stringify([urls, capture])})`;
				const data = await probe.evaluate<Gathered>(js);
				return { ...data, visited };
			} finally {
				await context.close();
			}
		},
		{
			...(proxy ? { proxy } : {}),
			args: [
				"--use-fake-ui-for-media-stream",
				"--use-fake-device-for-media-stream",
			],
			config: { "webrtc:ipv4": exitAddress },
		},
	);
}

function srflx(result: Gathered) {
	const match = (input: string) =>
		[...input.matchAll(/ (\S+) (\d+) typ srflx/g)].map(
			([, address, port]) => `${address}:${port}`,
		);
	return {
		candidates: new Set(result.candidates.flatMap(match)),
		sdp: new Set(match(result.sdp)),
		stats: new Set(
			result.stats
				.filter(({ candidateType }) => candidateType === "srflx")
				.map(({ address, port }) => `${address}:${port}`),
		),
	};
}

function expectMapping(result: Gathered, expected: Set<string>) {
	for (const [surface, mapping] of Object.entries(srflx(result)))
		expect(mapping, surface).toEqual(expected);
}

function readable({ candidates, sdp, stats }: Gathered) {
	return JSON.stringify({ candidates, sdp, stats });
}

function observedHostAddresses(result: Gathered) {
	const seen = readable(result);
	return Object.values(networkInterfaces()).flatMap((entries) =>
		(entries ?? [])
			.filter(
				({ internal, address }) =>
					!internal && seen.includes(address.split("%")[0]),
			)
			.map(({ address }) => address),
	);
}

test.for([
	stunAddress,
	stunName,
])("0031 SOCKS5 relays STUN for %s and reports the exit everywhere", async (host, {
	run,
}) => {
	const proxy = await socksProxy();
	try {
		const got = await gather(run, stunURL(host), false, { server: proxy.url });
		expect(new Set(proxy.stun.requests)).toEqual(new Set([exitAddress]));
		expectMapping(got, proxy.stun.answered);
		expect(
			new Set(proxy.destinations.map(([kind, name]) => `${kind}:${name}`)),
		).toEqual(new Set([`${host === stunName ? 3 : 1}:${host}`]));
	} finally {
		await proxy.close();
	}
});

test("0031 a capturing page behind SOCKS5 sees the configured address and does not contact the local STUN server", async ({
	run,
}) => {
	const leak = await localStun();
	try {
		const proxy = await socksProxy();
		try {
			const got = await gather(run, [stunURL(stunAddress), leak.url], true, {
				server: proxy.url,
			});
			expect(
				got.candidates.some(
					(candidate) =>
						candidate.includes(` ${exitAddress} `) &&
						candidate.includes(" typ host "),
				),
				readable(got),
			).toBe(true);
			expect(observedHostAddresses(got)).toEqual([]);
			expect(proxy.stun.requests.length).toBeGreaterThan(0);
			expect(leak.stun.requests).toEqual([]);
		} finally {
			await proxy.close();
		}
	} finally {
		await leak.close();
	}
});

test("0031 an HTTP proxy cannot send UDP", async ({ run }) => {
	const local = await localStun();
	try {
		const got = await gather(run, local.url, true, {
			server: "http://127.0.0.1:1",
		});
		expect(local.stun.requests).toEqual([]);
		expectMapping(got, new Set());
		expect(observedHostAddresses(got)).toEqual([]);
	} finally {
		await local.close();
	}
});

test("0031 direct WebRTC reports the direct mapping as a control", async ({
	run,
}) => {
	const local = await localStun();
	try {
		const got = await gather(run, local.url, true);
		expect(local.stun.requests.length, readable(got)).toBeGreaterThan(0);
		expectMapping(got, local.stun.answered);
		expect(readable(got)).toContain(local.address);
		expect(readable(got)).not.toContain(exitAddress);
	} finally {
		await local.close();
	}
});

test.for([
	true,
	false,
])("0041 SOCKS5 CONNECT and UDP use RFC 1929 authentication (accepted=%s)", async (accepted, {
	run,
}) => {
	const credentials = { username: "fixture", password: `päss ${randomUUID()}` };
	const sent = accepted
		? credentials
		: { ...credentials, password: randomUUID() };
	const proxy = await socksProxy(credentials);
	try {
		const got = await gather(run, stunURL(stunAddress), false, {
			server: proxy.url,
			...sent,
		});
		expect(proxy.logins.length).toBeGreaterThan(0);
		expect(
			proxy.logins.every(
				({ username, password }) =>
					username === sent.username && password === sent.password,
			),
		).toBe(true);
		if (accepted) {
			expect(got.visited).toBe(proxiedBody);
			expect(new Set(proxy.stun.requests)).toEqual(new Set([exitAddress]));
			expect(new Set(proxy.commands)).toEqual(new Set([1, 3]));
		} else {
			expect(got.visited).toContain("ERR_SOCKS_CONNECTION_FAILED");
			expect(proxy.stun.requests).toEqual([]);
			expect(proxy.commands).toEqual([]);
		}
	} finally {
		await proxy.close();
	}
});
