[Documentation](README.md) | [Project home](../README.md)

# Using Bartizan

## Connect and save profiles

Bartizan opens on **Connect** with its search field focused. **New Connection** returns to Connect at any time. **Home**, the Bartizan mark, opens the home page, which also shows when nothing is selected.

### Home

Without connections, Home shows **Connect**, a keyboard shortcut summary, and **New Profile** when no profiles are saved yet. With connections, Home shows a card for each connection with its status, open items, and any detached remote sessions. Open items include terminals, Files, browsers, VNC tabs, and remote applications.

Click anywhere on a card outside its controls to return to the last item viewed on that connection, or click a specific item or detached sessions badge to open it directly. A connected host with nothing open offers **New Terminal**. A closed or failed host offers **Reconnect** and shows the failure reason.

### Connect and search

Connect lists your saved profiles with each profile's name, destination, and tags, marking those that are connecting or connected. Profiles with saved tabs expand and collapse via their chevron. Click a profile or saved tab to open it, or click its Edit button to change its settings.

Search matches profile names, IDs, hosts, usernames, and tags, as well as saved tab names, IDs, types (`terminal`, `files`, `vnc`, `browser`, `application`), and built-in names (`vscode`, `t3`), such as `prod grafana` or `vnc`.

- When search has text, Enter opens the highlighted result and Up and Down move the highlight. Matching a saved tab expands its profile and selects that tab automatically.
- Tab moves from the search field through **Reload Configuration** and **New Profile** to the highlighted result.
- In the results, Up and Down move across visible profiles and expanded tabs, Right expands a collapsed profile or moves to Edit, Left collapses a profile or moves back to it, Enter opens the row, and Escape returns to search. With the cursor at the end of search text, Right and Left also expand, collapse, and move into saved tabs.
- Connect keeps your search and scroll position when you switch away or reload configuration, and selects the search text when you return so you can type immediately.

Typing an ASCII or internationalized hostname or `user@host` also offers a direct connection after matching profiles, using your configured defaults without creating a profile. A username may contain spaces or `@`; the last `@` separates username from host. Append `:port`, from 1 to 65535, for a custom port, using brackets around IPv6 addresses such as `[2001:db8::1]:222`. Unbracketed IPv6 addresses use the default port.

### Profile form

Choose **New Profile**, or a profile's Edit button, to open the connection form. Only the selected section scrolls, keeping the sidebar and action buttons visible. **Host** is required to connect, though **Save** can store a draft without a host. For a new profile, **Profile ID** sits at the end of **Connection**.

**Port**, **Scrollback**, and the SSH timeout and keepalive fields display their configured or built-in defaults as placeholders; unset fields with inherited defaults show those values. Tags appear as removable chips. For a new profile, **Save and Connect** is the primary action, with **Save** and **Connect** under **More Actions**. When editing a profile, **Save** is primary. Password, passphrase, authentication, and sign-in prompts include a reveal toggle.

### How connections and tabs open

Each profile and each direct destination gets one connection. Direct destinations match on `host`, `user`, and `port`, with omitted fields resolved to defaults. A profile and a direct connection to the same host remain separate. Each connection shares one SSH transport across all of its terminals, Files tabs, browsers, VNC tabs, and remote applications.

- Selecting a profile or direct connection that already has items open returns to its last viewed item without opening a new shell.
- Selecting an empty profile connects if needed and opens its `default_tab`, or an ordinary shell if none is set or available, such as a desktop-only `default_tab` in the browser server.
- Selecting an empty direct connection connects if needed and opens a normal shell.
- Choosing a saved tab connects the profile if needed without opening an extra shell, opens or focuses that tab, restarts a closed saved terminal or VNC tab, and reloads or retries a failed or stopped saved browser or application tab.
- A connected host with nothing open shows **Nothing Open** with **New Terminal**, plus **New Browser** on desktop.

## Arrange your workspace

Switching tabs or closing the active tab moves keyboard focus to the newly visible terminal, Files pane, VNC desktop, or browser page, or to the address field on a blank browser tab. When viewing a terminal, Files tab, VNC tab, browser, or remote application, the window title shows that item name followed by the connection name and `Bartizan`. Icon-only controls show tooltips on hover or keyboard focus; browser tab rows show the tab's URL in their tooltip.

### Menus and reordering

