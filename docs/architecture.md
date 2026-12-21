[Documentation](README.md) · [Project home](../README.md)

# Architecture

Bartizan has one Electron application window containing a React interface around an xterm terminal, a VNC canvas, or a native browser view. The shared backend owns connections, PTYs, credentials, and configuration writes. Electron adds embedded browser sessions and VNC; a standalone Node server serves the terminal UI in an ordinary browser.

## Source Map

| Location | Responsibility |
| --- | --- |
| [`src/backend/app.ts`](../src/backend/app.ts) | Shared operations, validation, configuration, SSH lifecycle, and state publication |
| [`src/transport.ts`](../src/transport.ts), [`src/client.ts`](../src/client.ts) | Request/response envelopes, transport interface, and typed client API |
| [`src/main/main.ts`](../src/main/main.ts) | Electron startup, window lifecycle, trusted IPC, and platform operations |
| [`src/web/`](../src/web/) | HTTP assets, WebSocket transport, and server CLI |
| [`src/renderer/web-api.ts`](../src/renderer/web-api.ts) | Browser transport, clipboard, menus, and external links |
| [`src/main/sessions.ts`](../src/main/sessions.ts) | Connection registry and terminal request routing |
| [`src/main/connection.ts`](../src/main/connection.ts) | Persistent connection controller, effective configuration, helper, and remote sessions |
| [`src/main/ssh-connection.ts`](../src/main/ssh-connection.ts), [`src/main/terminal.ts`](../src/main/terminal.ts) | One SSH transport attempt and one terminal tab |
| [`src/main/vnc.ts`](../src/main/vnc.ts) | One VNC tab and its pipe-based SSH TCP channel |
| [`src/main/application-session.ts`](../src/main/application-session.ts) | One remote application launch and its browser session |
| [`src/main/browser.ts`](../src/main/browser.ts) | Browser-session collection belonging to one connection |
| [`src/main/browser-session.ts`](../src/main/browser-session.ts) | One browser partition, relay, downloads, and authentication |
| [`src/main/browser-tab.ts`](../src/main/browser-tab.ts) | One browser tab, its page view, tools, and favicon |
| [`src/main/browser-window.ts`](../src/main/browser-window.ts) | Window presentation and direct routing indexes |
| [`src/main/overlays.ts`](../src/main/overlays.ts) | Views for interface drawn above pages |
| [`src/main/menus.ts`](../src/main/menus.ts) | Menus the main process builds and the application draws |
| [`src/main/certificates.ts`](../src/main/certificates.ts) | TLS warnings and temporary certificate approvals |
| [`src/main/askpass.ts`](../src/main/askpass.ts) | OpenSSH authentication prompts and configured credentials |
| [`src/core/`](../src/core/) | Configuration schemas, profile persistence, SSH arguments, and TCP relay |
| [`src/renderer/`](../src/renderer/) | React UI, selection, ordering, and terminal rendering |
| [`src/themes/`](../src/themes/) | What both processes know of each theme |
| [`src/renderer/themes/`](../src/renderer/themes/) | Each theme's layout, styles, terminal colours, and preview |
| [`src/shared.ts`](../src/shared.ts) | Shared state, events, and preload API types |

## State and Process Boundaries

The application renderer is sandboxed and context-isolated with Node integration disabled. Its [preload](../src/main/preload.ts) exposes a fixed API through `contextBridge`. The main process accepts IPC only from the application window's main frame at its bundled page URL, then validates request arguments.

The standalone [web server](../src/web/server.ts) serves bundled renderer static assets with `serve-static` and serves the root HTML directly with a web-specific Content Security Policy (`connect-src 'self' ws: wss:`), distinct from the desktop bundle's `connect-src 'none'` policy.

Both transports carry requests with an ID, method, and argument array. Responses carry the matching ID and either a result or an error; events carry state snapshots or incremental updates. IPC validates the caller before dispatch; WebSocket validates its origin and request envelope before reaching the same handlers. The shared client maps the public API onto either transport. Terminal input uses the same request path. Large input goes in ordered, bounded chunks to the same PTY on the same client connection. Errors for interrupted terminal input are page-local and appear only on the page that sent the input rather than in the shared backend error log. Fire-and-forget terminal resize and output acknowledgement calls use the same path.

