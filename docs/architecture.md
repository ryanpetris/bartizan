[Documentation](README.md) | [Project home](../README.md)

# Architecture

Bartizan runs one local `bartizan-core` Rust process per desktop or server instance. `bartizan-core` owns SSH connections, per-connection loopback SOCKS5 listeners, authentication, host key trust, YAML configuration and profile persistence, effective settings, error history, terminals, VNC channels, the remote Python helper, System Monitor, remote applications, saved-tab coordination, SFTP and local file operations, transfer queues, and browser download publication.

On desktop, Electron owns the main window, pop-out windows, React UI, overlays, menus, native browser views, network emulation, save pickers, and Chromium download staging, communicating with `bartizan-core` over a private binary-framed pipe. In server mode, `bartizan serve` or `node out/main/server.cjs` hands off via `execve` to `bartizan-core serve`, which serves static renderer assets and a WebSocket endpoint.

## Source map

| Location | Responsibility |
| --- | --- |
| [`backend/src/main.rs`](../backend/src/main.rs), [`backend/src/desktop.rs`](../backend/src/desktop.rs), [`backend/src/web.rs`](../backend/src/web.rs), [`backend/src/web/socket.rs`](../backend/src/web/socket.rs) | `bartizan-core` entry point, desktop pipe framing, Axum static asset and WebSocket server, and request dispatch |
| [`backend/src/sessions.rs`](../backend/src/sessions.rs), [`backend/src/auth.rs`](../backend/src/auth.rs), [`backend/src/proxy.rs`](../backend/src/proxy.rs) | SSH lifecycle, authentication, host key verification, challenges, saved-tab coordination, and per-connection loopback SOCKS5 listeners |
| [`backend/src/config.rs`](../backend/src/config.rs), [`backend/src/config/`](../backend/src/config/), [`backend/src/profiles.rs`](../backend/src/profiles.rs), [`backend/src/migrate.rs`](../backend/src/migrate.rs), [`backend/src/errors.rs`](../backend/src/errors.rs) | YAML loading, Serde schema validation, version migration, effective settings, profile drafts and atomic saves, and error history |
| [`backend/src/terminals.rs`](../backend/src/terminals.rs), [`backend/src/terminals/`](../backend/src/terminals/), [`backend/src/vnc.rs`](../backend/src/vnc.rs), [`backend/src/remote.rs`](../backend/src/remote.rs), [`backend/src/remote/`](../backend/src/remote/) | Terminal PTY channels and flow control, direct TCP VNC channels, and remote helper, sessions, System Monitor, process, and application management |
| [`backend/src/files.rs`](../backend/src/files.rs), [`backend/src/files/`](../backend/src/files/), [`backend/src/transfers.rs`](../backend/src/transfers.rs), [`backend/src/transfers/`](../backend/src/transfers/) | Local and SFTP file operations, desktop transfer queues, browser download publication, and transfer history |
| [`backend/build.rs`](../backend/build.rs), [`backend/archive.py`](../backend/archive.py), [`src/main/remote-helper/`](../src/main/remote-helper/) | Compile-time Python zipapp build and embedded remote helper sources |
| [`src/main/core.ts`](../src/main/core.ts), [`src/backend/app.ts`](../src/backend/app.ts) | Desktop `bartizan-core` child process, pipe client, allowlisted request relay, and desktop state merging |
| [`src/main/main.ts`](../src/main/main.ts), [`src/main/preload.ts`](../src/main/preload.ts), [`src/main/config.ts`](../src/main/config.ts), [`src/main/graphics.ts`](../src/main/graphics.ts) | Electron startup, window lifecycle, trusted IPC, `--config` parsing, and graphics logging |
| [`src/main/serve.ts`](../src/main/serve.ts), [`src/web/entry.ts`](../src/web/entry.ts) | Server entry points launching `bartizan-core serve` |
| [`src/main/browser.ts`](../src/main/browser.ts), [`src/main/browser-session.ts`](../src/main/browser-session.ts), [`src/main/browser-tab.ts`](../src/main/browser-tab.ts), [`src/main/browser-window.ts`](../src/main/browser-window.ts), [`src/main/application-session.ts`](../src/main/application-session.ts), [`src/main/certificates.ts`](../src/main/certificates.ts) | Embedded browser sessions, partitions, native `WebContentsView` tabs, routing indexes, remote application navigation bridge, downloads, and TLS approvals |
| [`src/main/overlays.ts`](../src/main/overlays.ts), [`src/main/popouts.ts`](../src/main/popouts.ts), [`src/main/menus.ts`](../src/main/menus.ts), [`src/main/link-menu.ts`](../src/main/link-menu.ts), [`src/main/application-menu.ts`](../src/main/application-menu.ts) | Native overlay views, desktop pop-out windows, popup menus, link and external handlers, and hidden page-shortcut menu |
| [`src/transport.ts`](../src/transport.ts), [`src/client.ts`](../src/client.ts), [`src/shared.ts`](../src/shared.ts), [`src/config-schema.ts`](../src/config-schema.ts), [`src/profile-fields.ts`](../src/profile-fields.ts), [`src/monitor.ts`](../src/monitor.ts) | Request and response envelopes, typed client API, shared state and event types, and schema metadata |
| [`src/file-operations.ts`](../src/file-operations.ts), [`src/file-system.ts`](../src/file-system.ts), [`src/renderer/browser-folder.ts`](../src/renderer/browser-folder.ts) | Shared file types, browser-client copy engine, and File System Access API adapter |
| [`src/renderer/`](../src/renderer/), [`src/themes/`](../src/themes/), [`src/renderer/themes/`](../src/renderer/themes/) | React UI, WebSocket client (`web-api.ts`), store, pop-out portals, terminals and WebGL, VNC, Files, Transfers, System Monitor, themes, and page-local error log |