The connection's add menu offers **Terminal**, **Files**, **Browser**, **VNC...**, available remote applications, and the profile's saved tabs in configuration order. In the browser server, it offers **Terminal**, **Files**, and saved `terminal` and `files` tabs.

Right-clicking a connection offers **New Terminal**, **New Files**, **New Browser**, **New VNC...**, available remote applications (**T3 Code** when installed on the host, and **Visual Studio Code**), and available saved tabs. It also offers **Disconnect**, or **Cancel** while connecting and **Reconnect** when closed, along with **Remove**, **Connection Details**, and reorder commands.

- Drag navigation items to reorder connections, terminals, Files tabs, browsers, VNC tabs, or browser tabs within their group. Each row's context menu also offers **Move Up** and **Move Down**, or **Move Left** and **Move Right** in horizontal themes. Order lasts for the current app session.
- Middle-click a terminal, Files tab, VNC tab, browser tab, or remote application in navigation to close it.
- Terminal and VNC row context menus offer **Reconnect** when closed on a connected host, **Close**, and **Close Other Terminals** or **Close Other VNC Sessions**. Files and remote application row context menus offer **Close**.

### Disconnecting, reconnecting, and Connection Details

**Disconnect** ends the SSH transport, SFTP transfers, running shells, and VNC channels, and cancels active browser downloads. If the connection has active items, Bartizan asks for confirmation with **Cancel** focused by default. Cancelling a connecting session or disconnecting an idle one acts immediately.

A deliberate disconnect leaves the connection as **Disconnected**. Failed sign-in or network setup shows **Connection failed**, and unexpected drops show **Connection lost**. Browser pages stay open offline, and remote sessions running on the host continue there. Settings rejected before SSH starts report to the initiating form or action without creating a connection entry.

Use **Reconnect** to restore a closed connection without creating new tabs. Reconnecting restores SSH and browser access, reloads pages that failed while offline without resending forms, and restarts interrupted ordinary shells and saved terminals with `reconnect: restart` while keeping their scrollback. Terminals that exited cleanly or use `reconnect: manual` stay closed; reconnect them individually with **Reconnect Terminal**, the row's **Reconnect** button, or its context menu. Remove a disconnected connection to close its browsers and remove it from navigation. Closing the main window while a connection is active asks before quitting.

**Connection Details** shows connection status, duration, local and remote endpoints, SSH server banner, host key SHA-256 fingerprint, authentication method, negotiated algorithms, and active remote processes. Copy buttons let you copy the destination address and host key fingerprint.

![Connection Details with SSH endpoints, server identity, negotiated algorithms, and remote processes](images/connection-details.png)

### Pop-out windows

In the desktop app, choose **Pop Out** beside fullscreen in the title bar or from an item's context menu to detach it into its own window. Terminals, **Files**, VNC tabs, browser tabs, remote applications, **Remote Sessions**, **Transfers**, **System Monitor**, and **Connection Details** can all pop out.

Each tab has one live view. Selecting a detached tab in the main window offers **Bring to Front** and **Return to Main Window**. Closing a pop-out returns its tab to the main window; closing the tab in the main window closes the pop-out. F11 toggles fullscreen only for the active window. Closing the main window closes all pop-outs, and pop-out layouts are not saved across restarts.

File dialogs, **Leave Page?**, **Open in Another Application?**, and VNC sign-in and server verification follow the tab that opened them, including **Transfers** for a retry. Separate windows can ask independently. Returning a tab to the main window keeps its pending dialog open with your entries and selections intact.

## Work in terminals

Each terminal runs its own remote shell. Backpressure pauses fast remote output so little buffered output remains after Ctrl+C. Remote programs can set the tab and window title with OSC 0 or OSC 2:

```sh
printf '\033]2;Build & tests\007'
```

While a terminal is not connected, its status appears in the top bar as **Connecting...**, **Connection failed**, **Connection lost**, **Disconnected**, **Terminal closed**, or **Terminal failed**, and clears once connected. Closed terminals keep their size and scrollback so you can select and copy output, and show **Reconnect Terminal** while the SSH connection stays up.

When an off-screen terminal rings the bell, a bell indicator marks its row, its connection if not in view, and **List All Items** when items overflow, until you view it. On desktop, a bell while Bartizan is unfocused also requests OS window attention until you focus the window.

