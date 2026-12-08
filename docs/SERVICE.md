# The service

The service holds one `EnvironmentManager` ([ENVIRONMENTS.md](ENVIRONMENTS.md))
and serves it over HTTP on 127.0.0.1, for the management page. It has no logic
of its own: each endpoint calls one manager operation.
`launcher/camouwolf/src/service.ts` is the service, and `service-cli.ts` is its
process and its clients.

## Commands

| Command | |
|---|---|
| `camouwolf ui` | Uses the running service, or starts one in the background and waits for it, then opens `http://127.0.0.1:<port>/#token=<token>` in the default browser. The token is in the fragment, which is never sent to a server. |
| `camouwolf service start` | The same, without opening the page. |
| `camouwolf service stop` | Asks the service to stop through its API, then waits until it has. It never signals a pid. |
| `camouwolf service status` | Whether it runs, its port and pid, and how many environments are running. Never the token. |
| `camouwolf service run` | The service itself, in this process; `ui` and `start` run it detached. |

Each takes `--root <dir>`, for a store other than the default, and `--log
<file>`. The browser is `CAMOUWOLF_EXECUTABLE_PATH`, resolved once when the
service starts: a service with no browser does not start.

## Lifecycle

```
store root (~/Library/Application Support/camouwolf/)
  service.lock    0600, locked by the running service
  service.json    0600, {pid, port, token, startedAt}
```

- **One service per store.** A service takes `service.lock` with `O_EXLOCK`,
  a lock the kernel holds for its process and releases when that process ends,
  even by SIGKILL. A service that finds it locked exits. Pid reuse cannot make
  the lock wrong, and no lock is ever stale or broken. A service that took a
  lock on a file a stopping service had just unlinked takes it again on the
  file at the path.
- **Clients use the service once it answers.** A client reads
  `service.json` and uses the service only when `GET /api/health` answers that
  file's token and names the file's pid and `startedAt`, so another server that
  has the port since is not taken for it. If none answers, `ui` and `start` start one and wait up
  to 15 s for it. When several start at once, one service takes the lock and
  every client uses it. A service that holds the lock but does not answer is
  not replaced, since two managers would run on one store: the client fails
  and names the log.
- **`service.json`** is written after the service listens, through the
  store's `writeAtomic`
  ([`environment-files-are-written-atomically`](../ci/tribal-rules.yml)).
  The token is 32 random bytes, new each start.
- **Shutdown.** `POST /api/service/stop`, SIGTERM and SIGINT take one path:
  1. stop accepting connections;
  2. `stopAll()`;
  3. end the event streams;
  4. remove `service.json` and the lock;
  5. exit, non-zero if an environment did not stop.

  A service killed outright leaves its files. Its browsers end with it, and
  the next service takes the lock and rewrites `service.json`.
- **Windows.** Environments the service launches open a window. The tests
  launch them headless.
- **Log.** `~/Library/Logs/camouwolf/service.log`. It gets the manager's state
  lines and the service's own: start, stop, and failures by class name. It
  never gets a secret. The detached service gets no `DEBUG` from the
  environment, because Playwright's `DEBUG=pw:*` tracing prints the browser's
  proxy switch.

## Requests

Every request takes one path, in order: Host, then Origin, then, under
`/api/`, the token, the body and the manager. No route adds or skips a check.

| Threat | Answer |
|---|---|
| Another machine on the network | Listens on 127.0.0.1 only, on a random port. |
| A web page calling the API | Every `/api/` request needs `X-Camouwolf-Token`. No response has an `Access-Control-*` header, preflights included, so a browser never sends that header from another origin ([`the-service-sends-no-cors-headers`](../ci/tribal-rules.yml)). |
| DNS rebinding | `Host` must be `127.0.0.1:<port>`, for static files too. |
| A cross-origin form or fetch | An `Origin`, when present, must be `http://127.0.0.1:<port>`. |
| Guessing the token by timing | Compared only in `tokenMatches`: the lengths, then `timingSafeEqual` ([`the-service-token-is-compared-in-constant-time`](../ci/tribal-rules.yml)). |
| The token leaking | It is never in a query, a response or the log. |
| Reading files through the page | Static files come only from inside the page's directory: `..` and links out of it are 404. Every response has `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'` and `X-Content-Type-Options: nosniff`. |
| A large body | A body over 1 MB is refused (413), by its length or as it arrives. |
| A malformed body | Each route's body is checked against its shape at the entry. The proxy is parsed by the manager. |
| Secrets in answers | No response or event has a password (`list` shows the proxy without it). An `EnvironmentError` keeps its message, which has none; any other error is a fixed 500. |

## API

Every endpoint needs the token. Bodies are JSON.

| Method and path | Calls | Answer |
|---|---|---|
| `GET /api/health` | | `{ok: true, pid, startedAt}` |
| `GET /api/environments` | `list()` | `{environments, unreadable}` |
| `POST /api/environments` | `create` | 201, the environment. Body `{name, proxy, memo?, os?, locale?, window?}`; `proxy` is a proxy or `false`. |
| `PATCH /api/environments/:id` | `update` | The environment. Body `{name?, memo?, proxy?}`. |
| `DELETE /api/environments/:id` | `delete` | 204 |
| `POST /api/environments/:id/check` | `check` | The exit check. |
| `POST /api/environments/:id/launch` | `launch` | `{state, exit}`, or `{needsConfirm: keys}`. Body `{confirmDrift?}`. |
| `POST /api/environments/:id/stop` | `stop` | 204 |
| `GET /api/system-proxy` | `scutil --proxy` | `{proxies: [{scheme, host, port}]}`: the web and secure web proxies (both `http`) and SOCKS (`socks5`) that are on. Their passwords stay in the Keychain. |
| `GET /api/events` | manager events | A `text/event-stream`, each event as `data: {type, id, state, exit?, warning?}`, plus a heartbeat comment every 15 s. Read it with `fetch()`, not `EventSource`, which cannot send the token header. |
| `POST /api/service/stop` | shutdown | 202, answered before shutdown starts. |

An error is `{error: {code, message}}`:

| Status | Codes |
|---|---|
| 400 | `invalid`: the body, or a proxy that is not one. |
| 401 | `token` |
| 403 | `host`, `origin` |
| 404, 405 | `route`, `method` |
| 409 | `state`, `in-use`, `moved` |
| 413 | `too-large` |
| 500 | `failed`, with the manager's message; `internal`, fixed. |
