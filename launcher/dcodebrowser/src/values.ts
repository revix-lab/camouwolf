export function isPlainObject(value: unknown): value is Record<string, any> {
	if (!value || typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Empty option lists or records are treated as absent. */
export function hasValue(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (isPlainObject(value)) return Object.keys(value).length > 0;
	return Boolean(value);
}