### Selection, clipboard, search, and links

- Drag to select text; releasing copies nonblank text to the clipboard and keeps the selection. Ctrl+Shift+C, or Cmd+C on macOS, also copies. Hold Shift while dragging or right-clicking when a remote program captures mouse events.
- Remote programs can write to the clipboard with OSC 52; clipboard reads are ignored.
- Right-click away from links for **Copy**, **Paste**, **Select All**, and **Find...**. Ctrl+Shift+V or Shift+Insert, or Cmd+V on macOS, pastes in a single request and never replays input across reconnects. Cmd+A on macOS selects the whole scrollback.
- Ctrl+Shift+F, or Cmd+F on macOS, opens **Find in Terminal**. Enter and Shift+Enter step through matches; Escape closes it.
- Ctrl+=, Ctrl+-, and Ctrl+0, with Cmd on macOS, adjust that terminal's text size without changing Settings.
- Ctrl+Shift+T opens another terminal on the current connected host; Ctrl+Shift+W closes the current terminal.
- Ctrl+click an HTTP or HTTPS link, or Cmd+click on macOS, to open it, or press Shift+F10 to open a menu of visible and recent links from the keyboard, passing the key to the remote program if there are none. On desktop, links open in the nearest browser below the terminal, or the nearest above it, creating a browser if none exists, and right-clicking a link lets you pick a destination. In the browser server, links open in an ordinary tab of your browser using your computer's network instead of SSH routing.

## Manage files and transfers

Choose **Files** in the connection's add menu, or **New Files** in its context menu, to open the local folder on the left and the remote folder on the right. The host must support SFTP; a saved Files tab can connect to an SFTP-only account.

![Files with a local release archive selected beside the remote deployment folder](images/files.png)

Double-click or press Enter on a folder to open it, or on a file to copy it into the opposite pane. Click the last breadcrumb segment to type a path. Right-click an item for **Rename**, **Move**, **Delete**, and **Properties**. Deleting a folder permanently removes its contents.

A link badge marks symbolic links to files and folders; broken links show only the link icon. Folder links sort with folders, accept drops, and open their target. **Rename**, **Move**, and **Delete** act on the link itself. Transfers fail on directly selected symbolic links and skip symbolic links inside transferred folders.

Drag selected items into the opposite pane or onto a folder, or use **Upload** and **Download** from the context menu or **File actions**. On a name conflict, choose **Keep Both**, **Skip**, or **Replace**. Replacing a remote file requires the SFTP server's atomic rename extension. **Apply to remaining conflicts** reuses that choice for compatible conflicts in that batch, including nested folders.

In desktop **Files**, Bartizan checks selected top-level destinations up front. Each batch can ask independently while copies stay in order per connection. When copying starts, Bartizan asks again if a conflict appeared or the destination metadata changed. SFTP reports modification times in whole seconds, so a same-size edit within a second can go undetected. If the conflict is gone, Bartizan copies normally. **Keep Both** chooses an available name at copy time, and Bartizan checks nested conflicts during traversal.

In the browser server, choose **Choose Local Folder** to grant folder access through the File System Access API. Available local actions depend on browser support. Because browsers do not expose Unix permissions, uploaded files default to private permissions for your SSH account; change them with **Properties > Permissions (octal)**.

### Transfers

Open **Transfers** beside **System Monitor** and **Connection Details** to track file copies and browser downloads for the connection. Its badge counts active and queued transfers, its progress ring shows combined progress or spins when total size is unknown, and its red dot clears once you view the latest failure in **Failed** unless a filter hides other failures.

![Transfers with an upload in progress, two queued files, and two completed downloads](images/transfers.png)

Each **Files** transfer row shows the local path on the left and the remote path on the right. Search by name, path, or application, filter by status, or collapse groups by clicking their headings. **Completed** includes skipped items, and **Clear Finished** removes all finished items including filtered ones. You can cancel active transfers and retry failed or cancelled **Files** transfers during the same SSH session. Cancelling a folder copy leaves already-finished files in place. New destination folders on desktop and SFTP grant full owner access and at most the source permissions for group and other; existing folders keep their permissions.

## Remote sessions

