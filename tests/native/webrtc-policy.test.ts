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

test("unblocked WebRTC gathers a host candidate without an ICE server", async ({ run }) => {
 const got = await run.page((page) => page.evaluate<Candidates>(GATHER));
 expect(got.candidates.some((candidate) => candidate.includes(" typ host ")), JSON.stringify(got)).toBe(true);
});

test.for([false, true])("0030 suppresses UDP candidates with proxy=%s", async (proxied, { run }) => {
 const got = await run.page((page) => page.evaluate<Candidates>(GATHER), {
  block_webrtc: true,
  ...(proxied ? { proxy: { server: "socks5://127.0.0.1:1" } } : {}),
 });
 expect(got).toEqual({ candidates: [], sdp: ["c=IN IP4 0.0.0.0"] });
});
