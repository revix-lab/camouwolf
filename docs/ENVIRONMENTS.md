# Saved environments

An environment is a saved identity (`createIdentity`) with its proxy, a name
and a memo, and a browser profile of its own. `EnvironmentManager`
(`launcher/camouwolf/src/environment-manager.ts`) is the one writer; the UI and
service call it and nothing else.

## On disk

```
~/Library/Application Support/camouwolf/      the store root (injectable)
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

- **Permissions.** A file or directory from `environments/` down that others
  can read is refused on read, naming it and the `chmod` that fixes it. The root
  is not checked, because it also holds the defaults file.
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
              |           |
              v           v (the window closed, or the browser ended)
           stopped     stopped
```

States live in memory: every environment is `stopped` when a manager starts.
Each environment has one queue, so launch, stop, check, update and delete run
one at a time. Two launches of the same environment give one browser.

| Operation | Allowed when | |
|---|---|---|
| `launch` | any | Running already: returned as it is. A live browser holding the profile's `SingletonLock`: refused (`in-use`). |
| `stop` | any | Closes gracefully, then SIGKILLs every process left on the profile. |
| `update` name, memo | any | |
| `update` proxy | stopped | An absent password keeps the saved one. The new exit is checked first; `moved` is refused. |
| `check` | any | `checkExit` through the environment's proxy. |
| `delete` | stopped | |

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
state, exit?, warning?}`.

**Secrets.** No event, error or log line carries the proxy endpoint, username
or password. A launch error quotes the browser's argv, so it is passed on with
them replaced.

**Ending the manager's process.** When the process that owns the manager ends,
even by SIGKILL, the browser, its helpers and its Crashpad handlers end with
it, within a second (`tests/native/environments.test.ts`).
