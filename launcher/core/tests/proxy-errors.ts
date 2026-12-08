import { inspect } from "node:util";
import { expect } from "vitest";

export function expectCredentialFree(
	error: Error,
	...credentials: string[]
): void {
	const detail = [
		error.message,
		String(error),
		inspect(error, { depth: 10 }),
	].join("\n");
	for (const credential of credentials) {
		expect(detail).not.toContain(credential);
	}
}
