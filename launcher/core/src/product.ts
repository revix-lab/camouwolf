import { userCacheDir } from "./host.js";

export const CHROMIUM = { name: "chromium" } as const;
export type Engine = typeof CHROMIUM;

export class Product {
	constructor(
		/** The package and cache name: "camoufox", "dcodebrowser". */
		readonly name: string,
		/** The name in messages: "Camoufox", "DCodeBrowser". */
		readonly title: string,
		readonly engine: Engine,
	) {}

	get cacheDir(): string {
		return userCacheDir(this.name);
	}

	/** This launcher's name for an environment variable: DCODEBROWSER_<key>. */
	envVar(key: string): string {
		return `${this.name.toUpperCase()}_${key}`;
	}

	getenv(key: string): string | undefined {
		return process.env[this.envVar(key)];
	}
}