When **Remote Sessions** is enabled, Bartizan discovers running tmux, Screen, and Herdr sessions on the connected host through the Python 3.9+ remote helper. It is on by default in **Settings > General** and can be overridden per profile with `remote_sessions`. Open **Remote Sessions** in the connection's pinned pages to view and manage them.

Sessions are grouped by backend and can be filtered by name, detail, or group from **Search Sessions**. Click a session row or use its context menu to act on it:

- **Resume** attaches to a detached session in a new terminal tab.
- **Take Over** detaches other clients and attaches in a new terminal tab.
- **Go To** switches to the terminal tab where the session is already open in Bartizan.
- **Kill Session** stops the session on the remote host after confirmation.

Use **Resume All**, or **Take Over All** in the split button menu, to open all matching resumable sessions at once, and **Refresh** to trigger an immediate scan. Detached session counts also appear on connection cards on **Home**. See [Remote helper](remote-helper.md) for socket discovery paths and requirements.

## System monitor

Open **System Monitor** between **Transfers** and **Connection Details** on desktop or web to inspect a connected Linux host. Monitoring works even when **Remote Sessions** is turned off, and stops automatically when you close or leave the view.

![System Monitor with CPU, memory, swap, GPU, network, and disk activity over the last minute](images/system-monitor.png)

The dashboard displays overall and per-core CPU utilization, CPU frequency, memory, swap, uptime, 1-, 5-, and 15-minute load averages, PSI, network and disk throughput, filesystem capacity, hardware sensors, and all detected GPUs. Unavailable readings are omitted. GPU metrics vary by vendor and driver, and suspended GPUs stay listed without active sensor polling; on some drivers, reading sensors on an awake GPU can delay automatic suspension. CPU and throughput charts appear on the first reading with a dash until the second reading yields a rate. All graphs cover a 60-second window.

