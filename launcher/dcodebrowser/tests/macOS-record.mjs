const M1 = "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)";
export const MACOS_RECORD = {
	navigator: {
		userAgent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
		platform: "MacIntel",
		hardwareConcurrency: 8,
		deviceMemory: 8,
	},
	screen: {
		width: 1440,
		height: 900,
		availWidth: 1440,
		availHeight: 875,
		colorDepth: 24,
	},
	window: {
		screenX: 120,
		outerWidth: 1100,
		outerHeight: 700,
		devicePixelRatio: 2,
	},
	gpu: { vendor: "Google Inc. (Apple)", renderer: M1 },
	webgl: { renderer: M1 },
	webgl2: { renderer: M1 },
	voices: [
		{
			name: "Samantha",
			lang: "en-US",
			voiceURI: "Samantha",
			localService: true,
			default: true,
		},
	],
};
