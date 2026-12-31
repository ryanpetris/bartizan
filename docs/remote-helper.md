[Documentation](README.md) · [Architecture](architecture.md)

# Remote helper

Bartizan runs a Python 3.9+ helper on a separate channel. When discovery is enabled, it runs `tmux list-sessions` once per tmux socket every two seconds, checks Screen sockets, and queries local Herdr sockets. The remote `tmux` client must be on `PATH`, or discovery skips tmux. Screen and Herdr discovery require no executables. The helper sends full snapshots after configuration, when the scanned inventory or errors change, on refresh, and on a 60-second heartbeat even when discovery is disabled. Once started, the helper remains running until disconnection or a channel failure, even when no consumer needs it. An interrupted helper channel restarts only while the SSH connection remains connected and a consumer still needs it.

At compile time, [`backend/build.rs`](../backend/build.rs) runs Python 3 to package `src/main/remote-helper/__main__.py` and its `helper/` package into a compressed zipapp, and `bartizan-core` embeds both that archive and the small [Python loader](../src/main/remote-helper/loader.py). On the remote host, the loader reads the zipapp from stdin using a byte count supplied on the command line, writes `helper.pyz` inside a private temporary directory, and runs it in the same process. Python selects the temporary location from `TMPDIR`, `TEMP`, `TMP`, or platform defaults. Modules load directly from the archive without extraction. After the archive, stdin carries newline-delimited JSON requests and stdout carries newline-delimited JSON responses. The file remains available for imports until the helper exits. Normal shutdown, startup errors, and handled `SIGTERM`, `SIGHUP`, or `SIGINT` signals delete the temporary directory and its archive after application cleanup. Forced termination with `SIGKILL` or a machine crash can leave the directory behind.

The helper waits for configuration before scanning or sending session snapshots or system samples. After `helper.ready` reports readiness and the remote helper PID, `bartizan-core` sends its current `sessions.configure` command and, when any viewer watches System Monitor, `monitor.configure` with `enabled: true`. Session discovery, active System Monitor viewers, and application launches each record a helper requirement that triggers helper startup. Releasing a requirement leaves a running helper available, and cancels any pending helper retry when no requirement remains. Each helper restart repeats this initialization without replaying application commands.

Only `bartizan-core` consumes the remote Python helper protocol. To ask the helper for an immediate scan, `bartizan-core` sends:

```json
{"type":"sessions.refresh"}
```

Session updates use `sessions.snapshot` (`sources`, `sessions`, `errors`), with optional `more`. A session contains:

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

A snapshot's `sources` identifies successfully scanned sockets, including confirmed empty ones. Its `sessions` replaces records from those sources. Errors contain `message` and, when a socket is known, `source`. Records from failed sources are retained. If directory enumeration failed, the error has no source and records outside the successful scans are retained too. Otherwise unlisted sources are absent and their records are removed, including after helper reconnection. The helper splits snapshots that exceed its 1 MiB per-message limit into ordered `sessions.snapshot` records with `more: true` on each non-final record; unrelated application events can arrive between parts. `bartizan-core` assembles snapshot parts per SSH channel, discards an incomplete snapshot on channel loss, and reconciles connection state only once a snapshot is complete.

Desktop and web clients read each session's default action, available actions, and open terminal ID from `connection.remoteSessions`. The shell commands stay in `bartizan-core`. A `refresh-remote-sessions` request asks `bartizan-core` to send `sessions.refresh` to the helper and sets `remoteSessions.refreshing` to `true`, ignoring duplicate requests while a refresh is already in flight. `remoteSessions.refreshing` clears when a complete `sessions.snapshot` reconciles or when the helper channel fails, which also records the error in `remoteSessions.errors`. Empty snapshots maintain the 60-second heartbeat while discovery is disabled. `resume-remote-sessions` starts terminals with the helper's `resume` or `takeover` commands, and `kill-remote-session` runs the helper's `stop` command on a separate SSH channel before requesting a refresh.

Socket discovery honors `TMUX_TMPDIR`, `TMUX`, `SCREENDIR`, `XDG_CONFIG_HOME`, and `HERDR_SOCKET_PATH`, alongside conventional locations. Actions include the selected socket or directory explicitly. Arbitrary custom sockets outside these locations must be exposed through the remote login environment. Python uses its standard library only.

Run the socket and UI checks inside Docker:

