# Tests

Install the root pnpm workspace on macOS arm64. Use the locally built executable
for browser tests.

```sh
pnpm install --frozen-lockfile
export DCODEBROWSER_EXECUTABLE_PATH=/path/to/DCodeBrowser.app/Contents/MacOS/DCodeBrowser
pnpm test:browser
```

The browser projects use Vitest and the public DCodeBrowser launcher. The
executable path is required. Browsers launch headless by default. Set
`DCODEBROWSER_TEST_HEADED=1` to open real windows during an interactive run.

Each test sets Chromium’s supported `BREAKPAD_DUMP_LOCATION` to its temporary
directory. This keeps Crashpad active for the renderer crash test and keeps its
minidump out of the user's Chromium profile. The suite checks for leftover
DCodeBrowser processes after Vitest exits.

| Project | Coverage |
| --- | --- |
| `build-tester` | Four macOS identity draws and comparisons with the unmodified local page probes, including request headers and workers. Headless and WebGPU observations run and are reported separately. |
| `native` | Process and profile cleanup, crash recovery, canvas readback, WebRTC, Bluetooth, the UI language, colour depth, the refused per-context identity, launch behavior and HTTP(S) proxy authentication through a local Basic proxy (patch 0050). The Bluetooth control uses Apple's controller inventory. |
| `protocols` | macOS wheel deltas, drag buttons, trusted automation input and closed shadow roots. The native SOCKS5 fixture exercises authenticated page and WebRTC traffic for patch 0041. |

To run one project after building the launcher, use
`pnpm exec vitest run --project <project>`. Passing a test path restricts that
project further. The launcher keeps its own entry points.

```sh
pnpm --dir launcher test
pnpm --dir launcher test:browser
pnpm typecheck
python3 -m ci.run_native --subset rules
```

The settled-decision rules are Python (see [`ci/README.md`](../ci/README.md)).
The Node projects do not need Chromium source files.
