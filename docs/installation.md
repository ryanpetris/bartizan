[Documentation](README.md) · [Project home](../README.md)

# Installation

Bartizan runs on Linux x86-64 and macOS on Apple Silicon. Download a package from the [releases page](https://github.com/ryanpetris/bartizan/releases/latest).

## macOS

Open the `.dmg` and drag Bartizan into Applications. Open Bartizan once, then go to **System Settings → Privacy & Security → Open Anyway** and confirm the launch. The app uses an ad-hoc signature and is not notarized; no Apple Developer ID is required to build it. See [Apple's instructions](https://support.apple.com/guide/mac-help/mh40616/mac) for approving the app.

Bartizan bundles its own SSH client. Closing the main window quits the app, with confirmation when connections are active. **Command-Q** quits directly.

## Linux

| Package | Install or run |
| --- | --- |
| AppImage | Make the file executable, then open it. |
| Debian or Ubuntu `.deb` | Choose the package for your distribution, then install with `sudo apt install ./bartizan_*.deb`. |
| Arch `.pkg.tar.zst` | Install with `sudo pacman -U ./bartizan-*.pkg.tar.zst`. |
| `.tar.gz` | Extract the archive and run `AppRun` from the extracted directory. |

Chromium's sandbox needs working user namespaces, or the setuid `chrome-sandbox` helper that the Debian and Arch packages install. Bartizan refuses to start with the sandbox turned off.

Debian packages support Debian 13, Ubuntu 24.04 and Ubuntu 26.04. Their filenames include `trixie`, `noble`, or `resolute` respectively. Native packages install the required system libraries through the package manager.

## First Connection

1. Open Bartizan, which starts on **Connect**, and choose **New Profile**.
2. Enter the host, username, and authentication details. Connect once, or save a profile to use again.
3. Check the host public key when prompted, then accept it if it matches the server's key.
4. Use the connection's add menu to open more terminals, a browser, or a VNC tab.

You can also type a hostname or `user@host` into the search in Connect for a one-off connection using your configured defaults. Append `:port` for a custom port, with brackets around IPv6 addresses, such as `user@[2001:db8::1]:222`. Saved profiles appear in the same search.

Bartizan ignores system and user SSH configuration and known hosts. Manage connection settings and host keys in the app or in the [configuration directory](configuration.md).

For terminal controls, browsers, VNC, and shortcuts, see [Using Bartizan](usage.md).

## VNC prerequisites

Run a VNC server on the SSH host or on a machine it can reach. The SSH server must permit TCP forwarding to the chosen hostname and port. Bartizan bundles its VNC client, so the desktop needs no separate VNC viewer or WebSocket proxy. The Bartizan helper and Python on the remote host are not required for VNC.

## Browser Server

Run `bartizan serve` and open the printed address. The web UI supports SSH terminals, SFTP, profiles, settings, and errors. Local file access requires a browser that supports the File System Access API in a secure context, such as HTTPS or `localhost`, where you select a folder on the computer running the browser.

The packaged executable hands off to the bundled `bartizan-core` binary to serve static renderer assets and WebSockets, and does not open a desktop window or need a display server. Normal launches open the desktop app.

From a source checkout with the [development prerequisites](development.md#run-from-source) installed:

```sh
npm ci
npm start -- serve
```

The server defaults to `127.0.0.1:3000`. Pass CLI flags to choose the listening address, port, and configuration directory.

```sh
bartizan serve --host localhost --port 8080 --config ./config
```

To start the server from a checkout without launching Electron, `npm run web` builds the project and launches `bartizan-core serve` through `out/main/server.cjs`. After building, `node out/main/server.cjs` starts the server without rebuilding. Port `0` asks the operating system to choose a free port; startup prints the actual address. `--help` lists the options.

There is no application authentication. Binding to a non-loopback address prints a prominent warning and requires typing `yes`. `--allow-remote` bypasses confirmation but keeps the warning; without it, noninteractive remote startup exits. Protect remote access with an authenticated reverse proxy, VPN, or equivalent protection. All clients share the server's connections, terminals, settings, and error history.

The server runs SSH and reads configuration, keys, and credential files on its own machine. File-path fields refer to that machine, so enter paths to credentials and keys directly. `BARTIZAN_DATA_DIR` selects its data directory. Otherwise `bartizan serve` uses the application data directory, and `node out/main/server.cjs` uses `bartizan` under `XDG_CONFIG_HOME` or the user's `.config` directory. `--config` selects a different configuration directory for all YAML files, including saved profiles and their host keys.

Embedded browsers and VNC are unavailable. Terminal links open in ordinary browser tabs using the client's network, without Bartizan's SSH routing. Browser clipboard permissions apply. Closing a tab leaves SSH connections running on the server; stopping the server closes them. A page that loses its WebSocket connection shows an error and reconnects by itself, waiting longer between attempts up to ten seconds. Terminal output is streamed live and is not stored for replay: a page that opens or reconnects receives output from then on, and its terminals keep what they already show. A program waits for the fastest open page to take its output; a page that falls far behind it is disconnected and reconnects, missing the output in between. A page that stops answering pings is disconnected too, between 30 and 60 seconds after its last answer. A profile form left open keeps its changes through a reconnect within ten minutes.

The web endpoint checks WebSocket origins against the HTTP Host. A loopback-only server also accepts only loopback Host names. A reverse proxy must preserve a matching public Host and Origin when forwarding to a server explicitly configured for remote access.