## Process boundaries and transports

The Electron renderer is sandboxed and context-isolated with Node integration disabled. [`src/main/preload.ts`](../src/main/preload.ts) exposes a fixed `window.bartizan` API via `contextBridge`. The main process accepts IPC only from the main window's main frame at its bundled URL and validates arguments before dispatch.

On desktop, [`src/main/core.ts`](../src/main/core.ts) spawns one `bartizan-core` child process and exchanges length-prefixed JSON headers with optional binary payloads over private stdin and stdout pipes. [`src/backend/app.ts`](../src/backend/app.ts) allowlists generic renderer methods, routes `application` and `open-saved` commands to Electron's browser controllers, merges desktop browser sessions and HTTP auth challenges into state snapshots, and strips internal fields such as `proxyPort` before forwarding state to the renderer.

In server mode, [`backend/src/web.rs`](../backend/src/web.rs) serves static renderer assets with Axum and `tower-http`, rewriting `index.html`'s CSP from `connect-src 'none'` to `connect-src 'self' ws: wss:`. The WebSocket endpoint at `/socket?client=<32-hex>` validates `Origin` against `Host`, requires a loopback `Host` when bound to loopback, enforces a 100 MiB frame and message limit, pings clients every 30 seconds to drop unresponsive sockets, and checks request envelopes before dispatch.

Both transports carry `{ id, method, args }` requests and return matching responses or stream events including `state`, `data`, `monitor`, `transfer-*`, `errors`, `favicon`, `found`, `target-url`, and desktop UI events. Failed terminal input errors stay page-local in [`src/renderer/error-log.ts`](../src/renderer/error-log.ts).

### Capabilities, concurrency, and shutdown

`window.bartizan.capabilities()` and state snapshots report four flags: `vnc`, `embeddedBrowser`, `localFiles`, and `externalBrowser`. Electron enables `vnc`, `embeddedBrowser`, `localFiles`, and `externalBrowser` where Launch Services on macOS or `xdg-open` on Linux is available; server mode sets all four to `false`. Backend handlers enforce these capabilities directly, and profile snapshots filter saved `tabs` and `default_tab` accordingly while omitting VNC credentials.

Web clients share one `bartizan-core` instance, with each page generating a random 32-hex client ID so profile drafts survive reconnects for 10 minutes. Inside `bartizan-core`, a per-connection gate serializes connect, disconnect, reconnect, and removal, draining active transfers and open file handles before closing SSH. Electron serializes browser-session mutations separately.

Closing the main desktop window prompts while connections are active unless the app is quitting, the renderer crashed, or you close the window again after the prompt has gone unacknowledged for 2 seconds. Shutdown closes all pop-outs, overlays, browser sessions, and `bartizan-core`, waiting up to 5 seconds before exit. A second desktop launch focuses the existing instance for that data directory.

## Windows, overlays, pop-outs, and themes

Browser tabs run in sandboxed `WebContentsView` instances with no preload or Node integration. The renderer reports visible bounds so the main process positions each native view inside the main window or its pop-out window.

