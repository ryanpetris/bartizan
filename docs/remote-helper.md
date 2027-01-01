[Documentation](README.md) | [Architecture](architecture.md)

# Remote helper

Bartizan runs an embedded Python 3.9+ helper over a dedicated SSH channel on Linux and macOS hosts. Only `bartizan-core` speaks the helper protocol; desktop and web clients interact with it through `bartizan-core` requests and state events. The helper uses only the Python standard library.

## Packaging and lifecycle

At compile time, [`backend/build.rs`](../backend/build.rs) runs `python3` on [`backend/archive.py`](../backend/archive.py) to bundle `src/main/remote-helper/__main__.py` and `helper/` into a compressed zipapp named `helper.pyz`. `bartizan-core` embeds that archive alongside [`src/main/remote-helper/loader.py`](../src/main/remote-helper/loader.py).

On the remote host, the login shell prints a unique per-channel marker before launching Python so `bartizan-core` skips any shell startup banner before decoding messages. The loader reads the byte-counted zipapp from stdin, writes `helper.pyz` into a private temporary directory chosen from `TMPDIR`, `TEMP`, `TMP`, or platform defaults, and executes it in the same process without extracting modules. After the archive bytes, stdin carries newline-delimited JSON requests and stdout carries newline-delimited JSON responses. Normal exit, startup errors, and handled `SIGTERM`, `SIGHUP`, or `SIGINT` signals remove the temporary directory after application cleanup; `SIGKILL` or a host crash can leave it behind.

The helper waits for configuration before scanning or sampling. Once `helper.ready` reports readiness and the remote helper PID, `bartizan-core` sends `sessions.configure` and, if any viewer is watching System Monitor, `monitor.configure` with `enabled: true`.

Session discovery, active System Monitor viewers, and application launches each hold a helper requirement that triggers startup. Releasing a requirement leaves a running helper alive and cancels any pending retry if no requirement remains. Interrupted channels restart only while SSH stays connected and at least one requirement remains, repeating initialization without replaying application commands.

## Remote sessions

When enabled via `sessions.configure`, the helper scans every 2 seconds:

- **tmux.** Runs `tmux list-sessions` per socket. Requires `tmux` on `PATH`, or tmux discovery is skipped.
- **Screen and Herdr.** Inspect local sockets directly without executing external binaries.

Socket discovery checks `TMUX_TMPDIR`, `TMUX`, `SCREENDIR`, `XDG_CONFIG_HOME`, and `HERDR_SOCKET_PATH` alongside conventional locations; custom sockets outside these must be exposed in the remote login environment. The helper emits full `sessions.snapshot` messages with `sources`, `sessions`, `errors`, and optional `more` after configuration, on changes, on `sessions.refresh`, and on a 60-second heartbeat, sending empty snapshots while discovery is disabled.

Each session entry looks like:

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

Commands stay inside `bartizan-core`, which sanitizes display fields separately. tmux resume commands also verify attachment state before attaching.

A snapshot's `sources` lists every successfully scanned socket, including confirmed empty ones, and replaces records for those sources. Records from failed sources are retained, as are all non-scanned sources when directory enumeration fails with a sourceless error; otherwise missing sources are removed. Snapshots larger than 1 MiB split across ordered `sessions.snapshot` frames with `more: true` on non-final parts. `bartizan-core` reassembles parts per channel and discards incomplete snapshots on channel loss.

Clients read session actions and open terminal IDs from `connection.remoteSessions`. `refresh-remote-sessions` sends `sessions.refresh` and ignores duplicates while `refreshing` is true, `resume-remote-sessions` starts terminals with `resume` or `takeover`, and `kill-remote-session` runs `stop` on a separate SSH channel before refreshing.

Run session checks inside Docker with:

```sh
npm run rigs -- --docker sessions
```

## Remote applications

Desktop application tabs share the helper even when session discovery is disabled. Downloads and application supervision run in worker threads so session snapshots and monitor samples continue without blocking.

### Protocol and process tracking

`bartizan-core` sends `applications.launch` with `launchId` and `application` set to `vscode` or `t3`, and `applications.stop` with `launchId`. Requests never carry shell commands or download URLs. Helper events all include `launchId`:

- `applications.progress`: carries `phase` (`checking`, `downloading`, `extracting`, `starting`, or `loading`), plus optional `component`, `release`, `usingCachedRelease`, and `transfer` with `receivedBytes` and optional `totalBytes`.
- `applications.consent`: carries `consentId` and `content` with `text` and optional `prompt`, answered with `applications.respond` containing `launchId`, `consentId`, and `accepted`.
- `applications.spawned`: reports the remote server `pid`, emitted by VS Code after consent and by T3 Code when starting its own server.
- `applications.ready`: carries optional `release` and `view` with `kind: "browser"` and a loopback HTTP or HTTPS `url`. The URL may carry credentials and is never logged.
- `applications.ended`: carries `reason` (`cancelled`, `stopped`, `exited`, or `failed`), optional `exitCode`, and optional `error` with `code` and `message`.

