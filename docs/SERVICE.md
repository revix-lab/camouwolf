# The service

The service holds one `EnvironmentManager` ([ENVIRONMENTS.md](ENVIRONMENTS.md))
and serves it over HTTP on 127.0.0.1, for the management page. It has no logic
of its own: each endpoint calls one manager operation.
`launcher/camouwolf/src/service.ts` is the service, and `service-cli.ts` is its
process and its clients.

## Commands

| Command | |
|---|---|
| `camouwolf ui` | Uses the running service, or starts one in the background and waits for it. Then it opens `http://127.0.0.1:<port>/#code=<code>` in the default browser, with a one-time code. The page exchanges the code for the token; the token is in no URL and no command line. |
| `camouwolf service start` | The same, without opening the page. |
| `camouwolf service stop` | Asks the service to stop through its API and prints the outcome, non-zero when an environment did not stop. It waits until that service is gone and never signals a pid. |
| `camouwolf service status` | One of three states, as below; when running, its port and pid and how many environments run. Never the token. |
| `camouwolf service run` | The service itself, in this process; `ui` and `start` run it detached. It refuses to run while `DEBUG` or `NODE_DEBUG` is set. |

Each takes `--root <dir>`, for a store other than the default, and `--log
<file>`. The browser is `CAMOUWOLF_EXECUTABLE_PATH`, resolved once when the
service starts: a service with no browser does not start.

## Lifecycle

```
store root (~/Library/Application Support/camouwolf/)
  service.lock    0600, locked by the running service
  service.json    0600, {pid, port, token, startedAt}
```

- **One service per store.** A service takes `service.lock` with `O_EXLOCK`, a
  lock the kernel holds for its process and releases when that process ends,
  even by SIGKILL. Pid reuse cannot make the lock wrong, and no lock is ever
  stale or broken. A starting service that finds the lock held tries again
  for 2 s, since the holder may be a client's probe, which holds it for a
  moment, then exits. A service that took a lock on a file a stopping service
  had just unlinked takes it again on the file at the path.
- **The lock says whether a service exists; health says whether it can be
  used.** A client sees one of three states:
  - **running**: the lock is held, and `GET /api/health`, sent with
    `service.json`'s token, names that file's pid and `startedAt`, so another
    server that has the port since is not taken for it;
  - **stopping or stuck**: the lock is held and nothing answers as that service;
  - **absent**: the lock is free.

  `ui` and `start` use a running service. While one is stopping they wait,
  up to 30 s, until the lock is free. Whenever it is free before the
  deadline they start one, at most once a second, so a start that lost its
  turn is made again. They fail with "a service holds the lock and does not
  answer" only when that is so at the deadline. A service that holds the lock
  is never replaced, since two managers would run on one store.
- **A starting service decides alone whether it serves.** A client starts
  each service process with an IPC channel. The process publishes itself in
  one step on its own event loop: after it listens and has written
  `service.json`, it checks whether it was cancelled; if not, it serves, and
  only from then does any `/api/` route answer (503 `starting` before). A
  cancel, or the channel closing because its client died or was
  interrupted, cancels it only before that step. A cancelled process removes
  `service.json` and the lock through the shutdown below and exits 0, or 1
  when a file could not be removed. A published one tells its client
  `published` and closes the channel; from then on no client can cancel it,
  and only a stop or a signal ends it.
- **A client never ends a service.** Whatever `ui` or `start` comes to,
  success or failure, it sends a cancel to every service process it started
  and waits up to 2 s for each to answer `published`, `cancelled`, or
  `failed` (it did not start, or could not remove its files). One that fails
  or says nothing is reported; a silent one is let go of, and the closed
  channel cancels it if it has not published. So no starter becomes the service later on its
  own: not after the client has given up or been interrupted, and not after a
  stop. When several start at once, one publishes, every client uses it, and
  the others are cancelled by their clients.
- **`service.json`** is written after the service listens, through the
  store's `writeAtomic`
  ([`environment-files-are-written-atomically`](../ci/tribal-rules.yml)).
  The token is 32 random bytes, new each start.
