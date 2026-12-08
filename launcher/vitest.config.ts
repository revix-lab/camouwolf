import { defineConfig } from "vitest/config";

/**
 * One project per suite, run together by `pnpm test` or alone with
 * `pnpm test:<suite>`. The mcp suite spawns the built server, so it needs
 * `pnpm build` first.
 */
export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "core",
					include: ["core/tests/*.test.ts"],
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
			},
			{
				test: {
					name: "camouwolf",
					include: ["camouwolf/tests/*.test.ts"],
					setupFiles: ["camouwolf/tests/setup.ts"],
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
			},
			{
				test: {
					name: "mcp",
					include: ["core/tests/mcp/*.test.ts"],
					exclude: ["core/tests/mcp/real-browser.test.ts"],
					testTimeout: 120_000,
					hookTimeout: 120_000,
				},
			},
			{
				test: {
					name: "browser",
					include: ["core/tests/mcp/real-browser.test.ts"],
					testTimeout: 120_000,
					hookTimeout: 120_000,
				},
			},
		],
	},
});