```sh
npm run rigs -- --docker sessions
```

## Remote applications

Electron application tabs use the same helper even when session discovery is disabled. `sessions.configure` with an `enabled` boolean controls discovery independently. Downloads and application processes run in worker threads so session snapshots and requests continue during a launch.

Over the remote helper protocol, `bartizan-core` sends `applications.launch` with `launchId` and `application`. Application IDs select built-in adapters, `vscode` and `t3`; requests do not contain executable commands, download URLs, or other options. `applications.stop` with the same `launchId` cancels work or stops the running process group; a T3 Code launch leaves the server it uses instead, which stops if the helper started it and no other launch uses it.

Every application event from the helper includes `launchId`:

- `applications.progress`: `phase` is `checking`, `downloading`, `extracting`, `starting`, or `loading`. Optional `component`, `release`, `usingCachedRelease`, and `transfer` describe the active component, selected release, and download. A launch that falls back to a cached release carries `usingCachedRelease` for the rest of its progress events. Transfers contain `receivedBytes` and optional `totalBytes`.
- `applications.consent`: `consentId` and `content` containing remote-supplied `text` and optional `prompt`. `bartizan-core` sends `applications.respond` with the launch and consent IDs and an `accepted` boolean. Responses only apply to the outstanding consent request.
- `applications.ready`: optional `release` and `view` containing `kind: "browser"` and a loopback HTTP or HTTPS `url`. The URL can contain credentials and must not be logged.
- `applications.spawned`: the server `pid`, reported after spawning it. Visual Studio Code reports its server PID only after consent. A T3 Code launch that starts a server reports that server's PID.
- `applications.ended`: `reason` is `cancelled`, `stopped`, `exited`, or `failed`, with optional `exitCode` and `error` containing `code` and `message`.

On desktop, `bartizan-core` directs each application tab's lifecycle through its desktop API, keeping the remote Python protocol internal. Electron sends `application-start`, `application-stop`, `application-respond`, `application-retry`, and `application-navigation` requests, and receives `application` events carrying updated tab state and optional `navigate` or `reload` actions.

`bartizan-core` tracks remote processes per connection in memory, keyed by UUID, for the helper and each application launch. It creates each record before starting remote work and updates status, remote PID, and activity messages as helper events arrive. `bartizan-core` removes a record when the helper stops or `applications.ended` confirms cleanup, and keeps failed application records until retried or closed. Connection state includes the current process snapshot for the details page.

A helper keeps its UUID across retries and clears its PID while retrying. Each application launch has its own record with a name assigned by Bartizan. Closing an application tab sends `application-stop` to `bartizan-core`, which marks the record `stopping` until `applications.ended` confirms cleanup. Lost helper channels mark open launches `failed` and retire stopping or declined launches before `bartizan-core` decides whether to retry the helper. Active session discovery retains its requirement through helper failures; application commands are not replayed.

Relaunching creates a new launch ID. Closing the helper cancels launches and stops their child processes. Disconnecting leaves the application tab in place. On reconnect, `bartizan-core` launches it again when its previous launch ended as `stopped`, `exited`, or `failed`, leaving cancelled launches stopped.

The shared launcher provides download verification, safe extraction, atomic cache installation, installation locks, consent exchange, and process supervision. Cache installs and repairs serialize by release, so running one release need not block installing another. Adapters supply release lookup, launch arguments, and readiness detection.

Visual Studio Code checks Microsoft's stable release on every launch for Linux x64, ARM64, and ARMhf, and macOS Intel and Apple Silicon. The helper downloads the VS Code Server web archive directly when needed, reports bytes received and the total when available, verifies the SHA-256 checksum, and extracts it into `$XDG_CACHE_HOME/bartizan/tools/vscode-server/<release>/`, defaulting to `~/.cache`. If the update check fails, it uses the newest complete cached release. After download and before starting the server, the helper reads the license notice from `serverLicense` in the verified archive's `product.json` and prompts unless that notice hash has already been accepted. A changed notice requires fresh consent. Once accepted, the helper starts `bin/code-server serve-local` in a separate server process on a random loopback port and reports the server PID with `applications.spawned`. It checks `/version` against the release commit before marking the release complete, and Bartizan opens the editor URL in a separate temporary in-memory browser session per tab. Settings, extensions, and notice acceptance persist on the remote host under `$XDG_DATA_HOME/bartizan/tools/vscode/`, defaulting to `~/.local/share`. The remote account shares them across tabs.