Floating UI above native browser views uses transparent `WebContentsView` overlays in [`src/main/overlays.ts`](../src/main/overlays.ts) and [`src/renderer/overlay.tsx`](../src/renderer/overlay.tsx). The renderer opens each overlay as a blank child window identified in `window.open` features; the main process converts allowed overlay and pop-out requests and denies everything else. Because overlays and pop-outs share the renderer process, React renders into them via portals with copied stylesheets. Overlays have no preload and cannot navigate.

- **Floating overlays.** Link status, suggestions, toasts, and fullscreen hints size to content with a fixed top-left corner to avoid single-frame jump artifacts.
- **Modal overlay.** Holds dialogs, including main-process **Leave Page?** and **Open in Another Application?** questions, below the title bar and takes keyboard focus.
- **Popup overlay.** Renders custom menus and `<Select>` lists above pages and dialogs; submenus stay inside the overlay bounds and scroll when tall.
- **Tooltip overlay.** Sits above popups without taking keyboard focus and keeps a gap from its trigger so pointer movement dismisses it cleanly.

Desktop pop-out windows in [`src/main/popouts.ts`](../src/main/popouts.ts) and [`src/renderer/windows.tsx`](../src/renderer/windows.tsx) use the same child-window mechanism to open sandboxed, context-isolated `BrowserWindow` instances without a preload or navigation. Live terminal DOM nodes, file panes, and native browser `WebContentsView` instances move between windows instead of recreating state. Closing a pop-out docks its tab back into the main window; reloading or closing the main window closes all pop-outs.

Themes in [`src/themes/`](../src/themes/) and [`src/renderer/themes/`](../src/renderer/themes/) define window layout, list axis, notification placement, terminal palettes, and native title bar overlay dimensions and colors. Root attributes `data-theme` and `data-appearance` drive CSS tokens while keeping views mounted across theme switches. [`src/renderer/store.ts`](../src/renderer/store.ts) manages selection and navigation order in `sessionStorage`, syncing per-connection item order to the main process for nearest-browser link routing.

## SSH transport, terminals, and rendering

[`backend/src/sessions.rs`](../backend/src/sessions.rs) keeps each connection entry until removal or shutdown. Using Tokio and `russh`, [`backend/src/auth.rs`](../backend/src/auth.rs) checks pinned OpenSSH public keys and rejects host certificates before authentication, then authenticates and opens channels on demand for PTYs, one-off commands, SFTP, VNC, and the remote helper. On desktop, [`backend/src/proxy.rs`](../backend/src/proxy.rs) binds one stable loopback SOCKS5 listener using `fast-socks5` on first authentication. Disconnects close active proxy sockets and reject traffic, reconnects rebind the same port to the new SSH transport, and removal frees the port.

### Terminal flow control

[`backend/src/terminals.rs`](../backend/src/terminals.rs) tracks unacknowledged UTF-16 output per terminal for each attached client, whether the desktop page or a connected WebSocket:

- The renderer parses output even for hidden terminals and acknowledges it in 16K-character batches, or immediately when dropped.
- An SSH terminal channel pauses when every attached client is more than 256K characters behind and resumes once any client drops to 64K or less, keeping pace with the fastest client. Closing channels drain buffered output before reporting exit.
- Hidden web pages acknowledge output on arrival while at most 4M characters await xterm parsing; any page drops output above 32M unparsed characters.
- The web server disconnects clients more than 8M characters behind or with more than 8 MiB queued to send. Reconnecting web clients repaint visible terminals immediately and hidden ones when next shown, without replaying missed output. Output after a drop or reconnect begins with a cancel byte (`0x18`) to terminate any truncated escape sequence.

### Terminal rendering

[`src/renderer/terminals.tsx`](../src/renderer/terminals.tsx) uses xterm with fit, search, web-links, a ligature joiner, and a Fontkit web worker for fixed-pitch metadata. Hidden terminals keep updating their buffers while only visible terminals draw. When WebGL is enabled, the main window shares one WebGL context slot from [`src/renderer/webgl.ts`](../src/renderer/webgl.ts) across terminals. Desktop pop-outs share up to 15 additional slots first come, first served to stay within Chromium's per-renderer context limit, reclaiming minimized pop-out slots when full. Unrecoverable context loss or initialization failure falls back to DOM rendering without ligatures and records a page-local error.

