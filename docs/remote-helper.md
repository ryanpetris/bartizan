[Documentation](README.md) · [Architecture](architecture.md)

# Remote helper

Each connected SSH master that needs remote session discovery or application launches runs a Python 3.9+ helper on a separate channel. When discovery is enabled, it runs `tmux list-sessions` once per tmux socket every two seconds, checks Screen sockets and queries local Herdr sockets. The remote `tmux` client must be on `PATH`, or discovery skips tmux. Screen and Herdr discovery require no executables. The helper sends full snapshots after configuration, on refresh, and every minute even when discovery is disabled. Once started, the helper remains running until disconnection or a channel failure, even when no consumer needs it. An interrupted helper channel restarts only while the SSH connection remains connected and a consumer still needs it.

A small [Python loader](../src/main/remote-helper/loader.py), bundled as text with the app, reads a compressed Python zipapp from stdin using a byte count supplied on the command line. It writes `helper.pyz` inside a private temporary directory and runs it in the same process. Python selects the temporary location from `TMPDIR`, `TEMP`, `TMP`, or platform defaults. Modules load directly from the archive without extraction. After the archive, stdin carries newline-delimited JSON requests and stdout carries newline-delimited JSON responses. The file remains available for imports until the helper exits. Normal shutdown, startup errors, and handled `SIGTERM`, `SIGHUP`, or `SIGINT` signals delete the temporary directory and its archive after application cleanup. Forced termination with `SIGKILL` or a machine crash can leave the directory behind.

The helper waits for configuration before scanning or sending session snapshots; after `helper.ready` reports readiness and the remote helper PID, the remote integration lifecycle manager supplies its current `sessions.configure` command. Integration records its helper requirement when activated after connection; application launches record their own requirements. These requirements trigger helper startup. Releasing a requirement leaves a running helper available. Each helper restart repeats this initialization without replaying application commands. A request is:

```json
{"type":"sessions.refresh"}
```

Responses are `sessions.upsert` (`source`, `session`), `sessions.remove` (`source`, `key`), and `sessions.snapshot` (`sources`, `sessions`, `errors`), each with optional `more`. A session contains:

```json
{
  "source": "opaque-socket-identity",
  "key": "opaque-session-identity",
  "label": "build",
  "group": "tmux",
  "detail": "1 window",
  "attached": false,
  "commands": {
    "resume": "exec tmux -u -S '/tmp/example.sock' attach-session -t '$0'",
    "takeover": "exec tmux -u -S '/tmp/example.sock' attach-session -d -t '$0'",
    "stop": "tmux -u -S '/tmp/example.sock' kill-session -t '$0'"
  }
}
```

Commands are shell programs supplied by the connected host. Available actions are optional. tmux resume commands also check attachment before opening. Bartizan starts terminals with the supplied command and tracks them by connection and session key. Stop commands run on a separate SSH channel. Display text is sanitized independently of executable commands.

A snapshot's `sources` identifies successfully scanned sockets, including confirmed empty ones. Its `sessions` replaces records from those sources. Errors contain `message` and, when a socket is known, `source`. Records from failed sources are retained. If directory enumeration failed, the error has no source and records outside the successful scans are retained too. Otherwise unlisted sources are absent and their records are removed, including after helper reconnection. The helper splits snapshots that exceed its 1 MiB per-message limit into ordered `sessions.snapshot` records with `more: true` on each non-final record; unrelated application events can arrive between parts. The backend assembles snapshot parts per SSH channel, discards an incomplete snapshot on channel loss, and delivers only a complete snapshot to subscribers so absent records are reconciled only once a snapshot is complete. Full scans after configuration, every minute, and when requested send only the snapshot; intervening scans send incremental `sessions.upsert` and `sessions.remove` events with `more: true` on each non-final record of the scan. The backend forwards each validated incremental event to subscribers individually, but projects and broadcasts the UI inventory once at the end of the scan; confirmed deltas survive a failure.

The backend exposes `sessions.messages.send`, `.on` and `.listen`. The client exposes `sendHelperMessage` and `onHelperMessage`. Subscribers receive `{connectionId, message}` independently; one subscriber cannot consume another's message. The channel supervisor publishes `helper.error` on failure. Empty snapshots maintain the heartbeat while discovery is disabled. Refresh disables only its button until any snapshot or error for that connection, or a failed send. There is no response-to-click matching.

Socket discovery honors `TMUX_TMPDIR`, `TMUX`, `SCREENDIR`, `XDG_CONFIG_HOME` and `HERDR_SOCKET_PATH`, alongside conventional locations. Actions include the selected socket or directory explicitly. Arbitrary custom sockets outside these locations must be exposed through the remote login environment. Python uses its standard library only.

Run the socket and UI checks inside Docker:

```sh
npm run rigs -- --docker sessions
```

## Remote applications

Electron application tabs use the same helper even when session discovery is disabled. `sessions.configure` with an `enabled` boolean controls discovery independently. Downloads and application processes run in worker threads so session snapshots and requests continue during a launch.

The client sends `applications.launch` with `launchId` and `application`. Application IDs select built-in adapters, `vscode` and `t3`; requests do not contain executable commands, download URLs or other options. `applications.stop` with the same `launchId` cancels work or stops the running process group; a T3 Code launch leaves the server it uses instead, which stops if the helper started it and no other launch uses it.

Every application event includes `launchId`:

