/**
 * TypeScript twin of python/camouwolf/src/exceptions.py.
 *
 * The Python hierarchy leans on builtin bases (FileNotFoundError, ValueError,
 * ImportError) that have no JS analogue; those become plain Error subclasses
 * here. Every relationship that callers actually catch on -- LocaleError,
 */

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

/** Python's ValueError. */
export class ValueError extends Error {
	name = "ValueError";
}

/** Python's RuntimeError. */
export class RuntimeError extends Error {
	name = "RuntimeError";
}

/** Python's KeyError. */
export class KeyError extends Error {
	name = "KeyError";
}

/** Python's NotImplementedError: an option Camouwolf refuses rather than ignores. */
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

/** Raised when the identity claims an OS this host cannot pass for. */
export class UnsupportedOSSpoof extends ValueError {
	name = "UnsupportedOSSpoof";
}