## Files and transfers

[`backend/src/files.rs`](../backend/src/files.rs) opens SFTP on demand via `russh-sftp`. Desktop mode handles both local filesystem and SFTP requests; server mode allows SFTP only and rejects local disk requests. Browser clients access local folders through the File System Access API in [`src/renderer/browser-folder.ts`](../src/renderer/browser-folder.ts), run copy orchestration in [`src/file-system.ts`](../src/file-system.ts), and stream remote file chunks as binary WebSocket frames. Open file handles belong to the requesting client and SSH file session, discarding unfinished writes on detach or disconnect.

Desktop file transfers run in `bartizan-core`'s per-connection queue in [`backend/src/transfers.rs`](../backend/src/transfers.rs), streaming 64 KiB chunks directly between local disk and SFTP via `.bartizan-` temporary siblings before publishing. For browser downloads, screenshots, and PDFs, [`src/main/browser-session.ts`](../src/main/browser-session.ts) stages Chromium output in a private temp directory and reports creation via `transfer-download`, progress and completion via `transfer-report`, and destination via `transfer-save` to `bartizan-core`. `bartizan-core` owns cancellation, final local or SFTP publication, transfer history, retry state, and Files refresh notifications.

## VNC transport

[`backend/src/vnc.rs`](../backend/src/vnc.rs) opens direct TCP channels on the SSH connection so the SSH server resolves each VNC target. The renderer loads noVNC lazily when the first VNC tab opens and exchanges binary frames over dedicated Electron IPC (`vnc-read` and `vnc-write`), capped at 64 KiB per transfer with a 1 MiB pending input budget. Attempt tokens reject operations from superseded sessions, and channels drain buffered output, including auth errors, before EOF.

Saved VNC credentials never appear in snapshots or drafts. `bartizan-core` reads configured password files on demand and attaches credentials to the first `read-vnc` reply of an attempt, after which the viewer clears them once authentication finishes. Zoomed desktops size the container to the zoomed dimensions so noVNC keeps accurate pointer mapping, and remote resizing runs only while visible and interactive.

## Browser routing and storage

Each browser session uses a separate in-memory Electron partition pointed at its connection's loopback SOCKS5 listener, including loopback destinations, with non-proxied WebRTC UDP disabled. On SSH disconnect, Electron enables offline network emulation, clears live TLS approvals and pending auth prompts, and closes Chromium connections; on reconnect, it disables offline emulation and reloads tabs that failed while offline.

Permission handlers deny website requests except fullscreen, pointer and keyboard lock, clipboard writes, and clipboard reads for built-in `vscode` and `t3` sessions only, all restricted to the visible page in a focused window. Saved URL application tabs run in dedicated single-tab sessions without an address bar or clipboard read access.

[`src/main/browser.ts`](../src/main/browser.ts) reports open and saved-tab states via `browser-tabs` so `bartizan-core` coordinates saved-tab reuse and recovery via `open-saved` commands. Built-in remote applications use [`src/main/application-session.ts`](../src/main/application-session.ts) to exchange navigation state and `navigate` or `reload` commands with [`backend/src/remote/applications.rs`](../backend/src/remote/applications.rs). Browser shortcuts split into app-first keys intercepted before the page sees them and page-first accelerators on the hidden application menu. Favicons and docked developer tools both fetch through the tab's own proxied partition, and favicons pass to the renderer as decoded data URLs.

## Configuration and remote helper

- **Configuration and persistence.** [`backend/src/config.rs`](../backend/src/config.rs) and [`backend/src/profiles.rs`](../backend/src/profiles.rs) handle startup migration from version 2 or 3 to version 4, YAML parsing with `serde_yaml_ng`, typed Serde validation, effective-settings recomputation across built-ins, `defaults.yaml`, `settings.yaml`, `profiles/<id>.yaml`, and overrides, literal credential redaction, and atomic file replacement. See [Configuration](configuration.md) for the schema, inheritance rules, and migration details.
- **Remote helper and System Monitor.** [`backend/src/remote.rs`](../backend/src/remote.rs) manages the embedded Python 3.9+ helper channel for Remote Sessions, built-in remote applications, remote process tracking, and once-per-second System Monitor streams with per-viewer subscription scoping across main and pop-out windows and rolling 60-second history. See [Remote helper](remote-helper.md) for protocol messages, adapters, and metric sources.

See [Development](development.md) for build, test, and packaging commands.