- `applications.progress`: `phase` is `checking`, `downloading`, `extracting`, `starting`, or `loading`. Optional `release`, `usingCachedRelease`, and `transfer` describe the selected release and download. A launch that falls back to a cached release carries `usingCachedRelease` for the rest of its progress events. Transfers contain `receivedBytes` and optional `totalBytes`.
- `applications.consent`: `consentId` and `content` containing remote-supplied `text` and optional `prompt`. The client sends `applications.respond` with the launch and consent IDs and an `accepted` boolean. Responses only apply to the outstanding consent request.
- `applications.ready`: optional `release` and `view` containing `kind: "browser"` and a loopback HTTP or HTTPS `url`. The URL can contain credentials and must not be logged.
- `applications.spawned`: the launcher `pid`, reported immediately after spawning it; a T3 Code launch that starts a server reports the server's.
- `applications.ended`: `reason` is `cancelled`, `stopped`, `exited`, or `failed`, with optional `exitCode` and `error` containing `code` and `message`.

Each connection owns an in-memory process tracker keyed by UUID. Lifecycle managers report complete records before starting remote work, then report status, remote PID and activity messages as they change. A `stopped` report removes a record. Connection state includes the current process snapshot; the details page renders it without subscribing to helper events.

A helper keeps its UUID across retries and clears its PID while retrying. Each application launch has its own record with a name assigned by Bartizan. Closing an application tab keeps its lifecycle manager and stopping records until `applications.ended` confirms cleanup. Lost helper channels mark open launches failed; closed launches are retired. These launches release their helper requirements before the supervisor decides whether to retry. Active session integration retains its requirement through helper failures; application commands are not replayed.

Retry creates a new launch ID. Closing the helper cancels launches and stops their child processes. Disconnecting leaves the application tab in place, and reconnecting launches it again unless its launch was cancelled.

Progress events may include a `component` label and a `transfer` with `receivedBytes` and optional `totalBytes`. The component names the part being installed, so Visual Studio Code Launcher and Server downloads report separately. The helper reports bytes while downloading the Visual Studio Code Launcher. The CLI runs with `--log off` and downloads Visual Studio Code Server itself, so the server progress bar is indeterminate.

The shared launcher provides download verification, safe extraction, atomic cache installation, installation locks, consent exchange and process supervision. Cache installs and repairs serialize by release, so running one release need not block installing another. Adapters supply release lookup, launch arguments and readiness detection.

Visual Studio Code checks the stable release service on every launch. The helper selects the CLI for the remote host: Linux x64, ARM64 or ARMhf, or macOS Intel or Apple Silicon. Linux downloads use tar archives and macOS downloads use ZIP archives. Downloads live under `$XDG_CACHE_HOME/bartizan/tools/vscode/<release>/`, defaulting to `~/.cache`. If the query fails, the newest complete cached release is used. Each tab uses its own private in-memory browser session, server process and random loopback port. Settings, extensions and CLI state are shared by the remote account, as with ordinary Visual Studio Code launches. The helper keeps the launcher's original URL to open the editor and checks the pinned server commit at `/version`. HTTP 202 means the server download is pending and renews the 180-second startup timeout. The release is marked complete only when `/version` returns the expected commit. Settings, extensions and notice acceptance live under `$XDG_DATA_HOME/bartizan/tools/vscode/`, defaulting to `~/.local/share`. The helper takes the consent notice from the CLI output before the line containing the loopback URL. Acceptance is keyed by the notice hash, so a changed notice requires another response.

T3 Code launches use the `t3` the login shell finds, or else an executable `~/.local/bin/t3`; without one, the launch fails with "T3 Code is not installed". Bartizan looks for the same program with a separate command over the SSH master each time the connection connects, and lists it in the connection's `installed` applications. The base directory is `$T3CODE_HOME`, resolved as T3 Code resolves it: a leading `~` is the home directory and a relative path is taken from the home directory, where Bartizan starts servers. Without it, the base directory is `~/.t3`. A helper has at most one T3 Code server of its own, which its launches share while it runs. A launch holds a lock at `$XDG_CACHE_HOME/bartizan/tools/t3/launch.lock`, uses the helper's own server if it has one, or else reads `<base>/userdata/server-runtime.json`. If its `pid` is alive, its `origin` is loopback HTTP and `/.well-known/t3/environment` answers there, the launch uses that server and never stops it; the launch ends when that pid exits. Otherwise it runs `t3 serve --host 127.0.0.1 --port <free port> --base-dir <base> <home>` from the home directory with `T3CODE_NO_BROWSER=1`, its output discarded, and waits until `/` answers and the record names the new server's origin, retrying with another port if the server exits first. That server becomes the helper's own. Its launches end as `exited` when it exits for any reason, and it stops when the last launch using it ends: the helper stops its process group while holding the same lock, so no launch finds a server that is stopping, and stops it anyway if the lock is not free within five seconds. A launch of the same helper waits for it to stop before starting another. The launch then runs `t3 auth pairing create --base-dir <base> --json --base-url <origin> --label Bartizan` and reports its `pairUrl`, which must be on the server's origin, as the view URL. The pairing link holds a single-use credential and is never logged.

Each T3 Code launch has a session and browser partition of its own, whose tab opens the pairing link. Until the tab has left `/pair` for another page of the server, **Retry** after a failed load launches again, since the link may be spent; after that, it reloads the page. When the server a launch uses goes away while the connection stays up, the session launches again, at most three times in a row without a completed sign-in or a **Retry**; after that, it is left stopped with **Retry**. A reconnection launches T3 Code again.

Run the application checks with `npm run rigs -- --docker applications`.
