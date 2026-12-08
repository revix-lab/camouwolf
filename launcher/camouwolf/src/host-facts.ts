import { AsyncLocalStorage } from "node:async_hooks";

// A long-lived process outlives a font install or a network change, so a host
// fact is read once per launch and shared by every draw in it, never longer;
// concurrent launches each read their own.
const launches = new AsyncLocalStorage<Map<string, unknown>>();

/** Run one launch entry, which reads each host fact at most once. */
export function oneLaunch<T>(task: () => Promise<T>): Promise<T> {
	return launches.run(new Map(), task);
}

/** `read()`, once per launch; read afresh outside one. A throw is not kept. */
export function hostFact<T>(name: string, read: () => T): T {
	const facts = launches.getStore();
	if (!facts) return read();
	if (!facts.has(name)) facts.set(name, read());
	return facts.get(name) as T;
}
