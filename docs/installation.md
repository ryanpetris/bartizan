[Documentation](README.md) | [Project home](../README.md)

# Installation

Bartizan runs on Linux x86-64 and macOS on Apple Silicon. Download a package from the [releases page](https://github.com/ryanpetris/bartizan/releases/latest).

## macOS

Open the `.dmg` and drag Bartizan into Applications. Open Bartizan once, then go to **System Settings > Privacy & Security > Open Anyway** and confirm the launch. The app uses an ad-hoc signature and is not notarized. See [Apple's instructions](https://support.apple.com/guide/mac-help/mh40616/mac) for approving the app.

Bartizan bundles its own SSH client. Closing the main window quits the app, with confirmation when connections are active. **Command-Q** quits directly.

## Linux

| Package | Install or run |
| --- | --- |
| AppImage | Make the file executable, then run it. |
| Debian or Ubuntu `.deb` | Pick the package for your distribution and run `sudo apt install ./bartizan_*.deb`. |
| Arch `.pkg.tar.zst` | Run `sudo pacman -U ./bartizan-*.pkg.tar.zst`. |
| `.tar.gz` | Extract the archive and run `AppRun` from the extracted directory. |

Chromium's sandbox requires working user namespaces, or the setuid `chrome-sandbox` helper installed by the Debian and Arch packages. Bartizan refuses to start with the sandbox disabled.

Debian packages support Debian 13 (`trixie`), Ubuntu 24.04 (`noble`), and Ubuntu 26.04 (`resolute`). Native packages install required system libraries through the package manager.

## First connection

1. Open Bartizan, which starts on **Connect**, and choose **New Profile**.
2. Enter the host, username, and authentication details. Connect once, or save a profile to reuse it.
3. Verify the host public key when prompted, then accept it if it matches the server's key.
4. Use the connection's add menu to open more terminals, Files, a browser, VNC, or a remote application.

You can also type a hostname or `user@host` into Connect's search for a one-off connection using your configured defaults. Append `:port` for a custom port, with brackets around IPv6 addresses, such as `user@[2001:db8::1]:222`. Saved profiles appear in the same search.

Bartizan ignores system and user SSH configuration and known hosts. Manage connection settings and host keys in the app or in the [configuration directory](configuration.md).

See [Using Bartizan](usage.md) for terminals, files, remote sessions, System Monitor, VNC, browsers, and shortcuts.

## VNC prerequisites

Run a VNC server on the SSH host or on a machine the SSH host can reach. The SSH server must permit TCP forwarding to that hostname and port. Bartizan bundles its own VNC client, so you need no separate VNC viewer or WebSocket proxy. VNC does not require Python or the remote helper on the SSH host.

## Browser server

Run `bartizan serve` and open the printed address to use Bartizan in an ordinary browser. The web interface supports SSH terminals, Files (SFTP), Transfers, Remote Sessions, System Monitor, Connection Details, profiles, settings, and errors. Local file access requires a browser with File System Access API support in a secure context, such as HTTPS or `localhost`.

The packaged executable hands off to the bundled `bartizan-core` binary to serve static assets and WebSockets, without opening a desktop window or needing a display server.

From a source checkout with the [development prerequisites](development.md#run-from-source) installed:

```sh
npm ci
npm start -- serve
```

To start the server from a checkout without launching Electron, run `npm run web` (which builds first) or `node out/main/server.cjs` (after building).

The server defaults to `127.0.0.1:3000`. Pass CLI flags to set the address, port, and configuration directory:

```sh
bartizan serve --host localhost --port 8080 --config ./config
```

Port `0` lets the operating system pick a free port and prints the bound address. Pass `--help` to list all options.

### Remote access and security

Bartizan has no built-in application authentication. Binding to a non-loopback address prints a warning and prompts you to type `yes`. Pass `--allow-remote` to skip confirmation while keeping the warning; without it, noninteractive remote startup exits. Protect remote access with an authenticated reverse proxy, VPN, or similar layer.

The server checks WebSocket `Origin` headers against the HTTP `Host` header. A loopback-only server also accepts only loopback `Host` values. A reverse proxy forwarding to a remote-listening server must preserve a matching public `Host` and `Origin`.

### Server behavior and limits

- **Shared backend.** All browser clients share the server's SSH connections, terminals, settings, and error history. Closing a browser tab leaves SSH connections running on the server; stopping the server closes them.
- **Paths and configuration.** SSH runs on the server machine, so key and credential file paths refer to that machine. `BARTIZAN_DATA_DIR` selects the data directory; otherwise `bartizan serve` uses the application data directory and `node out/main/server.cjs` uses `$XDG_CONFIG_HOME/bartizan` (or `~/.config/bartizan`). `--config` overrides the configuration directory for all YAML files.
- **Desktop-only features.** Embedded browsers, VNC, remote applications, and pop-out windows are unavailable. Terminal links open in ordinary browser tabs using the client's network instead of SSH routing, and browser clipboard permissions apply.
- **Reconnection and streaming.** A page that loses its WebSocket shows an error and reconnects with backoff up to 10 seconds. Terminal output streams live without replay, so reconnecting keeps what the terminal already displays and continues with live output. Open profile forms keep their drafts across reconnects within 10 minutes. See [Process boundaries and transports](architecture.md#process-boundaries-and-transports) and [Terminal flow control](architecture.md#terminal-flow-control) for heartbeat and flow-control thresholds.
