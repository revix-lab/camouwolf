/**
 * TypeScript twin of python/dcodebrowser/src/exceptions.py.
 *
 * The Python hierarchy leans on builtin bases (FileNotFoundError, ValueError,
 * ImportError) that have no JS analogue; those become plain Error subclasses
 * here. Every relationship that callers actually catch on -- LocaleError,
 */

import { ValueError } from "../../core/src/exceptions.js";

// The core's own errors, so callers catch one class whichever side raised it.
export {
	CorruptedDownload,
	InvalidIP,
	InvalidLocale,
	InvalidProxy,
	LocaleError,
	NotInstalledGeoIPExtra,
	UnknownIPLocation,
	UnknownLanguage,
	UnknownTerritory,
	UnsupportedOS,
	ValueError,
} from "../../core/src/exceptions.js";

/** The Python twin relies on the builtin FileNotFoundError; JS has no such
 *  class, so version-lookup misses raise this instead. */
export class FileNotFoundError extends Error {
	constructor(message?: string) {
		super(message ?? "File couldn't be found.");
		this.name = "FileNotFoundError";
	}
}

export class InvalidPropertyType extends Error {
	constructor(message?: string) {
		super(message ?? "The property type is invalid.");
		this.name = "InvalidPropertyType";
	}
}

export class InvalidAddonPath extends FileNotFoundError {
	constructor(message?: string) {
		super(message ?? "The addon path is invalid.");
		this.name = "InvalidAddonPath";
	}
}

export class NonChromeFingerprint extends Error {
	constructor(message?: string) {
		super(message ?? "A passed fingerprint is not a Chrome fingerprint.");
		this.name = "NonChromeFingerprint";
	}
}

export class InvalidOS extends Error {
	constructor(message?: string) {
		super(message ?? "The target OS is invalid.");
		this.name = "InvalidOS";
	}
}

/** Python's RuntimeError. */
export class RuntimeError extends Error {
	name = "RuntimeError";
}

/** Python's KeyError. */
export class KeyError extends Error {
	name = "KeyError";
}

/** Python's NotImplementedError: an option DCodeBrowser refuses rather than ignores. */
export class NotImplementedError extends Error {
	name = "NotImplementedError";
}

/** Raised when `config` names a property the browser does not read. */
export class UnknownProperty extends KeyError {
	name = "UnknownProperty";
}

/**
 * Raised when the identity contradicts itself in a way a page can read, such
 * as a user agent and client hints naming different operating systems.
 */
export class IncoherentIdentity extends ValueError {
	name = "IncoherentIdentity";
}

/** Where an exit is: its country code and its IANA timezone. */
export interface ExitPlace {
	country: string;
	timezone: string;
}

/**
 * Raised when a saved identity's exit is now in another country or timezone
 * than at its creation. The identity is one person in one place; another
 * region is another environment, so nothing is launched.
 */
export class ExitMoved extends Error {
	name = "ExitMoved";
	constructor(
		readonly from: ExitPlace,
		readonly to: ExitPlace,
	) {
		super(
			`The exit moved from ${from.country} (${from.timezone}) to ${to.country} (${to.timezone}). ` +
				"An identity stays where it was created: create a new one for this region.",
		);
	}
}

/**
 * Raised when a saved identity's config no longer matches its digest: a host
 * fact it is drawn against has changed. `keys` names the changed keys, never
 * their values; to accept the change, save `{...identity, configDigest:
 * digest}` and launch again.
 */
export class IdentityDrift extends Error {
	name = "IdentityDrift";
	constructor(
		readonly keys: string[],
		readonly digest: Record<string, string>,
	) {
		super(
			`The identity's config changed on this host: ${keys.join(", ")}. ` +
				"Save the new digest to accept it.",
		);
	}
}

/** Raised when the identity claims an OS this host cannot pass for. */
export class UnsupportedOSSpoof extends ValueError {
	name = "UnsupportedOSSpoof";
}
