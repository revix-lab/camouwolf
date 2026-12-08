import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NewContext } from "camouwolf";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { test } from "../browser.js";
import {
	compare,
	type Fields,
	fontFamilies,
	foreignFonts,
	type Report,
	speechText,
} from "./expectations.js";
import { servedLanguages } from "./languages.js";
import { summarize } from "./policy.js";

declare const buildTester: { probe(request: unknown): Promise<Fields> };

const variants = [
	{},
	{ locale: "de-DE", config: { timezone: "Europe/Berlin", voices: [] } },
	{ locale: "ja-JP", config: { timezone: "Asia/Tokyo" } },
	{ locale: "en-GB", config: { timezone: "America/Sao_Paulo" } },
];

const files = new Map(
	["index.html", "checks.js", "worker.js"].map((name) => [
		`/${name}`,
		readFileSync(new URL(`./page/${name}`, import.meta.url)),
	]),
);

async function site() {
	let navigation: Fields = {};
	const server = createServer((request, response) => {
		const path = (request.url ?? "").split("?")[0];
		const key = path === "/" ? "/index.html" : path;
		const headers = request.headers;
		response.setHeader("Cache-Control", "no-store");
		response.setHeader(
			"Accept-CH",
			"Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model, Sec-CH-UA-Full-Version-List, Sec-CH-UA-WoW64, Device-Memory, Sec-CH-Device-Memory",
		);
		if (key === "/headers") {
			response.setHeader("Content-Type", "application/json");
			response.end(JSON.stringify(headers));
			return;
		}
		const body = files.get(key);
		if (!body) {
			response.writeHead(404).end();
			return;
		}
		if (key === "/index.html") navigation = headers;
		response.setHeader(
			"Content-Type",
			key.endsWith(".html")
				? "text/html; charset=utf-8"
				: "text/javascript; charset=utf-8",
		);
		response.end(body);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
		navigation: () => navigation,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

async function pageProbe(page: Page, config: Fields) {
	const params = [
		...new Set([
			...Object.keys(config["webGl:parameters"] ?? {}),
			...Object.keys(config["webGl2:parameters"] ?? {}),
		]),
	];
	const fonts = fontFamilies(config);
	const result: Fields = await page.evaluate(
		(request) => buildTester.probe(request),
		{
			webglParameters: params,
			webgl2Parameters: params,
			fonts: [
				...new Set([
					...Object.keys(fonts),
					...Object.values(fonts),
					...foreignFonts,
				]),
			],
			systemColors: Object.keys(config.systemColors ?? {}).sort(),
		},
	);
	result.apis = await page.evaluate(`(async () => {
  const settle = (p) => Promise.race([
   p.then((v) => String(v), (e) => e.name + ': ' + e.message),
   new Promise(resolve => setTimeout(() => resolve('still pending after 5s'), 5000))
  ]);
  return {
   share: typeof navigator.share === 'function',
   bluetooth: navigator.bluetooth ? {
    availability: await settle(navigator.bluetooth.getAvailability()),
    requestDevice: await settle(navigator.bluetooth.requestDevice({acceptAllDevices: true})),
   } : null,
  };
 })()`);
	await page.evaluate(() => {
		const paragraph = document.createElement("p");
		paragraph.id = "editing";
		paragraph.style.font = "32px monospace";
		paragraph.textContent = "alpha beta";
		document.body.prepend(paragraph);
	});
	const box = await page.locator("#editing").boundingBox();
	if (!box) throw new Error("Editing probe has no bounding box");
	await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);
	result.doubleClick = await page.evaluate(() => String(getSelection()));
	result.colors = await page.evaluate(() =>
		Array.from({ length: 17 }, (_, bits) => bits).filter(
			(bits) => matchMedia(`(color: ${bits})`).matches,
		),
	);

	result.speech = {};
	for (const [kind, local] of [
		["local", "1"],
		["network", "0"],
	]) {
		const voice = (config.voices ?? [])
			.find((value: string) => value.split("|")[3] === local)
			?.split("|")[0];
		if (!voice) continue;
		result.speech[kind] =
			await page.evaluate(`(([name, text]) => new Promise((resolve) => {
   const utterance = new SpeechSynthesisUtterance(text);
   utterance.voice = speechSynthesis.getVoices().find(v => v.name === name);
   const events = [];
   const t0 = performance.now();
   const record = e => {
    const event = {type: e.type, at: Math.round(performance.now() - t0)};
    if (e.type === 'boundary') {
     event.name = e.name;
     event.charIndex = e.charIndex;
     if (e.name === 'word') event.charLength = e.charLength;
    }
    if (e.type === 'error') event.error = e.error;
    events.push(event);
    if (e.type === 'end' || e.type === 'error') resolve(events);
   };
   for (const type of ['start', 'boundary', 'end', 'error']) utterance.addEventListener(type, record);
   setTimeout(() => resolve(events), 15000);
   speechSynthesis.speak(utterance);
  }))(${JSON.stringify([voice, speechText])})`);
	}
	return result;
}

test.for(
	variants.map((options, index) => ({ options, index: String(index) })),
)("identity macos-$index", async ({ options, index }, { run }) => {
	const { browser, config, args } = await run.claimed(
		options,
		Number(index) + 1,
	);
	const local = await site();
	try {
		const page = await browser.newPage({ viewport: null });
		expect((await page.goto(local.url))?.status()).toBe(200);
		await page.waitForSelector("#result", {
			state: "attached",
			timeout: 60_000,
		});
		const text = await page.locator("#result").textContent();
		const collected = JSON.parse(text ?? "") as {
			error?: string;
			collected: Fields;
			checks: Report;
		};
		expect(collected.error).toBeUndefined();
		const probe = await pageProbe(page, config);
		const result = summarize({
			Launch: { launched: { passed: true, detail: "" } },
			...collected.checks,
			...compare(
				config,
				servedLanguages(args),
				collected.collected,
				probe,
				local.navigation(),
			),
		});
		console.log(
			`macos-${index}: ${result.passed} passed, ${result.failures.length} failed, ${result.observations.length} reported`,
		);
		for (const message of result.observations)
			console.log(`reported: ${message}`);
		expect(result.failures, result.failures.join("\n")).toEqual([]);
	} finally {
		try {
			await run.close(browser);
		} finally {
			await local.close();
		}
	}
});

test("0034 context-local identity reaches the page and its request", async ({
	run,
}) => {
	const { browser, config } = await run.claimed(
		{ locale: "de-DE", config: { timezone: "Europe/Berlin", voices: [] } },
		5,
	);
	const local = await site();
	try {
		const memory = config["navigator.deviceMemory"] === 8 ? 4 : 8;
		const context = await NewContext(browser, {
			locale: "ja-JP",
			timezoneId: "Asia/Tokyo",
			config: { "navigator.deviceMemory": memory, voices: [] },
			i_know_what_im_doing: true,
		});
		try {
			const page = await context.newPage();
			await page.goto(local.url);
			const actual = await page.evaluate<Record<string, unknown>>(`({
    memory: navigator.deviceMemory,
    language: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
   })`);
			expect({
				...actual,
				headerLanguage: String(local.navigation()["accept-language"]).split(
					",",
				)[0],
			}).toEqual({
				memory,
				language: "ja-JP",
				timezone: "Asia/Tokyo",
				headerLanguage: "ja-JP",
			});
		} finally {
			await context.close();
		}
	} finally {
		try {
			await run.close(browser);
		} finally {
			await local.close();
		}
	}
});