Terminal output has flow control. The backend counts, for each attached client, the output of each terminal it has sent but the client has not acknowledged. A client is the Electron window's page, counted afresh each time it loads and left out from the moment a new page replaces it until that page has loaded, and after its process has gone, or a web page, counted afresh each time its socket connects. The renderer acknowledges output in batches once xterm has parsed it, which it does for terminals not on show too, and acknowledges output it drops. A terminal's PTY pauses while every attached client is more than 256K characters behind on it, and resumes once one is within 64K, so output keeps pace with the fastest client and a slower one never holds the others back. A paused PTY reads on once its child exits, since node-pty discards unread output shortly afterwards. The web server disconnects a client more than 8M characters behind on output it has not processed, or with more than 8 MB still to be sent. The Electron window keeps its page's timers running while hidden. A browser runs a hidden page's timers rarely, so such a page acknowledges output as it arrives while at most 4M characters of a terminal's output awaits parsing. The web server pings each socket every 30 seconds and drops one that has not answered the previous ping. The page drops output for a terminal while more than 32M characters of it await parsing. When a web client reconnects, it sizes the terminal on show again, and each other terminal when next shown, so full-screen programs redraw. Output after dropped output, or after a web client reconnects, starts with a cancel character, so an escape sequence cut short does not swallow later output.

The web client reconnects a lost socket, waiting longer between attempts up to ten seconds. It names itself with a random identifier for the life of the page, so the backend keeps its profile draft for ten minutes after its last socket closes. The server sends it a fresh snapshot; terminals keep what they show and continue with live output, without replaying what was missed.

`window.bartizan.capabilities()` returns the running backend's capabilities, also included in state snapshots. `vnc` controls desktop VNC actions; `embeddedBrowser` controls browser-session actions; `nativeFilePicker` controls native file-picker buttons; `externalBrowser` says whether links can open in the system browser. Electron provides VNC, embedded browsers, and native file pickers, plus external links where it finds a way to open them; the web server provides none. Unsupported backend operations reject even if a caller bypasses the UI.

Web clients share one backend, while each client's profile form has its own draft. The backend serializes connection/configuration mutations. Shutdown rejects queued mutations, waits for the active one, and closes platform resources and SSH sessions.

The backend publishes state snapshots and separate terminal data events. Tab icons, find results, and the address of a hovered link also arrive as events of their own. The renderer's [store](../src/renderer/store.ts) handles selection and navigation order, and notifies React through `useSyncExternalStore`. Navigation order is stored in `sessionStorage`, and each connection's order goes to the main process, which opens links in the browser session nearest the terminal or application they came from. Terminal titles are renderer state.

Browser tabs use sandboxed `WebContentsView` instances without a preload or Node integration. The renderer reports the browser area's bounds to the main process, which positions the selected native view. Dialogs open in the modal overlay, above the page. The main process's questions, whether to leave a page or to open a link in another application, are such dialogs. The main process sends each to the renderer with an ID and waits for its answer. For tab close, the main process offers **Leave** and **Stay** when the page objects to closing or fails the pre-close readiness check. If a page's `beforeunload` handler stalls after native close starts, Chromium can close the page itself without prompting. Once a tab is committed to closing, the main process closes its developer tools before Electron destroys the page. Choosing **Stay** keeps the same developer tools open. A question about a tab that closes is withdrawn, and one the renderer's page has gone or reloaded before answering, or whose window has closed, goes unanswered, which leaves the page open and the link unopened.

