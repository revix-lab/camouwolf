# Saved environments

An environment is a saved identity (`createIdentity`) with its proxy, a name
and a memo, and a browser profile of its own. `EnvironmentManager`
(`launcher/dcodebrowser/src/environment-manager.ts`) is the one writer; the
service ([SERVICE.md](SERVICE.md)) and the page through it call it and nothing
else.

## On disk

```
~/Library/Application Support/dcodebrowser/      the store root (injectable)
  environments/                                0700
    <id>/                                      0700, a random UUID
      environment.json                         0600
      user-data/                               0700, the Chromium profile
```

`environment.json`:

| Field | |
|---|---|
| `version` | `1` |
| `id` | The directory's name. |
| `name`, `memo` | For display: renaming never moves the directory. |
| `createdAt`, `lastUsedAt` | ISO 8601; `lastUsedAt` is `null` until the first launch. |
| `proxy` | A proxy with its password, or `false` for direct. `null` is refused: the defaults file fills an unset proxy, and `false` is the value it cannot override. |
| `identity` | The `SavedIdentity`. |
| `canvasNoise` | Farble the canvas on this host's OS too, Brave's way (patch 0047). `false` by default, and when the field is absent: off, a launch farbles only an identity on another OS than the host ([`no-readback-noise`](../ci/tribal-rules.yml)). |
| `canvasToken` | The environment's own farbling token, 128 random bits, made the first time `canvasNoise` is turned on and kept when it is turned off and on again. Every launch with `canvasNoise` passes it as `canvas:farblingToken`, so one environment's canvas reads the same on every launch, as a real Chrome's does on one machine, while two environments differ. It never leaves the store: not in the summary, the API, MCP, events or logs. |

- **Permissions.** On read, `environments/`, the environment's directory, its
  `environment.json` and its `user-data/` are refused when others can read
  them, naming the path and the `chmod` that fixes it. The root is not checked:
  it also holds the defaults file.
- **Profile.** `user-data/` is made at creation and must stay a real directory.
  A missing one, or a link (to another environment's profile, say), makes the
  environment unreadable; it is never made again empty.
- **Create.** A new environment is built in a hidden `.new-<id>` directory and
  renamed into place. A creation that fails removes its own staging directory,
  which holds the password; one left by a crash is removed and reported by the
  store's first `list()`. That removal is the store's only one. Once renamed,
  the environment exists: a failed sync after it is a warning, not a failure.
- **Writes.** The file is written only by `writeAtomic`: a new 0600 file
  beside it, synced, renamed over it, and the directory synced
  ([`environment-files-are-written-atomically`](../ci/tribal-rules.yml)).
- **Bad files.** An environment that cannot be read is listed apart with the
  reason; the others list and work.
- **Delete.** Delete moves the directory into the Trash as `<name>-<id>`,
  numbered when that name is taken. A failed move deletes nothing
  ([`environments-are-never-deleted-in-place`](../ci/tribal-rules.yml)).

## States

```
stopped -> starting -> running -> stopping -> stopped
              |
              v
           stopped    (the launch failed, or a changed host fact needs confirming)
```

States live in memory: every environment is `stopped` when a manager starts.
`stopped` means the browser's process group is gone: a stop, a failed launch
and a browser that closed on its own all end the group before it. A window
the person closes goes running, stopping, stopped, as a stop does.
Each environment has one record, its state and its queue, dropped when idle and
stopped. An operation's state check runs when it is accepted, and a launch is
`starting` from that moment, so a second launch is refused and there is one
browser. Accepted operations run one at a time, in order.

| Operation | Accepted when | |
|---|---|---|
| `launch` | stopped | A live browser holding the profile's `SingletonLock` refuses it (`in-use`): the lock names this host and a live pid running the configured executable. Any other lock, or one that does not parse, is stale. |
| `stop` | any | Closes gracefully, then SIGKILLs the browser's process group. A group that did not end leaves it `stopping`, and stop can be run again. |
| `stopAll` | any | For shutting down: refuses every new operation but stop, stops every environment not stopped, and waits for every operation accepted before it, `create` included. |
| `update` name, memo | any | |
| `update` canvasNoise | stopped | Turned on, it makes the token if there is none. |
| `update` proxy | stopped | A missing password keeps the saved one only for the same scheme, host, port and username. The new exit is checked first; `moved` is refused. |
| `check` | any | `checkExit` through the environment's proxy. |
| `delete` | stopped | Refused (`in-use`) while a browser holds the profile. |

An id the store does not hold is `missing`; stopping one does nothing. An
unreadable environment is still held, so it can be deleted.

**Processes.** The browser is the manager process's child: it is the pid in
the profile's `SingletonLock`, and it leads a process group holding its helpers.
The launch fails when that does not hold. Stop kills that group and nothing
else. The Crashpad handlers double-fork out of the group and exit once the
browser is gone; the native tests prove none outlives a stop.

**Launch outcomes:**

- **Changed host fact.** `IdentityDrift` comes back as `{needsConfirm: keys}`.
  Launching again with `confirmDrift` equal to those keys saves the replay's
  digest and launches. A caller never supplies a digest.
- **Moved exit.** An exit that left its country or timezone is refused
  (`moved`): create a new environment there.
- **Version-only change.** A digest that changed only in browser-version keys
  is saved after the browser has started, with `lastUsedAt`.
- **Shared exit IP.** Two running environments leaving from the same IP get a
  `warning` on the `environment` event, because a site can link them.

**Events.** The manager emits `environment` events, `{type: "environment", id,
state, exit?, warning?, change?}`; `change` is `created`, `updated` (name,
memo, proxy or canvasNoise) or `deleted`.

**Secrets.** No event, error or log line carries the proxy endpoint, username
or password. Behind a proxy, a failure from below is reported with a fixed
message and the error's class only, since a launch error quotes the browser's
argv. The launcher's debug output masks the proxy endpoint too.

**Ending the manager's process.** When the process that owns the manager ends,
even by SIGKILL, the browser, its helpers and its Crashpad handlers end with
it; `tests/native/environments.test.ts` checks it within a bound.