- **Shutdown.** `POST /api/service/stop`, SIGTERM, SIGINT and SIGHUP take one
  path, run once whichever starts it:
  1. stop accepting connections, and answer every `/api/` request but a stop
     with 503 `stopping`;
  2. `stopAll()`, which refuses new manager operations and waits for every
     one accepted before, `list()` included;
  3. remove `service.json` and the lock, still holding it, so the next
     service locks a new file. A file left is logged with its path and error
     code. From here a successor may start, so the retiring service does no
     more store work: it only answers the stops and closes;
  4. answer every stop request with what steps 2 and 3 came to,
     `{ok, failed, filesLeft}`: `ok` when every environment stopped and
     both files were removed, else the ids of the environments that did
     not stop and the names of the files left;
  5. wait for the answers to be sent, or their clients to go, up to 2 s for
     all of them together: an answer queued behind an event stream on its
     connection would never be;
  6. end the event streams, close the connections and release the lock;
  7. exit, non-zero if an environment did not stop or a file was left.

  `service stop` prints the answer it got and exits non-zero on either
  failure.

  Environments are launched with Playwright's own signal handlers off, so a
  signal reaches this path and not a Playwright exit that leaves the files. A
  second signal during the shutdown, such as another Ctrl-C, does nothing
  more: the shutdown under way finishes. SIGKILL ends the service at once. A
  service killed outright leaves its files. Its browsers end with it, and the
  next service takes the lock and rewrites `service.json`.
- **Windows.** Environments the service launches open a window. The tests
  launch them headless.
- **Log.** `~/Library/Logs/camouwolf/service.log`. It gets:
  - the manager's state lines;
  - the service's start and stop;
  - a failure to start, with its reason, which has no proxy data;
  - a failed request or stop, by class name only.

  It never gets a secret. A log that cannot be written, as on a full disk, is
  reported once on stderr and stops; the service keeps serving.
- **Debug output.** Two debug switches would print a secret to stderr, and
  both are read as their modules load:
  - Playwright's `DEBUG=pw:*` tracing prints the browser's proxy switch;
  - `NODE_DEBUG=child_process` prints the browser's spawn environment, which
    holds the identity config with its proxy.

  So the detached service is started without either, and `service run`
  refuses to start with either set.
- **Clients** send requests through `node:http` straight to 127.0.0.1: through
  no proxy (`NODE_USE_ENV_PROXY` is not followed), never following a redirect,
  and reading at most 64 KB of answer. A request is given up at its deadline
  however its answer trickles in, and each probe gets only the time left.

## Requests

Every request takes one path, in order:

1. a repeated `Host` or `Origin`;
2. `Host`;
3. `Origin`;
4. `Sec-Fetch-Site`;
5. then for `/api/`, the route, its token, the service's state (503 while
   starting or stopping), its body and the manager.

No route adds or skips a check. The one route without the token is
`POST /api/session`: the page has no token yet, and the route gives it one
for a one-time code.

**One user per Mac.** The service assumes that only one person logs in to
this Mac. The one-time code is in the opener's argument list for the moment
it runs, and other accounts can read argument lists. Another account that
read it and redeemed it first would get the token. If several accounts
matter, the follow-up is to pass the code through a 0600 file.

