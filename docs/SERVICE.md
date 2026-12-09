# The service

The service holds one `EnvironmentManager` ([ENVIRONMENTS.md](ENVIRONMENTS.md))
and serves it over HTTP on 127.0.0.1, for the management page. It has no logic
of its own: each endpoint calls one manager operation.
`launcher/dcodebrowser/src/service.ts` is the service, and `service-cli.ts` is its
process and its clients.

## Commands

| Command | |
|---|---|
| `dcodebrowser ui` | Uses the running service, or starts one in the background and waits for it. Then it opens `http://127.0.0.1:<port>/#code=<code>` in the default browser, with a one-time code. The page exchanges the code for the token; the token is in no URL and no command line. |
| `dcodebrowser service start` | The same, without opening the page. |
| `dcodebrowser service stop` | Asks the service to stop through its API and prints the outcome, non-zero when an environment did not stop. It waits until that service is gone and never signals a pid. |
| `dcodebrowser service status` | One of three states, as below; when running, its port and pid and how many environments run. Never the token. |
| `dcodebrowser mcp` | An agent's MCP server on stdio: a bridge to the service's `/mcp`, starting the service as `start` does. See [Agent access](#agent-access). |
| `dcodebrowser service run` | The service itself, in this process; `ui` and `start` run it detached. It refuses to run while `DEBUG` or `NODE_DEBUG` is set. |

Each takes `--root <dir>`, for a store other than the default, and `--log
<file>`. The browser is `DCODEBROWSER_EXECUTABLE_PATH`, resolved once when the
service starts: a service with no browser does not start.

## Lifecycle

```
store root (~/Library/Application Support/dcodebrowser/)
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
- **Log.** `~/Library/Logs/dcodebrowser/service.log`. It gets:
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

## Agent access

`dcodebrowser mcp` is a bridge, not a server. It takes the arguments it always
took (`--secrets`, `--allowed-domains`, `--profile`, `--uploads`), plus `--root`
and `--log` as the other commands do. It ensures the service runs, as `start`
does, then carries MCP between its stdin and stdout and the service's `/mcp`.
The service runs the MCP server, the same `createServer` from
`launcher/core/src/mcp/server.ts`, one instance per bridge connection, so the
tools are the browser tools plus the environment tools below.
`launcher/dcodebrowser/src/service-mcp.ts` is that side, and `mcp-bridge.ts` the
bridge.

**Transport.** One bridge is one HTTP/1.1 exchange, `POST /mcp`, held open
both ways: the request body is the bridge's stdin, the response body is its
stdout, each newline-delimited JSON-RPC, the framing of the SDK's stdio
transport, which the service runs on the request and the response. The MCP
SDK's streamable HTTP transport was not taken: it has no connection whose
end means the client is gone, so a bridge killed with SIGKILL would leave its
sessions, and the browsers it launched, running until a timeout. Here the
connection is the session, and its end is the end of everything it opened.

**One pipeline.** `/mcp` takes the path every `/api/` request does: duplicate
headers, `Host`, `Origin`, `Sec-Fetch-Site`, the token, then 503 while the
service starts or stops. It reads no body up front: the body is the stream.

**Deadlines.** Before it is authenticated, every connection has a deadline;
only an authenticated `/mcp` stream has none. Node's `requestTimeout` cannot
be that deadline: it times a request until its body ends, even once the
response has begun, and a bridge's body ends only when the agent leaves. So
the server has no `requestTimeout`, and an explicit `headersTimeout` (with
`requestTimeout` at 0, Node's own is 0 too, so headers could trickle forever;
measured). Each request then has its own deadline, the same 10 s, which
covers the client's bytes only: a request with no body is complete with its
headers, and one whose body has arrived is complete however long its answer
takes, so a slow disk read is never a 408. A body still arriving at the
deadline is answered 408 `timeout`, the socket closed, and the request is
over: its body read fails and the pipeline dispatches nothing, so a body
arriving after its 408, as when the 408 waits behind an earlier answer on
the connection, never reaches the manager. The `/mcp` route lifts it once
the token, the service's state and the bridge's arguments have been checked. Every refusal of the pipeline is sent with
`Connection: close`, so a body still arriving cannot hold the socket after
it. A stop closes every connection whatever it is doing.
The bridge reads the token from `service.json` (0600) and sends it in
`X-DCodeBrowser-Token`, as every client does; it is in no argument list, no
child's environment and no log. The bridge follows the client rules above:
`node:http` to 127.0.0.1 through no proxy, no redirect, and a deadline on
the service's answer to the request, after which the exchange is the stream.

**Arguments.** The bridge sends its arguments, with each path made absolute,
as base64url JSON in `X-DCodeBrowser-Mcp`, which is required: a missing, empty
or undecodable header is refused, never read as no arguments. It is at most
`MCP_HEADER_LIMIT` (8 KB) encoded; the bridge measures it first and refuses
a larger one itself, naming its size. The service checks them before it
answers 200, as `camoucore-mcp` checks its own: the secrets file must be a
regular file of at most 64 KB, the owner's alone (0600), and JSON, and
`--profile` and `--uploads` directories. The secrets file is opened without
blocking and checked on the descriptor opened, so a FIFO named in its place
is refused, not waited on, and read without holding the service's event
loop; a profile copy is made the same way. A bad argument is a 400 the
bridge prints, and it exits 2. The secrets file's values are read by the
service and never cross the connection or reach a log; a file that is not
JSON is refused without quoting it. Like `service run`, the bridge refuses
to run with `DEBUG` or `NODE_DEBUG` set, before it reads its input or starts
a service. It exits 0 only once the service has answered 200 and its input
has ended; any failure before the 200 is exit 1.

**Environment tools.** `environment_list`, `environment_create`,
`environment_update`, `environment_delete`, `environment_check`,
`environment_launch` and `environment_stop` call the one `EnvironmentManager`,
as the page does, with the same body shapes and refusals (`state`, `moved`,
`in-use`, `invalid`, an unknown id). An environment is shown as the page
shows it, its proxy without the password: an agent can set a password and
never read one. `canvasNoise` (off by default) is set at create, or by
update while stopped, and shown as a boolean; the environment's farbling
token never leaves the store ([ENVIRONMENTS.md](ENVIRONMENTS.md)). `environment_launch` launches for the person, as the page's
button does; a session on an environment is `session_open` with
`environment`. Errors follow the API's rule: a manager refusal keeps its
message and code (`state`, `moved`, `in-use`, `invalid`, `failed`), and
anything else is a fixed message, its class in the log. That rule covers a
session on an environment too, its setup and its release. Every refusal an
agent gets carries a `code` when its error has one. The tools' inputs are
strict, as the API's bodies are: a misspelled field is refused, not
dropped. An agent has every operation the page has: `environment_stop` and
`environment_delete` act on any environment, whoever launched it, by design.

**Sessions on an environment.** `session_open { environment }` launches a
stopped environment through the manager and drives its context: the agent
launched it, so the session owns it. If the environment is not stopped, the
session is refused with its state, and the agent can wait, or open again with
`take_over: true` to drive the context that runs, which it then does not own.
An environment has at most one agent session at a time, across every bridge:
a second `session_open` on it, with `take_over` or without, is refused with
`held` (409), and the agent can wait and open again. The hold is the
session's first resource, so nothing of a refused open is left behind.
A changed host fact is refused with the keys to pass in `confirm_drift`, as
the page's launch does. An environment has its own identity and launch, so
such a session takes no `os`, `passthrough`, `profile` or `humanize`. A
take-over can `hand_off` only when the running launch has a window, whoever
launched it.

**A session's pages.** A session that launched its browser, temporary or an
environment, owns every tab in it, a tab opened with a modifier chord
included, which has no opener. A take-over owns the page it opened and every
tab one of its pages opens, and nothing else: never the context's other
tabs, which are the person's. A tab one of its pages opens with a modifier
chord has no opener, so it is not the take-over's either: it stays the
person's, in no session. `tabs`, the
allowed-domains watcher and every tool act on those pages only. A tab's
listeners are one group, removed when the tab closes or the session ends. A
taken-over session's tabs stay open in the person's context when it ends,
with nothing of the session left on them.

**What a session holds.** Every resource a session acquires is registered on
it as it is acquired, from `session_open`'s first step: an environment's
hold, a profile copy's directory as soon as it is made, a browser, an
environment's launch, the listeners on its context and on each tab. It is
given back only by the session's one release, which:
1. waits for a `session_open` still under way, which is using what it
   acquired (a launch writes to its profile copy) and gives up at its next
   step, then, up to 2.5 s, for the session's tool calls under way (a take-over
   whose call still runs releases nothing and fails, so its watcher stays on
   the person's tab; closing, it takes no new call, and its last call
   settling finishes the release by itself);
2. releases every resource, last acquired first, each forgotten only once
   released, until none is left, one acquired meanwhile included;
3. waits again for the calls, which closing an owned browser ends;
and answers only once all that has settled. A failed setup's rollback is
the same release, so a launch whose permission setup failed and whose stop
then failed stays registered, is logged, and is stopped by the retry. An
open checks again just before it launches whether the server is closing.

Every holding is either named to its agent or being released by the
server. A session is named only by `session_open`'s reply: a call the agent
cancels, at any point before that reply, rolls back through the same
release, so a cancelled open holds nothing. An environment's hold stays
while its holder's cleanup is pending, so the environment stays exclusive,
and keeps that holder's release: a `session_open` that finds it held by a
holding being released, or whose release failed, first joins that release
or retries it once (the same context-checked stop, which never stops a
relaunch), then checks the hold again. `held` means a live session, an open
under way, or a release that has just failed again. A call cancelled before
it starts, even in the same write as the open, opens nothing.

A connection can always name the environment sessions it holds. A reply
already on the stream when the cancel arrives is dropped by the client, so
the session stands but its agent never learned its id; no acknowledgement
closes that window, since the acknowledgement can be lost too. So a
`session_open` on an environment held by a session this same connection
published is refused with `held` and that session's `session_id`: the agent
uses it, or `session_close`s it. Another bridge's `held` carries no id,
since one bridge cannot name another's session, and a bridge disconnecting
still releases everything it holds. A temporary session has no hold, so
nothing names it after a lost reply: a retry launches a second browser, and
the first lasts until the bridge disconnects.

**Ids are not redacted.** Every string in a result is redacted for the
configured secrets, whatever its key: page content, values read from the
page, error messages, and any field a stored record or a caller supplied.
The one exemption is an id the service minted or validated, marked as such
(`Minted` in `server.ts`) where that happens, since a short secret such as a
PIN can occur inside a random id: a session id the registry minted, a
readable environment's id that passed the store's check, the id an
operation just validated (`stopped`, `deleted`), a ref that matched
Playwright's grammar (`e12`, `f2e12`; any other is refused). An unreadable
environment's `id` is only a directory's name, so it is text. The service's
own messages carry no ids; `held`'s `session_id` travels in its field. Text
quoted from Playwright or a page, such as an old ref in a navigation error
or a ref inside a snapshot, is ordinary text and is redacted. The
environment summary is built from its declared fields only, so a stored
record's other properties never reach an agent or the page.

**Permissions.** A context an agent session launched, temporary or an
environment, is granted at once every permission in Playwright's Chromium
map except `camera` and `microphone`, which stay `prompt`, so a page's
request for the rest needs no person. That is the person's decision
(`AGENT_DENIED` in `server.ts`,
[`agent-sessions-deny-only-camera-and-microphone`](../ci/tribal-rules.yml)),
taken knowing the cost: `local-fonts` lets a page read this Mac's installed
fonts, `clipboard-read` the person's clipboard, `local-network-access` its
LAN and localhost services, `midi` its devices by name, all unasked.
`CHROMIUM_PERMISSIONS` beside it gives each of Playwright's names as the
Chromium descriptors that grant it (`midi-sysex` is `midi` with `sysex`;
`local-network-access` is also `local-network` and `loopback-network`,
which otherwise stay `prompt`). Playwright's map is not exported, so a test
holds this table's names to the installed Playwright's: an upgrade that adds
one fails until it is listed here. Each is granted with CDP's
`Browser.setPermission` (`core/src/permissions.ts`). Not
Playwright's `grantPermissions`: it denies every permission it does not
name, so a page would read `denied` for a camera it was never asked about,
where `setPermission` leaves the rest `prompt`
([`agent-grants-leave-the-rest-prompt`](../ci/tribal-rules.yml)). The CDP
session that set them stays attached until the browser ends, since Chromium
drops a session's overrides when it detaches. A grant is the context's for
that run only, never written to the profile: measured on the build, the
profile's Preferences hold no permission exception after an agent session,
and the person launching the same environment later reads `prompt`. A
context the agent took over is the person's, and is granted nothing.

**Lifecycle and ownership.**

- A bridge's connection ending, by the agent exiting, a kill or stdin
  closing, closes every session it opened: temporary browsers close,
  environments its sessions launched are stopped through the manager, and
  taken-over contexts are left as they are.
- `session_close` does the same for one session.
- A session leaves its server's list only once its release succeeded. One
  that failed is logged by class and what it ran on, stays listed and
  closing, and is refused by every tool but `session_close`, which releases
  it again; so does the next close of all sessions. A bridge's disconnect
  that could not release one says so in the log, and its connection stays
  listed for the shutdown to try again.
- A session stops the launch it made, never whatever runs under that id
  later: the manager's stop takes the context the session launched and, in
  its queue, does nothing if the environment's context is another by then.
  So a person who stopped and relaunched an environment an agent launched
  keeps their launch when the agent leaves.
- An environment the person launched and an agent took over keeps running
  when the agent leaves. One the agent launched stops when its session ends,
  as it does when the person stops it from the page: its session then ends.
- Closing a server instance's sessions refuses new `session_open` calls,
  releases every holding, opened or still opening, then waits for the opens
  under way, each of which then finds itself closing and releases what it
  acquires: an open still launching when the bridge goes or the service
  stops is closed too, not left running unowned. A profile copy still being
  made is stopped and removed; one whose removal fails keeps its session for
  a retry.
- A connection has one cleanup, joined from every way it can end: the
  bridge leaving, the SDK closing its transport (a line over its 10 MB read
  buffer; a malformed line is only reported, and the session goes on), or
  the shutdown. It closes the sessions, then ends the response, so the
  bridge sees the end. The route checks the service is not stopping and
  lists the connection with no wait between, after the launcher has loaded:
  a shutdown either refused it with 503 `stopping` or closes it.
- The shutdown closes every MCP connection first, its sessions as above, and
  ends its response, before `stopAll()`. A connection stays listed until its
  sessions are released, so the shutdown joins one a bridge's disconnect
  began. It waits up to 10 s for the
  sessions to close; a temporary browser still closing then is ended with
  the service's process, as Playwright ends the browsers it launched. A
  bridge whose connection ends from the service side, or whose service dies,
  prints that the service closed the connection and exits 1; it never waits
  for one to come back.
- Temporary browsers, like environments, are launched with Playwright's
  signal handlers off, so a signal reaches the service's one shutdown.
- Every environment launch, an agent's included, is the manager's, so one
  profile never has two contexts: a second session on a running environment
  is a take-over of the one context, not a launch.

**Concurrency.** Each connection has its own server instance and its own
sessions; one bridge cannot name another's session. Operations on one
environment still run one at a time in the manager's queue, whoever sent
them.

**Nothing raw leaves the service.** No tool returns, and no MCP code reaches
for, a context's `browser()`, a websocket or CDP endpoint, a CDP session or a
debugging port: the tools act on pages only. The one use inside is
`core/src/permissions.ts`, which grants over a CDP session it never returns.
A raw Playwright object would let
a caller open a context with its own proxy credentials past every check here
([`mcp-hands-out-no-raw-browser`](../ci/tribal-rules.yml)).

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
| A web page calling the API | Every `/api/` request needs `X-DCodeBrowser-Token`. No response has an `Access-Control-*` header, preflights included, so a browser never sends that header from another origin ([`the-service-sends-no-cors-headers`](../ci/tribal-rules.yml)). |
| DNS rebinding | `Host` must be `127.0.0.1:<port>`, for static files too. A request with two `Host` or two `Origin` headers is refused (400), not read as its first. |
| A cross-origin form or fetch | An `Origin`, when present, must be `http://127.0.0.1:<port>`. |
| A site in an environment finding the service | A request whose `Sec-Fetch-Site` is `cross-site` or `same-site` is refused (403). Every response has `Cross-Origin-Resource-Policy: same-origin`, so another site cannot load the page's files to learn DCodeBrowser runs here. |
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
| `POST /api/environments` | `create` | 201, the environment. Body `{name, proxy, memo?, os?, locale?, window?, canvasNoise?}`; `proxy` is a proxy or `false`. |
| `PATCH /api/environments/:id` | `update` | The environment. Body `{name?, memo?, proxy?, canvasNoise?}`; `proxy` and `canvasNoise` only while stopped. |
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
| 400 | `invalid`: the body, a proxy that is not one, or an MCP bridge's arguments; `duplicate`: a repeated `Host` or `Origin`; `aborted`: the request ended before its body. |
| 401 | `token`, `code` |
| 403 | `host`, `origin`, `site` |
| 404 | `route`; `missing`: no environment has that id. Stopping an unknown id does nothing. |
| 405 | `method` |
| 408 | `timeout`: the headers or body did not arrive within the deadline. |
| 409 | `state`, `in-use`, `moved`, `held` |
| 413 | `too-large` |
| 500 | `failed`, with the manager's message; `internal`, fixed. |

## The page

`dcodebrowser ui` opens the management page, in Chinese: the environment list,
and one form that creates or edits an environment. It is plain TypeScript with
no framework. `launcher/dcodebrowser/src/ui/` is compiled by `tsconfig.ui.json`
into `data/ui/js/` (built, not committed), beside `index.html` and `app.css`.
`logic.ts` holds what the page sends and reads and has no DOM; `app.ts` draws.

- **No inline script or style**, which the Content-Security-Policy refuses,
  and everything from the service is set as text.
- **States** follow `GET /api/events`; a `warning`, such as two environments
  sharing an exit IP, is shown until dismissed. An event with `change` makes
  the page read the list again. When the stream ends, the page says to run
  `dcodebrowser ui` again.
- **A hidden tab** closes its stream, which would hold one of the browser's few
  connections to the service, and reopens it and reads the list when shown.
  A warning sent meanwhile is not seen there.
- **The exit column** is the identity's exit until a launch, check or event
  since the page was loaded reports a newer one: the list keeps no other.
- **Editing** sends only what changed. The password is never shown; left
  blank, it is not sent, and the service decides whether the saved one stays.
- **Proxy paste** takes a supported scheme followed by `://` and the proxy
  address, with a single trailing slash allowed, or `host:port` and
  `host:port:username:password`, the form proxy sellers hand out. That form
  names no scheme, so the form keeps the one selected, or http when it was
  direct.
