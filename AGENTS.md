# AGENTS.md

Instructions for any coding agent working in this repository or writing code
against DCodeBrowser. `CLAUDE.md` only imports this file, so there is one set of
rules. Edit them here.

---

## Before you touch anything

1. **Read [`ci/tribal-rules.yml`](ci/tribal-rules.yml).** It lists the decisions
   this repo has already made, each with its reason. They are checked by
   `tests/native/test_tribal_rules.py`. Do not reopen one without new evidence.
   When a new decision is argued and settled, add it there.
2. **Work on a branch off `main`**, the trunk.
3. **Nothing private goes in a file, commit message or pull request**: no
   credentials, no machine paths, no names of other private projects, no
   per-vector detail from the stealth scan.

## Before you write a function

Search for an existing implementation first: `ci/`, `browser/scripts/`,
`scripts/`, `browser/additions/`, and the launcher in `launcher/`
(`dcodebrowser/src`, `core/src`). If something close exists, extend it. Duplicated logic is
a serious defect here: the copies drift, and a fingerprint built from two
drifting copies is detectable.

## Code

- **Less code.** Make minimal, general changes, and delete dead code when you
  find it. No scratch files, saved test output, commented-out code or `TODO`
  notes to self.
- **No band-aids.** Fix the main flow. A special case at the call site is a bug
  relocated, not fixed.
- **Fallbacks are a last resort.** They turn a loud failure into a silent wrong
  answer, and in an anti-detect browser a silent wrong answer is a fingerprint.
- **Check real data before inventing a value.** Every spoofed value must be
  something a real device reports. Take it from the recorded distributions
  (fpgen, `launcher/`), not from memory.
- **Every config key has three ends**: a patch that reads it, an entry in
  `browser/settings/properties.json`, and a launcher that writes it. A key
  missing one end fails silently; `python3 scripts/check-config-keys.py` checks
  all three.
- **Comments say why, in a sentence or two.** A longer explanation is a
  decision: put it in `ci/tribal-rules.yml` or `docs/`.
- **Documentation ships with the change** that made it true.

## Tests

- **Run the failing test, not the whole suite.** CI runs the full pipeline.
- **Every bug gets a regression test**: reproduce it with a test and see the
  test fail, fix the bug, see it pass, land both.
- **No flakes.** An intermittent failure means something is non-deterministic.
  Fix that. Never retry, loosen a threshold or skip the test to get green.
- **A missing prerequisite fails; it never passes as a skip.**
- **Never open a browser window on a desktop.** The test framework
  (`tests/browser.ts`) launches headless; only the person at the machine sets
  `DCODEBROWSER_TEST_HEADED=1`.

## Security

- **Never commit a credential.**
- **Least privilege** for workflows: `permissions:` per job, and only what that
  job needs.
- **Hosted runners only.** No job runs on a self-hosted runner, which would
  execute a fork's pull request (`ci/tribal-rules.yml`: `hosted-runners-only`).

---

# Repository

## What this is

DCodeBrowser is an anti-detect Chromium for web scraping and automation. This is a
hard fork for local use on an Apple Silicon Mac: it builds macOS arm64 only and
publishes nothing. The repo is **not the Chromium source**. It is a patch
series, a build system and a launcher: `browser/scripts/build.sh` syncs Chromium
at the tag pinned in `browser/upstream.sh`, applies `browser/patches/` in the
order `series` lists, copies in `browser/additions/`, and compiles. The identity
a page sees is answered from C++, from a config the launcher passes in
`DCODEBROWSER_CONFIG_n` environment variables, so there is no injected JavaScript for a
page to find.

| Path | What it is |
|---|---|
| `browser/upstream.sh` | The pin: Chromium `version`, DCodeBrowser `release`, `milestone`. |
| `browser/patches/` | The patch series, one behaviour per patch; `series` is the order. [`docs/PATCHES.md`](docs/PATCHES.md) describes each. |
| `browser/additions/dcodebrowsercfg/` | The C++ config layer the patches read. |
| `browser/settings/properties.json` | Every config key and its type. The launcher reads this file. |
| `browser/scripts/` | `build.sh`, `fetch-sources.sh` (a mirror of only the files the series touches), `mkpatch.py`, `apply-patches.sh`, `generate-branding.py`. |
| `launcher/` | The TypeScript launcher and MCP server: `dcodebrowser/` draws an identity with fpgen, checks it for coherence and launches the binary through Playwright; `core/` is the shared code. |
| `scripts/` | Patch checkers (`check-*.py`), generators (`gen-*.py`), `build-dcodebrowser-incremental.sh`, `package-dcodebrowser.sh`. |
| `tests/` | The Node browser suites and the settled-decision rules; [`tests/README.md`](tests/README.md). |
| `ci/` | The static checks; [`ci/README.md`](ci/README.md). |
| `docs/` | Patch notes and measurement records. |

## Building

Built on the Apple Silicon Mac it runs on, with Xcode. A cold build needs about
120 GB of disk and several hours.

```bash
bash browser/scripts/build.sh               # sync, patch, compile (DCODEBROWSER_STAGES picks stages)
bash scripts/build-dcodebrowser-incremental.sh # warm tree: re-apply the series, rebuild what changed
bash scripts/package-dcodebrowser.sh           # the app the launcher runs, smoke-tested
```

`DCODEBROWSER_BUILD_DIR` is where the Chromium checkout lives. The header of
`browser/scripts/build.sh` lists the resource and network caps; use them on a
shared machine.

## Changing a patch

Never hand-edit a `.patch` file. Author against the pinned tag:

```bash
bash browser/scripts/fetch-sources.sh               # mirror the pinned tag's copy of the touched files
cp -r browser/.pristine/<version> browser/.work
$EDITOR browser/.work/<file>
python3 browser/scripts/mkpatch.py 0002-navigator-identity <file> [<file> ...]
python3 -m ci.run_patch_guards                      # the series still applies, keys still line up
```

## Testing

| You changed | Run |
|---|---|
| A patch, `browser/additions/`, `properties.json` | `python3 -m ci.run_patch_guards`, then against a build: `DCODEBROWSER_EXECUTABLE_PATH=<app> pnpm test:browser` |
| The launcher | `pnpm typecheck` and `pnpm --filter dcodebrowser test`, then `pnpm test:browser` against a build |
| `ci/` itself, a workflow | `python3 -m pytest ci/tests -q` and `python3 -m ci.run_native --subset rules` |

---

# Using DCodeBrowser

The launch options are `LaunchOptions` in `launcher/dcodebrowser/src/utils.ts`,
each with its documentation. The browser is the local build: pass
`executable_path` or set `DCODEBROWSER_EXECUTABLE_PATH`.

- **Do not set identity values by hand.** The identity is drawn as a whole; a
  Playwright `userAgent`, or a `navigator.*` key in `config`, leaves the rest
  describing a different machine. Use `os`, `screen`, `window`, `locale` and
  `geoip`.
- **One identity per context.** `NewContext()` draws a context its own identity
  on the browser's OS, screen, window and core count; a plain `newContext()`
  keeps the launch's. A context-level user agent or device descriptor does not
  override either.
- **Use `geoip: true` with a proxy**, or the timezone and locale are the
  identity's and not the exit's.
- **Name the proxy in `proxy`** (`http`, `https`, `socks5`). Without it the
  browser connects directly, never through the system proxy, and Chromium's
  proxy switches are refused.
- **`os` values are lowercase** `windows`, `macos`, `linux`.
- **Version limits:** Playwright below 1.63; Node.js 22.15 or newer.
