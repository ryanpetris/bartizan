<p align="center">
  <img src="assets/icon.svg" width="80" alt="">
</p>
<h1 align="center">Bartizan</h1>
<p align="center">SSH terminals, file transfers, and web browsing through one connection.</p>
<p align="center">
  <a href="https://github.com/ryanpetris/bartizan/releases/latest">Download</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="docs/development.md">Development</a>
</p>

![Bartizan in its Rail, Tabs, and Console themes in turn, each showing a synthetic development workspace with four SSH terminals and two browsers](docs/images/bartizan.png)

Keep a shell, build output, logs, and browser tabs together for each remote connection. Bartizan is an open source desktop app for Linux and macOS with a bundled Rust SSH client.

- Open several terminals over one SSH connection.
- Manage local and remote files side by side. Drag files and folders between panes to transfer them over SFTP.
- Use VNC desktops reached through that SSH host, with keyboard and mouse input, zoom, remote resizing, special keys, and a clipboard panel.
- Browse through the connection's SOCKS forward, including DNS lookups. If SSH drops, browser traffic stops until you reconnect.
- Keep separate browsers, each with its own in-memory cookies and site storage.
- Save connection profiles with optional YAML-defined tabs, search by tags or tabs, and arrange your connections to match your work.
- Choose your fonts and theme, with terminal ligatures and JetBrains Mono bundled.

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

**[Get Bartizan →](https://github.com/ryanpetris/bartizan/releases/latest)**

Bartizan bundles its own SSH client. See the [installation guide](docs/installation.md) for macOS approval steps, Linux package commands, and sandbox requirements.

## Get Connected

Bartizan opens on **Connect**. Choose **New Profile**, enter your SSH details, and connect, or enter a hostname or `user@host` in Connect's search to connect directly. Use the connection's add menu for more terminals, Files, or a browser. Each browser can hold several tabs, and its traffic goes through that connection.

Save a profile to connect again from Connect. Profiles can inherit shared defaults and define saved tabs and a default tab in your [YAML configuration](docs/configuration.md).

See [Using Bartizan](docs/usage.md) for browsers, terminal controls, and keyboard shortcuts.

## Develop

With Node.js 24 or newer, npm, Rust, Cargo, make, Python, and a C/C++ compiler installed:

```sh
npm install
npm start
```

The [development guide](docs/development.md) covers tests, end-to-end rigs, and packaging. See [Architecture](docs/architecture.md) for how the app works.

## License

[MIT](LICENSE)