Electron exchanges `application-start`, `application-stop`, `application-respond`, `application-retry`, and `application-navigation` with `bartizan-core`, receiving `application` events with updated state and optional `navigate` or `reload` actions.

`bartizan-core` tracks remote processes per connection in memory, keyed by UUID, for the helper and each application launch, exposing them to **Connection Details**. Helpers keep their UUID across retries and clear `pid` while retrying. Closing an app tab marks its record `stopping` until `applications.ended` confirms cleanup; failed records stay visible until retried or closed. On SSH reconnect, `bartizan-core` relaunches tabs whose previous launch ended as `stopped`, `exited`, or `failed`, leaving `cancelled` launches stopped.

A shared launcher provides download verification, safe extraction, atomic cache installation with per-release locks, consent exchange, and process supervision.

### Visual Studio Code adapter

On launch, the adapter queries Microsoft's stable release for Linux `x64`, `arm64`, or `armhf`, or macOS `x64` or `arm64`. It downloads the web server archive if not cached, verifies its SHA-256 checksum, and installs it into `$XDG_CACHE_HOME/bartizan/tools/vscode-server/<release>/`, defaulting to `~/.cache`. If the update check fails, it falls back to the newest complete cached release.

Before starting the server, the helper reads `serverLicense` from `product.json` and requests consent unless that notice hash was already accepted under `$XDG_DATA_HOME/bartizan/tools/vscode/`, defaulting to `~/.local/share`. After consent, it spawns `bin/code-server serve-local` on a random loopback port, reports `applications.spawned`, verifies `/version` against the release commit, marks the release complete, and emits `applications.ready`. Settings and extensions persist under the data directory and are shared across tabs.

### T3 Code adapter

When desktop integration starts, `bartizan-core` probes over a separate SSH channel for `t3` on `PATH` or an executable `~/.local/bin/t3`, adding `t3` to `availableApplications` if present. Base directory resolution follows `$T3CODE_HOME`, expanding leading `~` and resolving relative paths against `$HOME`, or defaults to `~/.t3`.

A helper manages at most one T3 Code server, shared across its launches under a lock at `$XDG_CACHE_HOME/bartizan/tools/t3/launch.lock`. A launch reuses the helper's running server, or else checks `<base>/userdata/server-runtime.json` for a live process whose loopback HTTP `origin` answers `/.well-known/t3/environment`, without ever stopping an external server. Otherwise it launches `t3 serve --host 127.0.0.1 --port <free port> --base-dir <base> <home>` from `$HOME` with `T3CODE_NO_BROWSER=1`, waits for `/` and the runtime record to match, and registers it as the helper's server. When the last launch using a helper-started server ends, the helper stops its process group under the lock, proceeding without the lock if it does not become free within 5 seconds.

Each launch creates a single-use pairing URL via `t3 auth pairing create --base-dir <base> --json --base-url <origin> --label Bartizan`, verifying the returned `pairUrl` matches the server's origin. Because pairing links are single-use, **Retry** before sign-in completes stops and relaunches; once the browser navigates past the pairing path on the server's origin, **Retry** reloads. If the backing server exits while SSH stays up, `bartizan-core` relaunches up to three consecutive times without a completed sign-in or manual **Retry**. Navigation failure to the ready URL fails the launch and stops its remote process.

Run application checks inside Docker with:

```sh
npm run rigs -- --docker applications
```

## System monitor

System Monitor uses the same helper on Linux hosts independently of Remote Sessions. `bartizan-core` sends `monitor.configure` with `enabled: true` or `false` based on client `monitor` subscriptions. On desktop, subscriptions scope per connection ID so main and pop-out windows subscribe independently; web pages hold one active subscription at a time.

While enabled, a worker thread in [`src/main/remote-helper/helper/system.py`](../src/main/remote-helper/helper/system.py) emits one `monitor.sample` per second from procfs, sysfs, hwmon, PCI and DRM interfaces, and `nvidia-smi` when installed. No process inspection, elevated privileges, extra ports, or external packages are required. Unavailable fields are omitted, GPU metrics vary by vendor and driver, and suspended GPUs report `suspended: true` without active sensor polling.

`bartizan-core` computes CPU utilization, network throughput, and disk throughput deltas from consecutive samples so rates appear after the second sample, maintains a rolling 60-second history, and emits `monitor` events directly to subscribed clients outside full state snapshots. When the last viewer leaves, `bartizan-core` disables sampling and clears the previous sample and history while keeping the helper available. Channel failure clears history and emits a `monitor` error event to remaining viewers.

Run System Monitor checks inside Docker with:

```sh
npm run rigs -- --docker monitor
```
