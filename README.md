<p align="center">
  <img src="browser/assets/DCodeBrowserLogo.svg" alt="DCodeBrowser" width="160">
</p>

<h1 align="center">DCodeBrowser</h1>

<h4 align="center">An open source anti-detect Chromium for web scraping and AI agents.</h4>

DCodeBrowser is the Chromium counterpart of
[Camoufox](https://github.com/daijro/camoufox): the same idea and the same
launcher API, on Chrome's engine.

A launch draws a whole device identity -- user agent and client hints, screen,
GPU, fonts, locale, timezone -- from a model of real-world traffic, checks that
its parts agree, and hands it to the browser. The browser answers with it from
C++, so a page sees one consistent machine and no injected script.

This repository is a hard fork of
[CamouBrowser/camouwolf](https://github.com/CamouBrowser/camouwolf), for local
use on an Apple Silicon Mac. It builds macOS arm64 only and publishes no
packages or browser releases.

**It claims Chromium, not Chrome.** The browser sends Chromium's own brand list
(`Chromium` and one GREASE entry) and offers only local speech voices. Emulating
Google Chrome itself (the `"Google Chrome"` brand, Google's network voices) is
part of Camouwolf Pro.

## Quick start

Build and package the browser (below), then:

```bash
pnpm install --frozen-lockfile
pnpm typecheck                       # also builds the launcher
export DCODEBROWSER_EXECUTABLE_PATH=/path/to/DCodeBrowser.app
node launcher/dist/dcodebrowser/src/cli.js fetch                        # the fpgen model, GeoIP, uBlock Origin Lite
node launcher/dist/dcodebrowser/src/cli.js test https://example.com     # one page, headless; prints its title
```

From a workspace package that depends on `dcodebrowser` (`"workspace:*"`):

```js
import { DCodeBrowser } from "dcodebrowser";

const browser = await DCodeBrowser({ os: "macos", humanize: true });
const page = await browser.newPage();
await page.goto("https://example.com");
await browser.close();
```

The launcher is in [`launcher/`](launcher/). Every option is documented on
`LaunchOptions` in [`launcher/dcodebrowser/src/utils.ts`](launcher/dcodebrowser/src/utils.ts).

## Features

Each row names the patch in [`browser/patches/`](browser/patches) that
implements it; [`docs/PATCHES.md`](docs/PATCHES.md) describes each one. A value
is spoofed when it identifies the host machine or the network. Anything else
stays as Chromium has it, because something stock Chromium never does is a
fingerprint in its own right.

### Fingerprint spoofing

| Trait | What a page sees | Where |
|---|---|---|
| Navigator: platform, hardware concurrency, device memory, vendor | The drawn device's values, in workers too | `0002` |
| User agent and client hints, in script and in headers | One consistent claim of the drawn OS and Chromium version | `0003` |
| Screen, window and device pixel ratio | The drawn device's display, in JS, CSS media queries and layout | `0004`, `0025` |
| Languages, `Intl` and the default locale | The identity's, matching `Accept-Language` | `0005`, `0026` |
| Timezone | The identity's, or the proxy exit's with `geoip: true` | `0006` |
| WebGL and WebGPU | One GPU fpgen recorded for Chrome on that OS, with its parameters, extensions and adapter | `0007`, `0008` |
| Canvas readback | The host's pixels when the identity is on the host's OS, which claims the host's GPU where fpgen recorded it; Brave's per-site farbling on another OS (`canvas_noise` overrides) | `0037`, `0047` |
| Audio device | The output device's sample rate, latency and channels | `0027` |
| Fonts | The claimed OS's fonts, a per-identity subset, and its `system-ui` font | `0021`, `0022` |
| Speech voices | The claimed OS's voices, which speak at a real engine's pace | `0012`, `0032` |
| Microphones, cameras, speakers | OS-style labels and groups | `0013` |
| Keyboard layout, network information, battery | The identity's | `0014`, `0015`, `0036` |
| Media codecs | The hardware decoders and encoders of the identity's GPU and OS | `0035` |
| Touch points | The claimed device's digitizer | `0024` |
| System colors, web platform features, editing and key bindings | The claimed OS's | `0019`, `0020`, `0029`, `0033` |
| Windows math | `sin`, `cos` and `atan2` as Windows computes them | `0018` |
| CPU arithmetic | Skia's drawing and Opus's encoding as the identity's CPU computes them: another x86 vendor's reciprocal estimates, or ARM's NEON code on an x86 host | `0048` |

Left as stock Chromium has it, on purpose:

| Trait | What a page sees | Why it is not spoofed |
|---|---|---|
| WebGL `readPixels` | What the GPU produces, the same on every read | Brave leaves it alone too, and stock Chrome does not perturb pixels ([`no-readback-noise`](ci/tribal-rules.yml)) |
| Text widths | What the font really measures | A width no real installation produces is a fingerprint |
| Audio render (`OfflineAudioContext`, `AnalyserNode`) | What the host CPU computes, the same in every context and launch | A noised value is one no real machine produces |

### Network

| Feature | Where |
|---|---|
| Timezone, locale and geolocation from the proxy's exit IP | launcher, `geoip: true` |
| WebRTC looks like a machine at the proxy's exit: UDP through a SOCKS5 relay, the exit's address | `0030`, `0031` |
| `http`, `https` and `socks5` proxies through the `proxy` option (`socks5h` is read as `socks5`; `host:port` alone is `http`) | launcher |
| Direct connections without a proxy, never the system proxy, so sites see the exit the geoip lookup saw ([`no-proxy-means-direct`](ci/tribal-rules.yml)) | launcher |
| HTTP, HTTPS and SOCKS5 proxies with a username and password, answered by the browser, never by Playwright | `0041`, `0050` |
| IPv4-only without a proxy, so an IPv6 address cannot place the host elsewhere | `0028` |
| CA certificates for a proxy that terminates TLS | `0045` |

### Hiding automation

| What | Where |
|---|---|
| No automation flags, banners or properties a page can read | `0017` |
| `select_option` and date fills fire trusted events | `0040` |
| Wheel events carry the claimed OS's ticks; drags hold the left button | `0038`, `0039` |
| Many identities in one browser: each `NewContext()` is another machine | `0034` |
| One machine across launches: `createIdentity()` saves an identity as JSON, and `identity:` launches it with the same device, languages, timezone and position; an exit that left its country or timezone throws `ExitMoved` ([`an-identity-stays-put`](ci/tribal-rules.yml)); an environment keeps one with its proxy and profile ([`docs/ENVIRONMENTS.md`](docs/ENVIRONMENTS.md)) | launcher |

### Automation

| Feature | How to use it | Where |
|---|---|---|
| Human cursor movement | `humanize: true` | launcher |
| Locators reach into closed shadow roots; a page still gets `null` | default | `0042` |
| Finish animations at once (a page can read it) | `instant_animations: true` | `0043` |
| Show where automation clicks | `show_cursor: true` | `0046` |
| Extensions cannot open tabs unless allowed | `allow_addon_new_tab: true` | `0044` |
| MCP server driving the browser | `dcodebrowser mcp` | launcher |

## Layout

| Path | What it is |
|---|---|
| [`browser/`](browser/) | The patch series, the C++ config layer and the build scripts, pinned to a Chromium tag in `browser/upstream.sh`. Each patch is described in [`docs/PATCHES.md`](docs/PATCHES.md). |
| [`launcher/`](launcher/) | The TypeScript launcher and MCP server. |
| [`tests/`](tests/README.md) | The browser suites. |
| [`ci/`](ci/README.md) | The static checks, the same locally and in GitHub Actions. |

## Building the browser

On an Apple Silicon Mac with Xcode. A cold build needs about 120 GB of disk and
several hours; a warm rebuild after a patch edit takes 10 to 20 minutes.

```bash
bash browser/scripts/build.sh                  # sync Chromium at the pin, apply the series, compile
bash scripts/build-dcodebrowser-incremental.sh    # warm tree: re-apply and rebuild what changed
bash scripts/package-dcodebrowser.sh              # the app the launcher runs, smoke-tested
```

The header of `browser/scripts/build.sh` lists the environment variables that
cap CPU, disk and download rate. Changing a patch is described in
[`AGENTS.md`](AGENTS.md#changing-a-patch).

## Testing

```bash
pip install -r ci/requirements.txt
python3 -m ci.run_native --subset rules        # settled decisions
python3 -m ci.run_patch_guards                 # the series against the pinned tag
pnpm install --frozen-lockfile
pnpm --filter dcodebrowser test                   # the launcher's unit tests
DCODEBROWSER_EXECUTABLE_PATH=/path/to/DCodeBrowser.app/Contents/MacOS/DCodeBrowser pnpm test:browser
```

See [`ci/README.md`](ci/README.md) and [`tests/README.md`](tests/README.md).
Contribution rules are in [`CONTRIBUTING.md`](CONTRIBUTING.md) and
[`AGENTS.md`](AGENTS.md).

## License

See [`LICENSE.md`](LICENSE.md).