See [Remote helper](remote-helper.md#system-monitor) for metric sources, sampling cadence, and multi-viewer behavior.

## Use VNC through SSH

VNC is available in the desktop app only and requires no remote helper or Python on the host. Choose **VNC...** from a connection's add menu, or **New VNC...** from its context menu, enter **Hostname** and **Port** (default `localhost` and `5900`), and click **Connect**. Each VNC tab keeps its destination for its lifetime; open another tab for a different destination. You can also define saved VNC tabs with optional credentials and initial preferences in `profiles/<id>.yaml`; see [Saved tabs](configuration.md#saved-tabs).

The SSH server resolves the hostname and opens the TCP connection, so `localhost` refers to the SSH host rather than your local computer. SSH encrypts traffic to the SSH host; any hop beyond it uses the VNC server's own security.

Click the desktop to send keyboard and mouse input. VNC password prompts come from the VNC server and are separate from SSH sign-in. Interactive dialogs do not save destinations or passwords. Saved VNC tabs with `username` or `password` submit them once per attempt and prompt only for missing fields or retries.

### Display, input, and clipboard controls

- **Scale to Fit.** Default mode; scales the remote desktop to fit the view.
- **Zoom.** Renders from 10 to 500 percent. Type a percentage or step with minus, plus, Up, or Down. Turn on **Pan** to drag or scroll a zoomed desktop without sending pointer or touch events to the server; changing scaling mode turns Pan off.
- **Resize Remote.** Asks the VNC server to match the view size and scales what it returns. A view-only desktop does not resize until input returns.
- **View Only and Fullscreen Content.** **View Only** blocks keyboard and mouse input. **Fullscreen Content** hides the toolbar.
- **Send Keys.** Sends Ctrl+Alt+Del, Tab, or Esc, or latches Ctrl, Alt, or Super for subsequent input. Latched keys appear in the toolbar until toggled off, released by pressing a physical modifier key while focused, or cleared by hiding the tab, **View Only**, or **Fullscreen Content**. Ctrl+Alt+Del releases Ctrl and Alt.
- **Clipboard.** Opens a manual clipboard panel holding up to 131,072 UTF-16 code units, with **Copy** for remote-to-local and **Send** for local-to-remote transfer. Rejected local edits keep prior text; rejected remote updates clear it.
- **VNC menu.** Sets JPEG quality and compression from 0 to 9, toggles a dot cursor when the server hides its cursor, and disconnects the tab. Display choices persist across reconnects until the tab closes or the UI reloads.

When a VNC server disconnects, use **Reconnect** in the view or context menu to reconnect in the same tab. Reconnecting an interrupted SSH connection restores active VNC tabs; tabs already closed by the server stay closed until reconnected manually. Reloading the UI closes VNC channels so you can reconnect them manually. VNC file transfer is unavailable.

## Browse through SSH

Embedded browsers are available in the desktop app only. All website connections and DNS lookups pass through the connection's SSH SOCKS5 proxy, where loopback addresses reach the SSH host. If SSH drops, browsers go offline instead of falling back to a direct connection.

Each new browser starts with one empty tab. Enter an HTTP or HTTPS URL in **Address**; bare hosts default to HTTP, and prefixing `view-source:` shows page source. The address field does not run web searches. While loading, **Address** shows the target URL and **Stop** restores the previous address. Focusing **Address** suggests addresses visited during this app session, most recent first; use Up, Down, Enter, and Escape to pick or dismiss.

Tabs inside one browser share in-memory cookies and site storage; separate browsers stay isolated. Closing the last tab keeps the browser and its storage open. Closing the browser clears all of its cookies, storage, and cache. Right-click a browser row for **New Tab**, **Rename**, and **Close**.

Right-click a tab row for **Reload**, **Duplicate Tab**, **Copy Address**, **Open in External Browser** when available, **Mute Tab**, **Close Tab**, **Close Other Tabs**, **Close Tabs Below** or **Close Tabs to the Right**, and **Reopen Closed Tab**. Pages without a title use their host and path. When closing a tab whose page objects via `beforeunload` or fails its pre-close check, **Leave Page?** offers **Leave** and **Stay**. If a `beforeunload` handler stalls after native close begins, Chromium may close the tab without prompting.

Right-click any Bartizan text field for standard editing commands; in **Address**, the menu adds **Paste and Go** and **Copy Address**.

### Page tools

Tab rows show favicons and a clickable speaker icon when playing audio.

- Ctrl+F opens **Find in Page**. Enter and Shift+Enter cycle matches; Escape closes it.
- Ctrl+=, Ctrl+-, and Ctrl+0 zoom per site within that browser. Click the zoom indicator in **Address** to reset to 100%.
- Shift-click **Reload**, or press Ctrl+Shift+R, to reload without cache.
- **Page Menu** adds **Clear Site Data**, **Save as PDF...**, **Save Screenshot...** for a PNG of the visible viewport, and **Print...**. **Clear Site Data** clears cache, local storage, IndexedDB, service workers, file systems, and matching cookies for that origin while keeping session storage, then reloads.
- **Developer Tools**, or F12, docks below the page. Drag the divider to resize, or switch to **Dock Developer Tools at Right** in **Page Menu**. Requests from developer tools also route through SSH.

Website permission requests such as camera, microphone, and geolocation are denied, except fullscreen, pointer and keyboard lock, and clipboard writes while visible in the focused window. Built-in Visual Studio Code and T3 Code tabs may also read the clipboard; saved URL application tabs may not. Crashed or unresponsive pages outside built-in applications show **Couldn't Load Page** with **Retry**.

### Links and popups

Right-click a link in a page or terminal to open it in a new browser or another browser on the same connection. On a page, **Open Link in New Tab**, Ctrl+click, or middle-click opens it behind the current tab, and **Copy Link** copies the URL. **Open in External Browser** opens the URL in your system browser outside SSH routing. It is available on macOS through Launch Services and on Linux when `xdg-open` is on `PATH`.

When a page activates a `mailto:`, `tel:`, or `sms:` link, **Open in Another Application?** prompts before handing it to your system handler via Launch Services on macOS or `xdg-open` on Linux. `mailto:` links keep only recipients, subject, and body, rejecting malformed recipient syntax. Only the active tab in a focused window can prompt, one question at a time per window. Other schemes such as `file:` are ignored.

Page context menus adapt to images, editable fields, and selections, and otherwise offer navigation, address copy, external browser open, PDF, print, and **View Page Source** on ordinary pages. Every page context menu ends with **Inspect Element**.

Page popups open as tabs in the same browser so sign-in flows keep their opener, limited to one automatic popup per second per page. Popups from Visual Studio Code and T3 Code open in an ordinary browser on the same connection.

### Certificates, sign-in, and downloads

Untrusted, expired, or hostname-mismatched HTTPS certificates show a warning with fingerprint, issuer, and validity dates. **Proceed** grants a temporary exception for that specific certificate and error on that origin until the browser closes or SSH ends. If a subresource or frame on another origin hits a certificate error, a notice banner offers **Review** and **Dismiss**.

HTTP Basic and Digest challenges open a sign-in dialog. Downloads, screenshots, and PDFs open a save picker starting at home where you choose a **Local** or remote folder, then run in the background. **Transfers** lists browser and application downloads alongside SFTP transfers, with **Show in Folder** opening the destination in **Files**. Disconnecting or closing the browser cancels active downloads while keeping history until cleared.

Cancelling a sign-in, certificate warning, save dialog, or external-app prompt, or dismissing a certificate notice, suppresses further prompts and popups from that tab until you interact with the page or navigate.

## Remote applications

Remote applications are available in the desktop app. Visual Studio Code and T3 Code require a Linux or macOS remote host with Python 3.9 or later and relaunch automatically on SSH reconnect unless their previous launch was cancelled.

- **Visual Studio Code.** Choose **Visual Studio Code** from a connected host's add menu. Bartizan checks Microsoft's stable release for Linux x64, ARM64, and ARMhf, plus macOS Intel and Apple Silicon. Linux builds require glibc, and ARMhf also requires libatomic. Bartizan downloads and verifies the SHA-256 archive into the remote cache when needed, falling back to the newest cached release if the update check fails, and prompts for the server license notice unless that notice hash was already accepted. Once accepted, Bartizan starts the server on a loopback port and opens it in a dedicated in-memory browser session. Settings and extensions persist on the remote host across tabs. Closing the tab stops its remote server.
- **T3 Code.** Appears in the add menu when the remote login shell finds `t3` or `~/.local/bin/t3` is executable. Bartizan reuses an already-running T3 Code server for the remote account under `$T3CODE_HOME` or `~/.t3`, or starts one on a loopback port shared by the connection's T3 Code tabs and stops it when the last tab closes or SSH ends. Each tab signs in with its own single-use pairing link.
- **Saved application tabs.** Define `type: application` in `profiles/<id>.yaml` with `builtin: vscode`, `builtin: t3`, or a `url`. Saved URL tabs open directly in a dedicated single-tab embedded browser with no address bar, require no remote helper or Python on the host, and reload on SSH reconnect only if a page load failed while offline, like ordinary browser tabs. See [Saved tabs](configuration.md#saved-tabs).

## Shortcuts

Pages receive find, reload, print, zoom, back, and forward shortcuts first; Bartizan handles them only when the page does not consume them. Ctrl+L, Ctrl+Shift+N, F11, connection item shortcuts, browser tab shortcuts, developer tools shortcuts, and Ctrl+, always go to Bartizan. Visual Studio Code, T3 Code, and saved URL application tabs keep every shortcut except Ctrl+Shift+N and F11 while focused.

On macOS, substitute Cmd for Ctrl unless noted below. Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+Page Down, Ctrl+Page Up, Ctrl+Alt+1-9 (Control+Option+1-9), and terminal Ctrl+Shift+T and Ctrl+Shift+W always use Control; terminal Ctrl+Shift+C and Ctrl+Shift+F also work with Control. In the browser server (`bartizan serve`), host browsers typically reserve Ctrl+Tab, Ctrl+Page Up/Down, Ctrl+W, Ctrl+Shift+N/T/W, and zoom keys; Ctrl+Alt+1-9, Ctrl+Shift+F, and Ctrl+, reach Bartizan when not intercepted by the OS or browser.

| Keys | Where | Action |
| --- | --- | --- |
| Ctrl+Shift+N | Main window | Open Connect |
| Ctrl+, (Cmd+, on macOS) | Main window | Open Settings |
| F11 | Main or pop-out window | Toggle content-only fullscreen for that window |
| Ctrl+Tab or Ctrl+Page Down | Connection (desktop) | Next item in navigation order (terminals, Files, VNC, applications, browser tabs) |
| Ctrl+Shift+Tab or Ctrl+Page Up | Connection (desktop) | Previous item in the current connection |
| Ctrl+Alt+1-9 | Connection | Jump to the 1st through 9th item of the current connection |
| Ctrl+L | Browser | Focus Address |
| Ctrl+T | Browser | New tab |
| Ctrl+W | Browser | Close tab |
| Ctrl+Shift+T | Browser | Reopen most recently closed tab |
| Alt+Left (Cmd+[ on macOS) | Browser | Back |
| Alt+Right (Cmd+] on macOS) | Browser | Forward |
| Ctrl+F | Browser | Find in page |
| Ctrl+R or F5 | Browser | Reload |
| Ctrl+Shift+R, Ctrl+F5, or Shift+F5 | Browser | Reload without cache |
| Ctrl+= (or Ctrl+Plus), Ctrl+-, Ctrl+0 | Browser | Zoom in, zoom out, reset zoom |
| Ctrl+P | Browser | Print |
| F12 or Ctrl+Shift+I (F12 or Cmd+Option+I on macOS) | Browser | Toggle developer tools |
| Shift+F10 | Navigation item | Open context menu |
| Shift+F10 | Terminal with links | Open link menu |
| Up, Down, Home, End, or a letter | Menu | Move selection |
| Enter or Space | Menu | Activate item or open submenu |
| Right, Left | Menu | Open or close submenu |
| Escape | Menu | Close menu or submenu |
| Enter, Space, Up, Down, Home, End, or typing | Select | Open option list |
| Up, Down, Home, End, Page Up, Page Down, or typing | Select list | Move highlight |
| Enter, Space, Alt+Up, or Alt+Down | Select list | Choose option or close |
| Escape or Tab | Select list | Close unchanged |
| Ctrl+Shift+T | Terminal or empty connected view | New terminal on the current connection |
| Ctrl+Shift+W | Terminal | Close current terminal |
| Ctrl+Shift+C (Cmd+C on macOS) | Terminal | Copy selected text |
| Ctrl+Shift+V or Shift+Insert (Cmd+V on macOS) | Terminal | Paste |
| Cmd+A on macOS | Terminal | Select all scrollback |
| Ctrl+Shift+F (Cmd+F on macOS) | Terminal | Find in terminal scrollback |
| Ctrl+= (or Ctrl+Plus), Ctrl+-, Ctrl+0 | Terminal | Increase, decrease, or reset terminal text size |

Content-only fullscreen, entered via F11 or **Fullscreen Content**, exits automatically if the current connection closes, the selected shell stops, or you close the last open item on that connection. Background disconnects leave the active view alone, and **Fullscreen Window** remains fullscreen.

## Appearance and errors

Open **Settings** with Ctrl+, on Linux, or Cmd+, and **Bartizan > Settings...** on macOS. Settings apply immediately and save to `settings.yaml`.

- **Appearance.** Sets **Color Mode** (System, Light, or Dark), **Theme**, and interface **Font**. Interface font is hidden in Console, which uses the terminal font throughout.
- **Terminal.** Sets **Color Mode** (Match App, Light, or Dark, affecting only terminals), **Font**, **Font Size**, **Scrollback**, **Ligatures**, and **WebGL Rendering**. Terminal ligatures require **WebGL Rendering**; DOM rendering draws characters separately. Per-connection overrides take priority over global settings.
- **General.** Sets **Always Show Focus Outlines** and **Remote Sessions**. Focus outlines show during keyboard navigation and hide on pointer clicks unless **Always Show Focus Outlines** is enabled.

Inter and JetBrains Mono are bundled; **System Default** uses the OS font. Font menus render each font in its own typeface.

| Theme | Layout |
| --- | --- |
| Rail (default) | Narrow connection strip beside a collapsible panel listing the current connection's items |
| Tabs | Connection pills in the title bar over a horizontal tab strip |
| Console | Full-width view over two text lines for items, connections, and status |

In Rail, **Collapse Sidebar** narrows the panel to icon-only rows with tooltips while keeping context menus available; **Expand Sidebar** restores labels and buttons. In Tabs and Console, **List All Items** appears when items overflow. On **Home**, Rail hides its panel, Tabs hides its tab strip, and Console hides its items line.

A connection's status dot indicates SSH failure, and an alert icon marks independent issues on that connection. **Errors** counts current problems on its badge and records error history. Reconnecting, disconnecting, or removing a connection clears its current SSH error while preserving history. New failures also appear as brief notifications. If a configuration file fails to load, fix it and choose **Reload Configuration** in Connect; see [Configuration](configuration.md).
