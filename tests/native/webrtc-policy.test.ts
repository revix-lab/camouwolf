import type { Page } from "playwright-core";
import { expect } from "vitest";
import { test } from "../browser.js";

const GATHER = `async () => {
  const pc = new RTCPeerConnection();
  const candidates = [];
  pc.onicecandidate = (e) => e.candidate && candidates.push(e.candidate.candidate);
  pc.createDataChannel('x');
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((done) => {
    if (pc.iceGatheringState === 'complete') done();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && done();
    setTimeout(done, 10000);
  });
  const sdp = pc.localDescription.sdp.split('\\r\\n').filter((l) => /^(c=|a=candidate)/.test(l));
  pc.close();
  return { candidates, sdp };
}`;

type Candidates = { candidates: string[]; sdp: string[] };

async function gather(page: Page) {
	const url = "http://127.0.0.1:18080/webrtc";
	await page.route(url, (route) =>
		route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
	);
	await page.goto(url);
	return page.evaluate<Candidates>(`(${GATHER})()`);
}

test("unblocked WebRTC gathers a host candidate without an ICE server", async ({
	run,
}) => {
	const got = await run.page(gather);
	expect(
		got.candidates.some((candidate) => candidate.includes(" typ host ")),
		JSON.stringify(got),
	).toBe(true);
});

test.for([
	false,
	true,
])("0030 suppresses UDP candidates with proxy=%s", async (proxied, { run }) => {
	const got = await run.page(gather, {
		block_webrtc: true,
		...(proxied ? { proxy: { server: "socks5://127.0.0.1:1" } } : {}),
	});
	expect(got).toEqual({ candidates: [], sdp: ["c=IN IP4 0.0.0.0"] });
});
