import { execFileSync } from "node:child_process";
import { isDeepStrictEqual as equal } from "node:util";

export type Fields = Record<string, any>;

// A Mac identity claims no platformVersion: Chrome reports the host's macOS,
// as major.minor.patch, which its fonts and emoji agree with.
const hostMacVersion = [
	...execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" })
		.trim()
		.split("."),
	"0",
	"0",
]
	.slice(0, 3)
	.join(".");
export type Check = { passed: boolean; detail: string };
export type Report = Record<string, Record<string, Check>>;
const label = (value: unknown) => JSON.stringify(value) ?? String(value);
export const foreignFonts = [
	"Segoe UI",
	"Calibri",
	"DejaVu Sans",
	"Liberation Sans",
	"Ubuntu",
];
export const speechText = "Hello there. A short test.";

export function fontFamilies(claimed: Fields) {
	return Object.fromEntries(
		(claimed.fonts ?? []).map((name: string) => [
			name,
			name
				.replace(
					/\s+(Bold|Italic|Oblique|Light|Medium|Semibold|Semilight|Black|Thin|Regular|Condensed|ExtraLight|ExtraBold|Heavy|Demi|DemiBold|Book|Narrow)\b.*$/i,
					"",
				)
				.trim() || name,
		]),
	) as Record<string, string>;
}

export function headerLanguages(languages: string[]) {
	const expanded = languages.flatMap((tag, index) => {
		const base = tag.split("-")[0];
		return base !== "x" &&
			base !== "i" &&
			languages[index + 1]?.split("-")[0] !== base
			? [tag, base]
			: [tag];
	});
	return [...new Set(expanded)];
}

function brands(list: { brand: string; version: string }[] = []) {
	return list.map(({ brand, version }) => `${brand}=${version}`).sort();
}

function wireBrands(header = "") {
	return brands(
		[...header.matchAll(/"((?:[^"\\]|\\.)*)";\s*v="([^"]*)"/g)].map(
			([, brand, version]) => ({
				brand: JSON.parse(`"${brand}"`),
				version,
			}),
		),
	);
}

function zoneOffset(zone: string, when: Date) {
	const offset =
		new Intl.DateTimeFormat("en", {
			timeZone: zone,
			timeZoneName: "longOffset",
		})
			.formatToParts(when)
			.find(({ type }) => type === "timeZoneName")?.value ?? "";
	if (offset === "GMT") return { minutes: 0, stamp: "GMT+0000" };
	const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset);
	if (!match)
		throw new Error(`Unexpected Node timezone offset ${offset} in ${zone}`);
	return {
		minutes:
			(match[1] === "+" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])),
		stamp: `GMT${match[1]}${match[2]}${match[3]}`,
	};
}