Interface that floats over a page, such as the downloads list and a hovered link's address, is drawn in an overlay: a transparent `WebContentsView` above the page views. The renderer opens each overlay as a fresh blank child window, identifying it in the window features. The [main process](../src/main/overlays.ts) makes that window a view inside the application window and denies every other `window.open`. The child shares the renderer's process, so the [renderer](../src/renderer/overlay.tsx) copies its styles into the overlay's document and renders into it through a React portal. An overlay has no preload and cannot navigate. A floating overlay is sized to its content, so the page around it keeps receiving input, and its top left corner stays fixed while it resizes, because a view that moves as it resizes shows one frame out of place. The modal overlay holds dialogs over a backdrop and takes the keyboard. It starts below the title bar so the user can still drag the window and use its controls. The application draws the same backdrop across the title bar.

Menus, including a page's context menu, and the option lists of [selects](../src/renderer/select.tsx) are the application's own, drawn by a [popup](../src/renderer/popup.tsx) in the popup overlay, above the pages and dialogs, which takes the keyboard while one is open. While one is open the overlay covers the window below the title bar, and any dialog, so a press beside it closes it and reaches nothing below, as with a native menu. The overlay keeps its place as a submenu opens to either side, because a view that moves shows its last frame out of place: a submenu stays within what the overlay covers, and scrolls where it is taller. A press in the title bar closes it too: the application page sees its own presses, and the main process reports those in other views. The main process builds the menus of pages, text fields, and terminal links and keeps their actions; the renderer draws them at the point where they opened, a page's offset by its view, and reports the item chosen by the menu's ID, so only an item of the open menu runs. Before an item runs, the keyboard returns to the contents the menu opened for, so editing commands act on the field and selection it left. A question such as **Leave Page?** closes any open popup, so the question has the keyboard. The web client draws the same menus in its page, inside the dialog on top where one is open.

Tooltips are popups as well, drawn in the tooltip overlay above the popup overlay, which the main process never gives the keyboard; in the web client, in a layer of the page that lets the pointer through. A control gives its tooltip in a `data-tooltip` attribute, which the [renderer](../src/renderer/tooltip.tsx) watches for in its page and every overlay. A view above a page takes the pointer wherever it lies, so a tooltip keeps a gap from its control and goes as the pointer reaches it, whether it showed for the pointer or for keyboard focus. Focus counts only when a key moved it, not when the page moves it by itself or a popup that a key closed returns it to the control it opened from.

## Themes

A theme is a layout of the window, chosen in settings. Its [manifest](../src/themes/index.ts) holds what both processes need: its name, the way its lists run, where error notifications go, and the height and colours of the native window controls, which the main process applies to the title bar overlay. In the renderer a [theme](../src/renderer/themes/index.tsx) adds a component that draws the window around the selected view, terminal colours for both appearances and a preview for Settings. It can also move error notifications from where its manifest puts them while its layout leaves no room there, as Rail does beside its thin panel.

The theme's elements and the view are children of the application root. The document root's `data-theme` attribute names the theme; `data-appearance` selects its light or dark colors in both Electron and web clients. The base stylesheet supplies shared component styles. Each theme uses a `:root[data-theme]` selector to set its design tokens and grid and customize those shared components. The views stay mounted when the theme changes. Navigation, ordering, renaming, and the commands of connections, terminals, browser sessions, and tabs are [shared](../src/renderer/nav.tsx) by every theme, which arranges them with its styles; a theme brings components of its own only for what it shows differently.

Themes can place notifications in a fixed corner of the application page. Otherwise notifications appear at the bottom left on Home, Connect, and Remote Sessions, at the bottom right during a terminal search, and at the top right elsewhere. Electron uses a native overlay for the top right. The other placements and all web notifications stay in the page.

## SSH Transport

A connection controller lives until its connection entry is removed or the application shuts down. Disconnecting stops its transport, helper, and terminal processes, ends application launches, and takes browser sessions offline. Terminal records, browser tabs, and browser storage remain owned by that controller across reconnects. Each browser session and terminal tab owns its cleanup; a browser tab owns its native page and developer-tools views. Routing indexes point to these owners without assembling or searching application-wide resource lists.

