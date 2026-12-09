import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const launcher = fileURLToPath(new URL("./launcher", import.meta.url));
const repository = fileURLToPath(new URL(".", import.meta.url));

const browserProjects = [
	["build-tester", "tests/build-tester/*.test.ts"],
	["native", "tests/native/*.test.ts"],
	["protocols", "tests/playwright/*.test.ts"],
];

export default defineConfig({
	root: repository,
	test: {
		projects: [
			{
				root: launcher,
				test: {
					name: "core",
					include: ["core/tests/*.test.ts"],
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
			},
			{
				root: launcher,
				test: {
					name: "dcodebrowser",
					include: ["dcodebrowser/tests/*.test.ts"],
					setupFiles: ["dcodebrowser/tests/setup.ts"],
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
			},
			{
				root: launcher,
				test: {
					name: "mcp",
					include: ["core/tests/mcp/*.test.ts"],
					exclude: ["core/tests/mcp/real-browser.test.ts"],
					testTimeout: 120_000,
					hookTimeout: 120_000,
				},
			},
			{
				root: launcher,
				test: {
					name: "mcp-browser",
					include: ["core/tests/mcp/real-browser.test.ts"],
					testTimeout: 120_000,
					hookTimeout: 120_000,
				},
			},
			...browserProjects.map(([name, pattern]) => ({
				root: repository,
				test: {
					name,
					include: [pattern],
					fileParallelism: false,
					testTimeout: 120_000,
					hookTimeout: 30_000,
					retry: 0,
				},
			})),
		],
	},
});
