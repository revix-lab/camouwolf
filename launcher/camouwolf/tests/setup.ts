/**
 * Every test file runs without the user's own defaults file.
 */
import * as os from "node:os";
import * as path from "node:path";

process.env.CAMOUWOLF_DEFAULTS = path.join(
	os.tmpdir(),
	`camouwolf-no-user-defaults-${process.pid}`,
	"defaults.json",
);