Each connection starts one OpenSSH master with `-M -N` and a private control socket. The master opens a SOCKS forward on a loopback port. Bartizan waits for the control socket to appear before probing, and a successful `ssh -O check` marks the connection ready. Until then the master's error output, such as banners and authentication failures, appears in the terminal opened with the connection, or another live terminal when that one has closed. After that it is kept only for the error reported when the master fails, and a deliberate disconnect records no exit code.

Each terminal runs another `ssh` process in a `node-pty` pseudo-terminal and uses the master's control socket. `ControlMaster=no` and `ProxyCommand=/bin/false` prevent that terminal from silently opening an independent transport when the master is missing.

[SSH argument generation](../src/core/ssh.ts) uses `-F none`, explicit authentication settings and Bartizan's own trust store. Authentication prompts go through an askpass helper to a private Unix socket. The broker supplies a configured credential once for each recognized password/passphrase kind and sends remaining prompts to the UI.

Pinned connections use an OpenSSH `KnownHostsCommand` helper. The backend runs stock `ssh-keygen` asynchronously, one key at a time, to fingerprint configured plain public keys into SHA-256 pins alongside any configured SHA-256 fingerprints. It excludes key comments and shares pending checks and successful fingerprints for the same key material across profiles and reloads. The helper rejects host certificates and matches OpenSSH's offered SHA-256 fingerprint against those pins. The backend queries `ssh -Q key-plain` lazily and asynchronously and reuses that list when matching.

## VNC transport

Each VNC tab owns a fixed hostname and port, an ID, and a current attempt token. Its controller opens `ssh -W` through the connection's existing master, with pipes rather than a PTY. The SSH server resolves the destination. This channel uses neither the remote helper nor the browser SOCKS relay, and cannot fall back to a separate SSH connection.

The bundled noVNC client renders into a canvas and handles RFB authentication and input. Dedicated binary IPC reads and writes carry its bytes between the trusted application renderer and the SSH process. Each read returns at most 64 KiB; the controller bounds outstanding input at 1 MiB. Attempt tokens reject operations from a replaced session. A connected backend state means the channel process has started; the renderer tracks RFB readiness separately.

The renderer applies each tab's display and input controls to every attempt of that tab. noVNC has no zoom setting, so a zoomed desktop's element takes the zoomed size of the remote desktop and noVNC scales the desktop to fit it, which keeps its pointer mapping. Only the desktop in view has remote resizing enabled, because a hidden one measures 0 by 0. noVNC drops resize requests while a desktop is view-only, so remote resizing is enabled again as input returns, which asks for the view's size.

The controller drains buffered output before publishing EOF, including authentication failure bytes. It checks the SSH master when a channel exits because OpenSSH can report exit code zero after either server EOF or master loss. Interrupted channels resume when SSH reconnects; server-closed channels wait for manual reconnect. Reconnect keeps the tab ID and destination and assigns a fresh attempt token. Closing a tab, reloading the application renderer or quitting stops its channel. Renderer reload leaves the tab available for manual reconnect.

VNC credentials remain in memory for their current authentication attempt. The web backend rejects VNC operations and exposes `vnc: false`.

## Browser Routing and Storage

Each browser session owns an in-memory Electron partition and a [TCP relay](../src/core/relay.ts). The partition uses that relay as a fixed SOCKS5 proxy, including loopback destinations. The relay forwards to the connection's SSH SOCKS port. Tabs in the session share the partition; other sessions receive separate partitions.

Disconnecting removes the relay target, destroys its sockets, and enables offline network emulation. Reconnecting points the relay at the new SSH SOCKS port, restores network access, and reloads each tab whose page failed to load for want of the route. Non-proxied WebRTC UDP is disabled. Browser permission handlers deny website permission requests, apart from fullscreen, pointer and keyboard lock, and clipboard writes, and clipboard reads for application sessions, all for the page on show in the focused window.

A page's popup is created by Chromium and adopted as a tab of the page's session, so it keeps its opener. An application's session holds one tab, so its popups open in an ordinary session of the connection instead; a blank one is kept out of sight until its opener sends it to an address, which the ordinary session opens.