| Threat | Answer |
|---|---|
| Another machine on the network | Listens on 127.0.0.1 only, on a random port. |
| A web page calling the API | Every `/api/` request needs `X-Camouwolf-Token`. No response has an `Access-Control-*` header, preflights included, so a browser never sends that header from another origin ([`the-service-sends-no-cors-headers`](../ci/tribal-rules.yml)). |
| DNS rebinding | `Host` must be `127.0.0.1:<port>`, for static files too. A request with two `Host` or two `Origin` headers is refused (400), not read as its first. |
| A cross-origin form or fetch | An `Origin`, when present, must be `http://127.0.0.1:<port>`. |
| A site in an environment finding the service | A request whose `Sec-Fetch-Site` is `cross-site` or `same-site` is refused (403). Every response has `Cross-Origin-Resource-Policy: same-origin`, so another site cannot load the page's files to learn Camouwolf runs here. |
| Guessing the token by timing | The token and the codes are compared only in `tokenMatches`: the lengths, then `timingSafeEqual` ([`the-service-token-is-compared-in-constant-time`](../ci/tribal-rules.yml)). |
| The token leaking | `ui` opens a one-time code: 32 random bytes, good once and for 60 s, at most 16 waiting. `POST /api/session` is the one route without the token, because it is how the page gets it. The page exchanges the code there for the token, keeps the token in `sessionStorage` and drops the fragment from the address bar and the history. An unknown, used or expired code gets the same 401. A failed opener reports a fixed message, not its command line. The token is never in a URL, an argument list or the log. |
| A client's token going elsewhere | Clients use `node:http` to 127.0.0.1 through no proxy and follow no redirect. |
| Reading files through the page | Static files come only from inside the page's directory: `..` and links out of it are 404. Every response has `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'` and `X-Content-Type-Options: nosniff`. |
| A large body | A body over 1 MB is refused (413), by its length or as it arrives. |
| A malformed body | Each route's body is checked against its shape at the entry; a proxy has `server` and optionally `username`, `password` and `bypass`, all strings, and nothing else. The proxy is parsed by the manager, which saves and shows only those fields. |
| An event reader that stops reading | Once 64 KB of events wait for it, its stream is closed. |
| Secrets in answers | No response or event has a password (`list` shows the proxy without it). An `EnvironmentError` keeps its message, which has none, and its code's status; any other error is a fixed 500. |

## API

Every endpoint but `POST /api/session` needs the token. Bodies are JSON.

| Method and path | Calls | Answer |
|---|---|---|
| `GET /api/health` | | `{ok: true, pid, startedAt, environments}`, the running count from memory. Like every route, 503 `starting` until the service is published and 503 `stopping` once it stops. |
| `POST /api/session/code` | | `{code}`: a one-time code for the token. |
| `POST /api/session` | | Body `{code}`. `{token}` once per code; 401 `code` otherwise. No token needed. |
| `GET /api/environments` | `list()` | `{environments, unreadable}` |
| `POST /api/environments` | `create` | 201, the environment. Body `{name, proxy, memo?, os?, locale?, window?}`; `proxy` is a proxy or `false`. |
| `PATCH /api/environments/:id` | `update` | The environment. Body `{name?, memo?, proxy?}`. |
| `DELETE /api/environments/:id` | `delete` | 204 |
| `POST /api/environments/:id/check` | `check` | The exit check. |
| `POST /api/environments/:id/launch` | `launch` | `{state, exit}`, or `{needsConfirm: keys}`. Body `{confirmDrift?}`. |
| `POST /api/environments/:id/stop` | `stop` | 204 |
| `GET /api/system-proxy` | `scutil --proxy` | `{proxies: [{scheme, host, port}]}`: the web and secure web proxies (both `http`) and SOCKS (`socks5`) that are on. Their passwords stay in the Keychain. |
| `GET /api/events` | manager events | A `text/event-stream`, each event as `data: {type, id, state, exit?, warning?, change?}`, plus a heartbeat comment every 15 s. Read it with `fetch()`, not `EventSource`, which cannot send the token header. |
| `POST /api/service/stop` | shutdown | Once every environment has stopped or failed to and the service's files are removed or not: `{ok, failed: ids, filesLeft: names}`. The service then shuts down. |

An error is `{error: {code, message}}`:

| Status | Codes |
|---|---|
| 400 | `invalid`: the body, or a proxy that is not one; `duplicate`: a repeated `Host` or `Origin`. |
| 401 | `token`, `code` |
| 403 | `host`, `origin`, `site` |
| 404 | `route`; `missing`: no environment has that id. Stopping an unknown id does nothing. |
| 405 | `method` |
| 409 | `state`, `in-use`, `moved` |
| 413 | `too-large` |
| 500 | `failed`, with the manager's message; `internal`, fixed. |

## The page

`camouwolf ui` opens the management page, in Chinese: the environment list,
and one form that creates or edits an environment. It is plain TypeScript with
no framework. `launcher/camouwolf/src/ui/` is compiled by `tsconfig.ui.json`
into `data/ui/js/` (built, not committed), beside `index.html` and `app.css`.
`logic.ts` holds what the page sends and reads and has no DOM; `app.ts` draws.

- **No inline script or style**, which the Content-Security-Policy refuses,
  and everything from the service is set as text.
- **States** follow `GET /api/events`; a `warning`, such as two environments
  sharing an exit IP, is shown until dismissed. An event with `change` makes
  the page read the list again. When the stream ends, the page says to run
  `camouwolf ui` again.
- **A hidden tab** closes its stream, which would hold one of the browser's few
  connections to the service, and reopens it and reads the list when shown.
  A warning sent meanwhile is not seen there.
- **The exit column** is the identity's exit until a launch, check or event
  since the page was loaded reports a newer one: the list keeps no other.
- **Editing** sends only what changed. The password is never shown; left
  blank, it is not sent, and the service decides whether the saved one stays.
- **Proxy paste** requires a supported scheme followed by `://` and the
  proxy address. A single trailing slash is allowed.
