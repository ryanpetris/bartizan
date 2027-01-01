<p align="center">
  <img src="assets/icon.svg" width="80" alt="">
</p>
<h1 align="center">Bartizan</h1>
<p align="center">SSH terminals, file transfers, and web browsing through one connection.</p>
<p align="center">
  <a href="https://github.com/ryanpetris/bartizan/releases/latest">Download</a> |
  <a href="docs/README.md">Documentation</a> |
  <a href="docs/development.md">Development</a>
</p>

![Bartizan in its Rail, Tabs, and Console themes in turn, each showing a synthetic development workspace with four SSH terminals and two browsers](docs/images/bartizan.png)

Keep shells, files, system metrics, VNC desktops, and browser tabs together for each remote host. Bartizan is an open source desktop app for Linux and macOS with a bundled Rust SSH client and an optional browser server mode.

- Open multiple terminals over one SSH connection, and discover or attach to remote tmux, Screen, and Herdr sessions.
- Manage local and remote files side by side, drag items between panes to transfer over SFTP, and track progress in **Transfers**.
- Monitor Linux hosts in **System Monitor** with live CPU, memory, swap, GPU, network, and disk graphs, plus filesystem and sensor readings.
- Open VNC desktops reached through the SSH host, with zoom, pan, remote resizing, special keys, and a clipboard panel.
- Browse through the connection's SOCKS5 forward, including DNS lookups, with separate in-memory browser sessions and built-in Visual Studio Code and T3 Code tabs.
- Pop connection tabs out into their own windows, save YAML profiles with optional saved tabs, and pick your theme and fonts with Inter and JetBrains Mono bundled.

Bartizan keeps its own SSH settings and host keys. It ignores system and user SSH configuration and known hosts.

| System Monitor | Transfers |
| --- | --- |
| [![System Monitor with CPU, memory, swap, GPU, network, and disk activity over the last minute](docs/images/system-monitor.png)](docs/images/system-monitor.png) | [![Transfers with an upload in progress, two queued files, and two completed downloads](docs/images/transfers.png)](docs/images/transfers.png) |
| **Files** | **Connection Details** |
| [![Files with a local release archive selected beside the remote deployment folder](docs/images/files.png)](docs/images/files.png) | [![Connection Details with SSH endpoints, server identity, negotiated algorithms, and remote processes](docs/images/connection-details.png)](docs/images/connection-details.png) |

## Install

Download the latest release for Linux x86-64 or macOS on Apple Silicon:

| Package | Format |
| --- | --- |
| macOS disk image | `.dmg` |
| AppImage | `.AppImage` |
| Debian / Ubuntu | `.deb` |
| Arch Linux | `.pkg.tar.zst` |
| Archive | `.tar.gz` |

**[Get Bartizan](https://github.com/ryanpetris/bartizan/releases/latest)**

Bartizan bundles its own SSH client. See the [installation guide](docs/installation.md) for macOS approval steps, Linux package commands, sandbox requirements, and running the browser server.

## Get connected

Bartizan opens on **Connect**. Choose **New Profile**, enter your SSH details, and connect, or type a hostname or `user@host` in Connect's search to connect directly. Use the connection's add menu for more terminals, Files, VNC, browsers, or remote applications. Each browser holds its own tabs and routes traffic through that connection.

Save a profile to reconnect from Connect. Profiles inherit shared defaults and can define saved tabs and a default tab in your [YAML configuration](docs/configuration.md).

See [Using Bartizan](docs/usage.md) for terminals, files, remote sessions, System Monitor, VNC, browsers, and keyboard shortcuts.

## Develop

With Node.js 24 or newer, npm, Rust, Cargo, `make`, Python 3.9 or newer, and a C/C++ compiler installed:

```sh
npm ci
npm start
```

The [development guide](docs/development.md) covers checks, end-to-end rigs, screenshots, and packaging. See [Architecture](docs/architecture.md) for how the app works.

## License

[MIT](LICENSE)