Browser shortcuts come in two kinds. The application takes its own, such as the address field's and those that manage tabs, from a page's input before the page sees the key. The rest, such as find, reload, back, and forward, are accelerators of a hidden application menu, which receive a key only after the page, or the application's own page, has left it alone. An application's page keeps both kinds.

The main process fetches candidate favicons in order through the tab's session so requests take the same route as the page. It decodes them with Chromium within the size limit and passes the icon to the renderer as a data URL. The renderer never loads a remote image. A tab's developer tools open in a second view docked beside the page. That view uses the tab's session too, so requests the tools make also pass through SSH.

Closing a session cancels downloads and authentication prompts, closes its views and relay, and clears authentication, storage, and cache data. Certificate approvals belong to the live session and are also cleared when the connection ends.

## Configuration Writes

At startup, Bartizan creates `config.toml` with only `version = 3` when the file is absent.

[Configuration parsing](../src/core/config.ts) reads `config.toml`, which requires only `version = 3`, along with optional `settings.toml`, `defaults.toml`, and `profiles/<id>.toml` files from the configuration directory, using `smol-toml` and Zod for per-item validation and recovery. App settings sit at the top level of `settings.toml` with no `version` key. The backend checks OpenSSH option groups asynchronously, one at a time, and reuses results across profiles and reloads. If a group fails, it checks each option on its own so valid ones still apply. Successful settings saves, profile saves, and configuration reloads publish a configuration event. Each connection controller subscribes and resolves built-ins, shared defaults, its profile, and explicit connection overrides. Global terminal preferences fill unspecified terminal settings. Discovery changes go to the helper immediately, and SSH transport settings apply on the next connection. Controllers remain subscribed while disconnected and unsubscribe on disposal. Relative file paths resolve against the configuration root directory, including paths inside `profiles/<id>.toml`.

[Profile persistence](../src/core/profiles.ts) writes the whole target file from its validated fields and drops comments, formatting, and ignored values in that file. Saving app settings writes only `settings.toml` with no `version` key and creates it on first save. Saving a profile writes only `profiles/<id>.toml` and creates `profiles/` on first save. A profile draft records that profile file's contents and resolved target. Bartizan checks that both still match before it replaces an existing file atomically. It preserves symlinks and file permissions. Changes to other files do not invalidate an open draft.

Literal passwords and passphrases are redacted from state sent to the renderer. Credential files are read by the main process when needed for a prompt.

## Terminal Rendering and Shutdown

[Terminals](../src/renderer/terminals.tsx) use xterm with font loading, a fit addon, web links, and a ligature joiner. A font worker uses Fontkit to read fixed-pitch metadata. Pointer and keyboard actions share the xterm web-link provider. Each terminal keeps its own xterm buffer and processes incoming output while hidden. Only the visible terminal draws. WebGL rendering is enabled globally by default and profiles inherit it unless overridden. Without it terminals use DOM rendering without terminal ligatures; global changes apply to open terminals that inherit the setting. Terminals with WebGL enabled share one [renderer](../src/renderer/webgl.ts) and context per page. Its canvases move to the selected terminal, and the renderer can stay idle while another view is open. WebGL initialization failure or unrecoverable context loss falls back to DOM rendering. Context loss adds a current error for the affected terminal until WebGL recovers or the terminal closes. An initialization failure instead adds one app-wide current error for the page. Graphics errors and interrupted terminal input errors belong to the page displaying the terminals and appear alongside backend errors in the Errors panel.

Closing the application window stops SSH sessions, closes the askpass broker, and shuts down browser sessions. The application waits up to five seconds for that before it exits, so SSH processes end and their temporary directories are removed. While a connection is connecting or connected, the main process holds the window open, brings it into view, and has the renderer ask the user to confirm quitting. Quitting the application closes it without asking, as does closing it while the renderer has crashed, or closing it again once the renderer has left the question unacknowledged for two seconds. A second launch focuses the existing instance. The test rig selects a separate application data directory to run independently.

See [Development](development.md) for the build, test, and package commands.