T3 Code launches use the `t3` the login shell finds, or else an executable `~/.local/bin/t3`; without one, the launch fails with "T3 Code is not installed". Bartizan checks for the same program over a separate SSH channel when remote integration starts, and adds T3 Code to the connection's `availableApplications` when it finds it. The base directory is `$T3CODE_HOME`, resolved as T3 Code resolves it: a leading `~` is the home directory and a relative path is taken from the home directory, where Bartizan starts servers. Without it, the base directory is `~/.t3`. A helper has at most one T3 Code server of its own, which its launches share while it runs. A launch holds a lock at `$XDG_CACHE_HOME/bartizan/tools/t3/launch.lock`, uses the helper's own server if it has one, or else reads `<base>/userdata/server-runtime.json`. If its `pid` is alive, its `origin` is loopback HTTP and `/.well-known/t3/environment` answers there, the launch uses that server and never stops it; the launch ends when that pid exits. Otherwise it runs `t3 serve --host 127.0.0.1 --port <free port> --base-dir <base> <home>` from the home directory with `T3CODE_NO_BROWSER=1`, its output discarded, and waits until `/` answers and the record names the new server's origin; if the server exits before becoming ready, the launch fails. That server becomes the helper's own. Its launches end as `exited` when it exits for any reason, and it stops when the last launch using it ends: the helper stops its process group while holding the same lock, so no launch finds a server that is stopping, and stops it anyway if the lock is not free within five seconds. A launch of the same helper waits for it to stop before starting another. The launch then runs `t3 auth pairing create --base-dir <base> --json --base-url <origin> --label Bartizan` and reports its `pairUrl`, which must be on the server's origin, as the view URL. The pairing link holds a single-use credential and is never logged.

Each T3 Code launch has a session and browser partition of its own, whose tab opens the pairing link. Electron reports the loading state and committed URL through `application-navigation`. `bartizan-core` compares the origin and path with the pairing link to track sign-in and decide how to recover. Until the tab has left the sign-in path for another page on the server's origin, **Retry** stops the launch and starts a new one after cleanup, since the single-use pairing link may be spent; after that, `bartizan-core` emits a `reload` action. When the server a launch uses exits while the connection stays up, `bartizan-core` relaunches it, at most three times in a row without a completed sign-in or a **Retry**; after that, the tab stays stopped with **Retry**. If navigating to the ready URL fails, Electron reports the navigation failure, and `bartizan-core` fails the launch and stops its remote process. A reconnection launches T3 Code again unless it was cancelled.

Run the application checks with `npm run rigs -- --docker applications`.

## System monitor

System Monitor uses the same Python 3.9+ helper on Linux hosts and runs independently of Remote Sessions. Over the helper protocol, `bartizan-core` sends `monitor.configure` with an `enabled` boolean to start or stop sampling.

While enabled, a worker thread emits one `monitor.sample` message per second containing whole-machine and device readings available to the logged-in SSH account. The helper reads procfs, sysfs, hwmon, and PCI and DRM device files using only the Python standard library, and runs `nvidia-smi` when already installed with the NVIDIA driver. It performs no process inspection and needs no extra permissions, network ports, or required packages.

Each `monitor.sample` omits readings that are unavailable on the host. Collected data includes CPU and per-core counters, CPU frequency, memory and swap, uptime, 1-, 5-, and 15-minute load averages, PSI, network and disk byte counters, filesystem capacity, hardware sensors, and all detected GPUs. Metrics vary by GPU vendor and driver without guaranteed per-vendor parity. Suspended GPUs stay in the list with `suspended: true` and skip active sensor polling.

`bartizan-core` tracks viewers per connection from client `monitor` requests carrying a connection ID or `null`, starts the helper when the first viewer subscribes, and shares one stream across viewers of that connection. From consecutive `monitor.sample` messages, `bartizan-core` computes CPU utilization, network throughput, and disk throughput, so rate metrics appear after the second reading. It keeps a rolling 60-second chart history and emits `monitor` events directly to clients outside full state snapshots. When the last viewer leaves or detaches, `bartizan-core` sends `monitor.configure` with `enabled: false` and discards the previous sample and rolling history, leaving a running helper available. A helper channel failure clears the previous sample and history and emits a `monitor` error event while viewers remain.