export function compare(
	claimed: Fields,
	served: string[] | null,
	got: Fields,
	probe: Fields,
	navigation: Fields,
): Report {
	const report: Report = {};
	function category(name: string) {
		const group = (report[name] = {} as Record<string, Check>);
		function check(key: string, passed: unknown, detail: string) {
			group[key] = { passed: Boolean(passed), detail };
		}
		const same = (key: string, seen: unknown, expected: unknown) =>
			check(
				key,
				equal(seen, expected),
				`expected ${label(expected)}, saw ${label(seen)}`,
			);
		const claim = (key: string, seen: unknown, property: string) =>
			Object.hasOwn(claimed, property)
				? same(key, seen, claimed[property])
				: check(
						key,
						false,
						`launcher did not claim ${property}; saw ${label(seen)}`,
					);
		return { check, same, claim };
	}

	const nav = got.navigator;
	const languages: string[] = nav.languages ?? [];
	const ua = String(nav.userAgent);
	const uad = got.uad ?? {};
	const high = uad.high ?? {};
	const workers = ["worker", "sharedWorker", "serviceWorker"];
	const get = (key: string) =>
		typeof got[key] === "object" && got[key] ? got[key] : {};

	{
		const { check, same, claim } = category("Navigator");
		for (const prop of [
			"userAgent",
			"platform",
			"hardwareConcurrency",
			"deviceMemory",
			"maxTouchPoints",
		]) {
			claim(prop, nav[prop], `navigator.${prop}`);
		}
		if ("navigator.languages" in claimed)
			claim("languages", languages, "navigator.languages");
		else if (served) same("languages", languages, served);
		else check("languages", languages.length > 0, label(languages));
		same("webdriver", nav.webdriver, false);
		check(
			"userAgentNamesTheOs",
			ua.includes("(Macintosh; Intel Mac OS X 10_15_7)"),
			ua,
		);
		same("platformNamesTheOs", nav.platform, "MacIntel");
		check(
			"touchMatchesMaxTouchPoints",
			!!got.media.coarsePointer === !!nav.maxTouchPoints &&
				!got.media.touchEvents,
			`maxTouchPoints ${nav.maxTouchPoints}, any-pointer: coarse ${got.media.coarsePointer}, ontouchstart ${got.media.touchEvents}`,
		);
		check(
			"primaryPointerIsAMouse",
			got.media.mouse,
			"(pointer: fine) and (hover: hover)",
		);
	}

	{
		const { check, same, claim } = category("Client Hints");
		check("userAgentData", got.uad, "navigator.userAgentData is missing");
		for (const prop of ["platform", "mobile"])
			claim(prop, uad[prop], `userAgentData.${prop}`);
		if (Object.hasOwn(claimed, "userAgentData.platformVersion"))
			claim("platformVersion", high.platformVersion, "userAgentData.platformVersion");
		else same("platformVersion", high.platformVersion, hostMacVersion);
		for (const prop of [
			"architecture",
			"bitness",
			"model",
			"uaFullVersion",
			"wow64",
		]) {
			claim(prop, high[prop], `userAgentData.${prop}`);
		}
		for (const [prop, list] of [
			["brands", uad.brands],
			["fullVersionList", high.fullVersionList],
		] as const) {
			const names = (list ?? []).map(({ brand }: { brand: string }) => brand);
			check(
				prop,
				names.length === 2 &&
					names.includes("Chromium") &&
					names.some((name: string) => name.includes("Not")),
				`expected Chromium and one GREASE brand, saw ${label(list)}`,
			);
		}
		const major = /Chrome\/(\d+)\./.exec(ua)?.[1];
		const chromium = (uad.brands ?? []).filter(
			({ brand }: { brand: string }) => !brand.includes("Not"),
		);
		check(
			"brandVersionMatchesUserAgent",
			chromium.length > 0 &&
				chromium.every(({ version }: { version: string }) => version === major),
			`UA says Chrome/${major}, brands ${label(uad.brands)}`,
		);
		check(
			"fullVersionMatchesUserAgent",
			major !== undefined && high.uaFullVersion?.split(".")[0] === major,
			`UA says Chrome/${major}, uaFullVersion ${label(high.uaFullVersion)}`,
		);
		same("platformMatchesUserAgent", uad.platform, "macOS");
		const fetched = get("fetchHeaders");
		const sources = {
			navigation,
			fetch: fetched,
			...Object.fromEntries(
				workers.map((kind) => [`${kind}Fetch`, get(kind).fetchHeaders ?? {}]),
			),
		};
		for (const [kind, headers] of Object.entries(sources)) {
			if (!Object.keys(headers).length || "error" in headers) {
				check(`${kind}Headers`, false, label(headers));
				continue;
			}
			same(`${kind}UserAgentHeader`, headers["user-agent"], ua);
			check(
				`${kind}NoHeadlessOnTheWire`,
				!label(headers).toLowerCase().includes("headless"),
				"a header names HeadlessChrome",
			);
			const accept = (headers["accept-language"] ?? "")
				.split(",")
				.filter(Boolean)
				.map((part: string) => part.split(";")[0].trim());
			same(`${kind}AcceptLanguage`, accept, headerLanguages(languages));
			if (kind === "navigation" || kind === "fetch") {
				same(
					`${kind}SecChUa`,
					wireBrands(headers["sec-ch-ua"]),
					brands(uad.brands),
				);
				same(
					`${kind}SecChUaPlatform`,
					headers["sec-ch-ua-platform"]?.replaceAll('"', ""),
					uad.platform,
				);
				same(
					`${kind}SecChUaMobile`,
					headers["sec-ch-ua-mobile"],
					uad.mobile ? "?1" : "?0",
				);
			}
		}
		const missingHighEntropy = [
			"sec-ch-ua-platform-version",
			"sec-ch-ua-arch",
			"sec-ch-ua-bitness",
			"sec-ch-ua-full-version-list",
		].filter((name) => !fetched[name]);
		if (missingHighEntropy.length) {
			check(
				"highEntropyHeadersMatchJs",
				false,
				`fetch missing ${missingHighEntropy.join(", ")} after Accept-CH`,
			);
		} else {
			same(
				"highEntropyHeadersMatchJs",
				{
					platform: fetched["sec-ch-ua-platform-version"]?.replaceAll('"', ""),
					arch: fetched["sec-ch-ua-arch"]?.replaceAll('"', ""),
					bitness: fetched["sec-ch-ua-bitness"]?.replaceAll('"', ""),
					versions: wireBrands(fetched["sec-ch-ua-full-version-list"]),
				},
				{
					platform: high.platformVersion,
					arch: high.architecture,
					bitness: high.bitness,
					versions: brands(high.fullVersionList),
				},
			);
		}

		same(
			"deviceMemoryHeadersMatchJs",
			[
				Number(fetched["device-memory"]),
				Number(fetched["sec-ch-device-memory"]),
			],
			[nav.deviceMemory, nav.deviceMemory],
		);
	}

	{
		const { check, same } = category("Worker");
		for (const kind of workers) {
			const worker = get(kind);
			if (worker.error || !Object.keys(worker).length) {
				check(`${kind}Ran`, false, worker.error ?? "no result");
				continue;
			}
			for (const prop of [
				"userAgent",
				"platform",
				"hardwareConcurrency",
				"deviceMemory",
				"languages",
			]) {
				same(`${kind}.${prop}`, worker[prop], nav[prop]);
			}
			for (const prop of ["timeZone", "locale"])
				same(`${kind}.${prop}`, worker[prop], got.intl[prop]);
			same(`${kind}.userAgentData`, worker.uad, uad);
			const { vendor, renderer } = got.webgl.webgl ?? {};
			same(
				`${kind}.webgl`,
				{ vendor: worker.webgl?.vendor, renderer: worker.webgl?.renderer },
				{ vendor, renderer },
			);
		}
	}

	{
		const { check, same } = category("Timezone & Locale");
		const intl = got.intl;
		const zone = claimed.timezone || intl.timeZone;
		same("timeZone", intl.timeZone, zone);
		for (const [key, date] of [
			["offsetNow", new Date(intl.now)],
			["offsetJanuary", new Date("2026-01-15T12:00:00Z")],
			["offsetJuly", new Date("2026-07-15T12:00:00Z")],
		] as const)
			same(key, intl[key], zoneOffset(zone, date).minutes);
		const expected = zoneOffset(zone, new Date("2026-01-15T12:00:00Z")).stamp;
		check(
			"dateStringOffset",
			intl.dateString.includes(expected),
			`expected ${expected}, saw ${intl.dateString}`,
		);
		if (claimed["locale:intl"])
			same("intlLocale", intl.locale, claimed["locale:intl"]);
		else
			check(
				"intlLocale",
				intl.locale === languages[0] ||
					languages[0]?.startsWith(`${intl.locale}-`),
				`first language ${languages[0]}, Intl ${intl.locale}`,
			);
		same(
			"intlLocalesAgree",
			[intl.numberLocale, intl.collatorLocale],
			[intl.locale, intl.locale],
		);
		check(
			"languageIsFirstLanguage",
			languages.length > 0 && nav.language === languages[0],
			`language ${label(nav.language)}, languages ${label(languages)}`,
		);
	}

	{
		const { check, same, claim } = category("WebGL");
		for (const [kind, prefix, property] of [
			["webgl", "webGl", "webglParameters"],
			["webgl2", "webGl2", "webgl2Parameters"],
		]) {
			const gl = got.webgl[kind];
			check(`${kind}Context`, gl, `no ${kind} context`);
			claim(`${kind}Vendor`, gl?.vendor, "webGl:vendor");
			claim(`${kind}Renderer`, gl?.renderer, "webGl:renderer");
			same(
				`${kind}PlainStrings`,
				[gl?.plainVendor, gl?.plainRenderer],
				["WebKit", "WebKit WebGL"],
			);
			const key = `${prefix}:parameters`;
			const wanted =
				claimed[key] ??
				(kind === "webgl2" ? claimed["webGl:parameters"] : undefined);
			const parameters = Object.entries(wanted ?? {});
			const bad = parameters.filter(
				([p, v]) =>
					!equal(probe[property][p], v) &&
					!(
						kind === "webgl2" &&
						!Object.hasOwn(claimed, key) &&
						probe[property][p] == null
					),
			);
			check(
				`${kind}Parameters`,
				parameters.length > 0 && !bad.length,
				parameters.length > 0
					? bad
							.map(
								([p, v]) =>
									`${p}: expected ${label(v)}, saw ${label(probe[property][p])}`,
							)
							.join("; ")
					: `no parameters in ${key}`,
			);
			same(
				`${kind}ShaderConstantsMatchParameters`,
				probe.shaderConstants[kind],
				[],
			);
			const extensions: string[] | undefined =
				claimed[`${prefix}:supportedExtensions`];
			if (extensions)
				same(
					`${kind}Extensions`,
					(gl?.extensions ?? []).filter(
						(extension: string) => !extensions.includes(extension),
					),
					[],
				);
			const formats = claimed[`${prefix}:shaderPrecisionFormats`];
			if (formats) {
				const wrong = Object.entries(formats).filter(
					([key, value]) => !equal(gl?.shaderPrecisionFormats?.[key], value),
				);
				check(
					`${kind}ShaderPrecision`,
					!wrong.length,
					wrong
						.slice(0, 6)
						.map(
							([key, value]) =>
								`${key}: expected ${label(value)}, saw ${label(gl?.shaderPrecisionFormats?.[key])}`,
						)
						.join("; "),
				);
			}
		}
		const renderer = got.webgl.webgl?.renderer ?? "";
		check(
			"rendererNamesTheOs",
			!renderer.includes("Direct3D") && /Metal|Apple/.test(renderer),
			renderer,
		);
	}

	category("Editing").same("doubleClickSelection", probe.doubleClick, "alpha");
	{
		const { same } = category("Platform APIs");
		same("webShare", probe.apis.share, true);
		same("webBluetooth", probe.apis.bluetooth, {
			availability: "false",
			requestDevice: "NotFoundError: Bluetooth adapter not available.",
		});
	}

	{
		const { check, same, claim } = category("Screen & Window");
		const { screen, window } = got;
		for (const prop of [
			"width",
			"height",
			"availWidth",
			"availHeight",
			"availLeft",
			"availTop",
			"colorDepth",
		]) {
			claim(`screen.${prop}`, screen[prop], `screen.${prop}`);
		}
		same("screen.pixelDepth", screen.pixelDepth, screen.colorDepth);
		for (const prop of ["outerWidth", "outerHeight", "screenX", "screenY"])
			claim(`window.${prop}`, window[prop], `window.${prop}`);
		check(
			"availWithinScreen",
			screen.availWidth <= screen.width && screen.availHeight <= screen.height,
			label(screen),
		);
		check(
			"windowWithinScreen",
			window.outerWidth <= screen.width &&
				window.outerHeight <= screen.height &&
				window.innerWidth <= window.outerWidth &&
				window.innerHeight <= window.outerHeight,
			`window ${label(window)} screen ${label(screen)}`,
		);
		check(
			"mediaQueriesAgree",
			got.media.deviceWidth && got.media.deviceHeight && got.media.colorDepth,
			`screen.colorDepth=${screen.colorDepth}; media matched color bits ${label(probe.colors)}; ${label(got.media)}`,
		);
		if ("window.devicePixelRatio" in claimed)
			claim(
				"devicePixelRatio",
				window.devicePixelRatio,
				"window.devicePixelRatio",
			);
	}

	{
		const { check, same } = category("Fonts");
		const families = Object.entries(fontFamilies(claimed));
		const missing = families
			.filter(([name, family]) => !probe.fonts[name] && !probe.fonts[family])
			.map(([name]) => name);
		check(
			"claimedFontsResolve",
			families.length > 0 && !missing.length,
			`${missing.length} of ${families.length} missing: ${missing.slice(0, 12).join(", ")}`,
		);
		// On macOS a family can be locally installed. Report only an unclaimed one.
		same(
			"noForeignOsFonts",
			foreignFonts.filter(
				(name) =>
					probe.fonts[name] && !Object.hasOwn(fontFamilies(claimed), name),
			),
			[],
		);
	}

	{
		const { check, same } = category("Voices");
		const voices = (got.voices ?? []).map(
			(v: Fields) =>
				`${v.name}|${v.lang}|${v.voiceURI}|${Number(v.localService)}|${Number(v.default)}`,
		);
		if ("voices" in claimed) same("voices", voices, claimed.voices);
		else check("voices", true, `none claimed; saw ${voices.length}`);
		for (const [kind, events] of Object.entries(probe.speech) as [
			string,
			Fields[],
		][]) {
			const words =
				kind === "local"
					? [...speechText.matchAll(/\S+/g)].map((word) => ({
							type: "boundary",
							name: "word",
							charIndex: word.index,
							charLength: word[0].length,
						}))
					: [];
			const expected = [{ type: "start" }, ...words, { type: "end" }];
			const sequence = events.map(
				({ at: _at, error: _error, ...event }) => event,
			);
			check(
				`speak.${kind}`,
				equal(sequence, expected) && events.at(-1)?.at >= 600,
				`wanted ${label(expected)}, saw ${label(events)}`,
			);
		}
	}

	{
		const { check, same, claim } = category("Other Surfaces");
		same("canvasStable", got.canvas[1], got.canvas[0]);
		const storage = get("storage");
		check(
			"storageQuota",
			Number.isInteger(storage.quota) &&
				storage.quota - (storage.usage ?? 0) === 10 * 2 ** 30,
			label(storage),
		);
		if ("mediaDevices:enumerated" in claimed) {
			const kinds = claimed["mediaDevices:enumerated"].map(
				(entry: string) => entry.split("|")[0],
			);
			same("mediaDevices", got.mediaDevices, kinds);
			same(
				"mediaDeviceClasses",
				got.mediaDeviceClasses,
				kinds.map((kind: string) =>
					kind.endsWith("input")
						? `${kind}:InputDeviceInfo:branded`
						: `${kind}:MediaDeviceInfo`,
				),
			);
		}
		if ("keyboard.layoutMap" in claimed) {
			const actual = got.keyboard;
			check(
				"keyboardLayout",
				Array.isArray(actual) &&
					equal([...actual].sort(), [...claimed["keyboard.layoutMap"]].sort()),
				`expected ${label(claimed["keyboard.layoutMap"])}, saw ${label(actual)}`,
			);
		}
		same(
			"keyboardLayoutObeysPermissionsPolicy",
			got.keyboardBlocked,
			"SecurityError",
		);
		if (claimed.systemColors) {
			const colors = Object.fromEntries(
				Object.keys(claimed.systemColors).map((key) => [
					key,
					probe.systemColors[key],
				]),
			);
			same("systemColors", colors, claimed.systemColors);
		}
		if ("webGpu:preferredCanvasFormat" in claimed)
			claim(
				"webgpuCanvasFormat",
				got.preferredCanvasFormat,
				"webGpu:preferredCanvasFormat",
			);
	}

	if ("media:platformDecoders" in claimed) {
		const { check, same } = category("Media Codecs");
		const codecs = get("codecs");
		const decoders: string[] = claimed["media:platformDecoders"];
		const encoders: string[] = claimed["media:platformEncoders"];
		for (const [key, field, list] of [
			["webCodecsHardwareDecode", "hardwareDecode", decoders],
			["decodingInfoPowerEfficient", "powerEfficient", decoders],
			["webCodecsHardwareEncode", "hardwareEncode", encoders],
		] as const) {
			const seen = codecs[field] ?? {};
			check(
				key,
				Object.keys(seen).length &&
					Object.entries(seen).every(
						([codec, answer]) => answer === list.includes(codec),
					),
				`claimed ${label(list)}, saw ${label(seen)}`,
			);
		}
		const hevc = decoders.includes("hevc");
		const aac = encoders.includes("aac");
		same("hevcPlayback", codecs.hevcPlayback, {
			canPlayType: hevc ? "probably" : "",
			mse: hevc,
		});
		same("aacEncode", codecs.aacEncode, {
			audioEncoder: aac,
			mediaRecorder: aac,
		});
		same("hevcRecord", codecs.hevcRecord, encoders.includes("hevc"));
		for (const [name, key, side] of [
			["rtcSendFormats", "media:rtcEncodeFormats", "send"],
			["rtcReceiveFormats", "media:rtcDecodeFormats", "receive"],
		]) {
			const wanted: string[] = claimed[key];
			const actual: string[] | undefined = codecs.rtc?.[side];
			const missing = wanted.filter((entry) => !actual?.includes(entry));
			const extra = actual?.filter(
				(entry) =>
					!wanted.includes(entry) &&
					(entry.startsWith("H265|") || entry.includes("profile-level-id=64")),
			);
			check(
				name,
				Array.isArray(actual) && !missing.length && !extra?.length,
				`missing ${label(missing)}, extra ${label(extra)}`,
			);
		}
	}

	if ("battery:level" in claimed) {
		const charging = claimed["battery:charging"];
		category("Battery").same("getBattery", got.battery, {
			charging,
			level: claimed["battery:level"],
			chargingTime:
				charging && claimed["battery:level"] >= 1 ? "0" : "Infinity",
			dischargingTime: "Infinity",
		});
	}
	if ("webGpu:vendor" in claimed) {
		const { same } = category("WebGPU");
		same(
			"adapterInfo",
			[got.webgpu?.vendor, got.webgpu?.architecture],
			[claimed["webGpu:vendor"], claimed["webGpu:architecture"]],
		);
		if ("webGpu:subgroupMinSize" in claimed)
			same(
				"subgroupSizes",
				[got.webgpu?.subgroupMinSize, got.webgpu?.subgroupMaxSize],
				[claimed["webGpu:subgroupMinSize"], claimed["webGpu:subgroupMaxSize"]],
			);
	}

	return report;
}
