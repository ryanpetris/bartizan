[Documentation](README.md) · [Project home](../README.md)

# Using Bartizan

## Connect and Save Profiles

Bartizan opens on the **Connect** page with its search field focused, whether you have saved profiles or none yet. **New Connection** on the rail returns to Connect at any time, and **Home**, the Bartizan mark at the top of the rail, opens the home page, which also appears whenever nothing is selected. Both pages stand on their own, without the panel or tabs of a connection.

Home offers **Connect**, and also **New Profile** when you have no connections or saved profiles. Without connections, it shows a keyboard shortcut reference. With connections, it shows a card for each connection with its status, open items (terminals, browsers, VNC tabs, and remote applications), and any detached remote sessions. Click anywhere on a connection card outside its own controls to switch to that connection, returning to the last item viewed on it when available. Click a terminal, specific browser tab, VNC tab, remote application, or detached sessions entry to open it directly. A connected connection with nothing open offers **New Terminal**, and a closed or failed one offers **Reconnect**, showing the error when it failed.

Connect lists your saved profiles with each profile's name, destination, and tags, marking those that are connecting or connected. Each result wraps to show all of a profile's tags. Profiles with saved tabs are collapsible: click a profile's chevron to show or hide its saved tabs. Click a profile or saved tab to open it, or use a profile's Edit button to change its settings. When no profiles are saved, Connect shows **No Profiles** with a **New Profile** button. **New Profile** opens the connection form to enter a host, port, and authentication settings.

Choose a section in the sidebar. Only its panel scrolls, keeping the sidebar and action buttons in view. **Host** comes first and is required to connect. **Save** can store an incomplete profile without a host. For a new profile, **Profile ID** appears at the end of the Connection section. **Port**, **Scrollback**, and the SSH timeout and keepalive fields show their configured or built-in default as a placeholder, and unset fields with a configured default or global setting show that inherited value. Profile tags appear as removable chips in **Tags**. For a new profile, **Save and Connect** is the primary action, while **More Actions** offers **Save** to store the profile and **Connect** to connect without saving. When editing a profile, **Save** is the primary action. Password, passphrase, authentication, and sign-in prompts let you reveal or hide what you type.

Connect's search matches across profile names, IDs, hosts, usernames, and tags, as well as saved tab names, IDs, types (`terminal`, `files`, `vnc`, `browser`, `application`), and built-in names (`vscode`, `t3`), such as `prod grafana` or `vnc`. Once the search has text, its first result is highlighted and Enter opens it; Up and Down move the highlight from one result to the next. When a search matches a saved tab, Connect expands that profile automatically and selects the first matching tab so Enter opens it directly. Tab moves from the search through **Reload Configuration** and **New Profile** to the highlighted result, which is the only Tab stop in the results. In the results, Up and Down move through visible profiles and expanded tabs, Right expands a collapsed profile or moves to its Edit button, Left collapses an expanded profile or moves back to its profile from Edit or a saved tab, Enter opens the selected row, and Escape returns to the search. When the cursor is at the end of the search text, Right and Left also expand or collapse the highlighted profile and move between it and its saved tabs. An ASCII or internationalized hostname or `user@host` also offers a direct connection, listed after the profiles, using your configured defaults. A username may contain spaces or `@`, and the last `@` separates it from the destination. Direct connections do not create profiles. Append `:port` to specify a port, such as `host:222` or `user@host:222`. IPv6 addresses with a port require brackets, such as `[2001:db8::1]:222`. Unbracketed IPv6 addresses use the configured default port. Ports must be integers from 1 to 65535. Connect keeps your search and scroll position when you leave and return or reload configuration. When you return to the search field, Connect selects the text so you can type a new search. Click again to place the cursor or drag to select part of the text. Editing the search returns to the first results.

A connection with no terminals, file managers, browsers, or VNC tabs open shows **Nothing Open**. While it is connected, you can choose **New Terminal** there, or **New Browser** where embedded browsers are available, or use the connection's add menu.

Each profile has one connection, and so does each destination chosen from Connect's search, which matches an existing direct connection with the same host, username, and port, counting omitted ones as their defaults. Selecting a profile or direct connection that already has items open, including non-terminal tabs, returns to its last selected item, just like selecting it in navigation, without opening an extra shell. Selecting an empty profile connects if needed and opens its `default_tab`, or a normal shell when none is set or available, including when a desktop-only `default_tab` is opened from the browser server. Selecting an empty direct connection connects if needed and opens a normal shell. Choosing a saved tab connects the profile if needed without opening another shell, opens only that tab or focuses its existing instance, and restarts a closed saved terminal or VNC tab. If an existing saved browser or application tab failed to load or stopped, choosing it reloads or retries it. Reconnecting a disconnected connection alone creates no new tabs, and **New Terminal** always opens an ordinary shell. A profile and a direct connection to the same host stay separate. Each connection shares one SSH transport across its terminals, files, browsers, and VNC tabs.

## Arrange Your Workspace

When you switch tabs or close a tab and another takes its place, keyboard focus moves to the terminal, remote desktop, or browser page. A blank browser tab focuses the address field.

The connection's add menu offers **Terminal**, **Files**, **Browser**, **VNC…**, and available remote applications, followed by the profile's saved tabs in configuration order. In the browser server, it offers **Terminal**, **Files**, and the profile's saved `terminal` and `files` tabs. Right-clicking a connection offers **New Terminal**, **New Files**, **New Browser**, **New VNC…**, **T3 Code**, **Visual Studio Code**, and the profile's available saved tabs, along with **Disconnect**, **Cancel** while connecting, or **Reconnect** when closed, plus **Remove**, **Connection Details**, and reorder commands. Drag navigation items to reorder connections, terminals, browsers, VNC tabs, or browser tabs within their group; every reorderable row's context menu also offers **Move Up** and **Move Down** (or **Move Left** and **Move Right** where lists run across the window). Navigation order lasts for the current app session. When viewing a terminal, VNC tab, browser, or remote application, the window title lists that item first followed by its connection name (`item · connection — Bartizan`). A control shown by its icon alone shows a tooltip once the pointer or keyboard focus rests on it. Where a browser's tab row shows the tab's title, its tooltip is the tab's address.

A terminal row's context menu offers **Reconnect** when its shell has closed and the connection is connected, **Close**, and **Close Other Terminals**, which closes only the other terminals on the same connection. A VNC row's context menu offers **Reconnect** when the session has closed and the connection is connected, **Close**, and **Close Other VNC Sessions**, which closes only the other VNC sessions on the same connection. A remote application row's context menu offers **Close**. Middle-click a terminal, VNC tab, browser tab, or remote application in navigation to close it.

**Disconnect** ends the SSH transport, SFTP transfers, running shells, and VNC channels, and cancels running browser downloads. When a connected connection has active items, Bartizan asks **Disconnect from `<connection name>`?** with **Cancel** focused by default and **Disconnect** to confirm; cancelling a connecting connection, or disconnecting a connected connection with nothing active open, acts immediately. A deliberate disconnect leaves the connection in the list as **Disconnected**. When SSH cannot connect it shows **Connection failed**, and when an established connection drops unexpectedly it shows **Connection lost**. Browser pages stay open offline, and remote sessions running on the host continue there. Settings rejected before SSH starts are reported to the initiating form or action and do not keep a new connection. Use **Reconnect** beside **Remove**, or in the title bar when Rail is collapsed, to reconnect a disconnected connection. **Reconnect** creates no new tabs. It restores the transport and browser access, reloads each page that failed while the connection was down without resending a form, and starts a fresh shell in each interrupted terminal configured to restart (ordinary shells and saved terminals with `reconnect: restart`), keeping its scrollback. A terminal whose shell exited, or a saved terminal with `reconnect: manual`, stays closed, and one whose shell channel is refused or cannot open fails without failing the connection. Either keeps its scrollback, and while the connection is connected, **Reconnect Terminal** beside its status, **Reconnect** in the terminal's context menu, or the reconnect button on an unselected row starts a fresh shell. Remove a disconnected connection to close its browsers and remove its navigation entry. Closing the main window while a connection is active asks before quitting.

**Connection Details** shows the connection state, duration, network endpoints, SSH server, sign-in method, negotiated algorithms, and remote processes. You can copy the destination address and the SHA-256 fingerprint of the server host key.

![Connection Details with SSH endpoints, server identity, negotiated algorithms, and remote processes](images/connection-details.png)

### Pop-out windows

In the desktop app, choose **Pop Out** beside fullscreen in the title bar or in a connection tab's context menu to move that tab into its own window. Any terminal, **Files**, VNC, browser tab, remote application tab, **Remote Sessions**, **Transfers**, **System Monitor**, or **Connection Details** can occupy its own window.

Each tab has one live view. Selecting a detached tab in the main window offers **Bring to Front** and **Return to Main Window**. Closing a pop-out window or choosing **Return to Main Window** returns the tab to the main window. Closing the tab in the main window closes it.

F11 toggles fullscreen for the active window alone. The main window manages connections and dialogs, and closing it closes all pop-out windows. Bartizan does not save pop-out window layouts across restarts.

## Work in Terminals

Each terminal runs a separate remote shell. A program that prints faster than the terminal can show waits for it, so after Ctrl+C little of its output remains to be shown. Programs can set its navigation and window title with OSC 0 or OSC 2. For example:

```sh
printf '\033]2;Build & tests\007'
```

While a terminal is not connected, its status appears in the top bar in Rail, Tabs, and Console, and disappears once the shell connects. **Connecting…** means a connection or shell is starting. **Connection failed** means SSH could not connect, **Connection lost** means an established connection dropped unexpectedly, and **Disconnected** follows a deliberate disconnect. **Terminal closed** and **Terminal failed** describe just that shell. The terminal keeps its size and scrollback, and you can select and copy output. When a shell stops on a connected connection, **Reconnect Terminal** appears beside the status to start a fresh shell while keeping its scrollback.

When a terminal that is not in view rings the bell, a bell indicator marks its row, its connection when that connection is not in view, and, when items overflow, **List All Items** (and the terminal's entry in that menu) until you view that terminal. In the desktop app, a terminal bell while Bartizan's window is unfocused also requests attention from the operating system until the window is focused.

Drag to select text. Releasing the mouse copies nonblank text to the clipboard and keeps the selection. Ctrl+Shift+C (or Cmd+C on macOS) also copies selected text. Hold Shift while dragging when a remote program handles mouse input. Remote programs can also write to the clipboard using OSC 52; clipboard queries are ignored.

Right-click a terminal away from links for **Copy**, **Paste**, **Select All**, and **Find…**. Select All (or Cmd+A on macOS) selects the whole scrollback for **Copy**. When a remote program handles mouse input, right clicks go to the program; hold Shift for the menu. Ctrl+Shift+V and Shift+Insert also paste, or Cmd+V on macOS. Bartizan sends each paste in one request and never replays terminal input after a disconnect or reconnect.

Ctrl+Shift+F (or Cmd+F on macOS) opens **Find in Terminal** above the terminal to search its scrollback. Enter and Shift+Enter move between matches, and Escape closes it. Ctrl+=, Ctrl+-, and Ctrl+0 (with Cmd on macOS) increase, decrease, and reset that terminal's text size without changing Settings. Ctrl+Shift+T opens another terminal on the current connected connection, and Ctrl+Shift+W closes the current terminal.

Ctrl+click an HTTP or HTTPS link (Cmd+click on macOS) to open it in the nearest browser below the terminal in navigation, or else the nearest one above it. Without a browser, Bartizan creates one at the end of the list. Right-click a link to choose a different destination. Shift+F10 offers links from the terminal, each with its destinations in a submenu when there are several; when there are none, the key goes to the remote program.

## Manage files

Choose **Files** in the connection's add menu, or **New Files** in its context menu, to view the local folder on the left and the remote folder on the right. The host must offer SFTP, and a saved Files tab can open on an SFTP-only account.

![Files with a local release archive selected beside the remote deployment folder](images/files.png)

Double-click a folder to open it, or a file to copy it into the folder shown in the other pane. Enter does the same for the focused item. Click the last part of a path to type a location. Right-click an item for **Rename**, **Move**, **Delete**, and **Properties**. Deleting a folder permanently removes its contents.

A small link badge marks symbolic links to files and folders, while a link with an unavailable target shows just the link icon. Folder links sort with folders and accept drops, and opening one takes you to its target. **Rename**, **Move**, and **Delete** act on the link itself. Transfers fail on directly selected symbolic links and skip symbolic links inside transferred folders.

To copy selected files or folders, drag them into the other pane or onto a folder there. You can also choose **Upload** or **Download** from the context menu or **File actions**. On a name conflict, choose **Keep Both**, **Skip**, or **Replace** when available. **Apply to remaining conflicts** repeats that choice for compatible conflicts in the batch, including nested folders. Replacing a remote file requires the server's atomic rename extension.

Open **Transfers** beside **System Monitor** and **Connection Details** to see the connection's file transfers and downloads. The badge counts running and queued transfers. The ring shows combined progress and spins when the total size is unknown. The red dot clears when you see the latest failure in **Failed**, unless a filter hides other failures.

![Transfers with an upload in progress, two queued files, and two completed downloads](images/transfers.png)

Each **Files** transfer row shows the local folder on the left and the remote folder on the right, with both item names when they differ. Search by name, path, or application, filter by status, or collapse a group by clicking its heading. **Completed** includes skipped items. **Clear Finished** removes all finished entries, including those hidden by a filter. You can cancel active transfers and retry failed or cancelled **Files** transfers during the same SSH session. Cancelling a folder transfer leaves completed files in place. On desktop and SFTP destinations, new folders give the owner full access and grant group and other users at most the source permissions. Existing folders keep their permissions.

In the web app, select **Choose Local Folder** to grant access to a folder on your computer. Available local actions depend on the permissions and operations your browser supports. Browsers do not supply Unix permissions, so new uploads are private to your SSH account. To grant access to other users, open **Properties** and edit **Permissions (octal)**.

## System monitor

Open **System Monitor** between **Transfers** and **Connection Details** on desktop or web to inspect a connected Linux host. It collects whole-machine and device metrics readable by your SSH account over the existing Python 3.9+ remote helper, with no process inspection, extra permissions, extra network ports, or required packages.

![System Monitor with CPU, memory, swap, GPU, network, and disk activity over the last minute](images/system-monitor.png)

While at least one viewer has **System Monitor** open on a connection, Bartizan samples once per second and shares that stream across viewers. On desktop, each visible **System Monitor** view subscribes independently across the main window and pop-out windows. Monitoring works independently of **Remote Sessions**. When the last viewer leaves, collection stops and Bartizan discards the rolling one-minute chart history, leaving any running helper available.

The page shows CPU utilization overall and per core, CPU frequency, memory, swap, uptime, 1-, 5-, and 15-minute load averages, PSI, network and disk throughput, filesystem capacity, hardware sensors, and multiple GPUs. Readings come from procfs, sysfs, hwmon, PCI and DRM interfaces, and `nvidia-smi` when already installed with the NVIDIA driver. Bartizan omits unavailable readings. Available metrics vary by vendor and driver, with no guaranteed parity across GPUs, and suspended GPUs remain listed without active sensor polling. On some drivers, reading sensors on an awake GPU can delay automatic suspension. CPU and throughput charts appear on the first reading and show a dash until the second reading supplies a value. All graphs use a fixed 60-second window.

## Use VNC through SSH

In the desktop app, choose **VNC…** from a connection's add menu, or **New VNC…** from the connection's context menu. Enter **Hostname** and **Port**, then **Connect**. The defaults are `localhost` and `5900`. Each VNC tab keeps its destination for its lifetime; open another tab to use a different destination. You can also define saved VNC tabs in `profiles/<id>.yaml` with a destination, optional sign-in credentials, and initial display and input preferences. See [Saved tabs](configuration.md#saved-tabs).

The SSH server resolves the hostname and opens the TCP connection. `localhost` means the SSH host, not the machine running Bartizan. A different hostname or IP address can reach a VNC server elsewhere on the SSH host's network. SSH encrypts traffic up to the selected SSH host. The onward connection uses the VNC server's security settings.

Click the remote desktop to send keyboard and mouse input. Password prompts belong to the VNC server and are separate from SSH authentication. Interactive VNC dialogs do not save destinations or passwords. When a saved VNC tab in `profiles/<id>.yaml` configures `username` or `password`, Bartizan submits those credentials once for the attempt and prompts only for missing fields or retries.

While the desktop is connected, the toolbar above it sets how it is shown. **Scale to Fit**, the default, scales the desktop to the view. **Zoom** shows it at the percentage in the zoom field: type one from 10 to 500, or step with the minus and plus buttons or the Up and Down keys. A zoomed desktop larger than the view scrolls with the view's scroll bars, or turn on **Pan** to move the view by dragging the desktop with the mouse or a finger, or with the mouse wheel. While Pan is on, the desktop receives no pointer or touch input. Choosing another scaling turns it off. **Resize Remote** asks the VNC server to resize its desktop to the view and scales what it sends to fit, so a server that refuses keeps its size. A view-only desktop keeps its size until input returns. The zoom field shows the scale the desktop is drawn at in every mode. **View Only** stops sending keyboard and mouse input.

**Send Keys** sends Ctrl+Alt+Del, Tab, or Esc, and holds Ctrl, Alt, or Super down for the keys and clicks that follow. A held key shows in the toolbar until you click it there or choose it again. Pressing Ctrl, Alt, Option, Command, or the Windows key on the keyboard while the desktop has focus releases every held key, and the keyboard's modifiers apply from then on. Ctrl+Alt+Del releases Ctrl and Alt. Hiding the tab, **Fullscreen Content**, and **View Only** release held keys.

**Clipboard** opens a panel with the text the remote desktop last copied. **Copy** puts the panel's text on this computer's clipboard, and **Send** puts it on the remote clipboard. The panel accepts up to 131072 UTF-16 code units: a rejected local edit keeps the prior text; a rejected remote update clears the previous copy. The VNC menu sets the JPEG quality and compression levels from 0 to 9, shows a dot in place of a cursor the server hides, and disconnects the tab. Each tab keeps these choices across reconnects until it closes or Bartizan's interface reloads. **Fullscreen Content** shows the desktop without the toolbar.

When the VNC server disconnects, **Reconnect** in the empty view or the tab's context menu, or the reconnect button on an unselected row, starts a fresh session in the same tab at the same destination. Reconnecting an interrupted SSH connection restores its active VNC tabs. A VNC tab already closed by its server stays closed until you reconnect it. Reloading Bartizan's interface closes VNC channels; reconnect each tab manually. Closing a VNC tab ends its channel.

VNC requires no Bartizan helper or remote session integration. Clipboard text moves only through the clipboard panel. File transfer is unavailable. VNC is available only in the Electron desktop app.

## Browse Through SSH

A new browser starts with one empty tab. Enter an HTTP or HTTPS URL in **Address** and press Enter. An address without a scheme uses HTTP, and `view-source:` before an address shows the page's source. The field does not perform web searches. While a page loads, **Address** shows the address it is loading; **Stop** returns it to the page that was there.

While **Address** has focus, a list below it suggests the addresses the connection's tabs have been to or been sent to during this app session, most recent first, and once you type, those that contain the text with the matching part highlighted. Up and Down move through the list, Enter opens the highlighted address or else the text, and Escape closes the list before it restores the address.

The add button on a browser's row opens another tab there. Closing the tab you are viewing shows the tab after it in the browser, or the one before it when it was last.

Each browser receives a color and the name Browser. Its row context menu offers **New Tab**, **Rename**, and **Close**. Clicking the row opens its first tab; if the browser has no tabs, it opens a new tab.

A tab row's context menu offers **Reload**, **Duplicate Tab**, **Copy Address**, **Open in External Browser** where it is available, **Mute Tab**, **Close Tab**, **Close Other Tabs**, and **Close Tabs Below**, or **Close Tabs to the Right** where tabs run across the window (each scoped to tabs of that browser), and **Reopen Closed Tab**, which reopens the browser's most recently closed tab at its address. Selecting a tab that shows a page gives the page the keyboard. When you close a tab, **Leave Page?** offers **Leave** and **Stay** if the page objects to closing or fails the pre-close readiness check. If a page's `beforeunload` handler stalls after native close starts, Chromium can close the page itself without showing that prompt. A page without a title of its own, such as JSON or an image, is named by its host and path.

Right-click one of Bartizan's own text fields for **Undo**, **Redo**, **Cut**, **Copy**, **Paste**, **Delete**, and **Select All**. In **Address** the menu also offers **Paste and Go**, which opens the address on the clipboard, and **Copy Address**.

Tabs in one browser share cookies and site storage. Different browsers keep that data separate, in memory. Closing the last tab leaves the browser and its data available. Closing the browser closes all its tabs and clears its data. Quitting Bartizan closes every browser.

### Page Tools

A tab's row shows its page's icon. A tab that plays sound shows a speaker in its row. Click the speaker, or use **Mute Tab** in the row's context menu, to silence the tab.

Ctrl+F opens **Find in Page** below the toolbar. Enter and Shift+Enter move between matches, and Escape closes it. Ctrl+Plus, Ctrl+Minus, and Ctrl+0 zoom the page. The address field shows a zoom level other than 100%; click it to reset the zoom. Zoom belongs to a site within its browser. Shift-click **Reload**, or press Ctrl+Shift+R, to reload without the cache.

The toolbar's **Page Menu** offers the same commands with **Clear Site Data**, **Save as PDF…**, **Save Screenshot…**, and **Print…**. **Clear Site Data** removes the cache, local storage, IndexedDB databases, service workers, and file systems of the page's origin in its browser, and the cookies the page's address would send, then reloads the page; the tab's session storage stays. **Save Screenshot…** saves the visible part of the page as a PNG image. The address of a link under the pointer shows over the bottom corner of the page, or in Console's status line.

**Developer Tools**, or F12, opens the selected tab's tools docked below the page, inside the window; the same control closes them. Drag the divider to resize them, and use **Dock Developer Tools at Right** in the Page Menu to move them beside the page. The dock side and size last for the current app session. Requests the tools make pass through SSH like the page's own.

Website connections and DNS lookups pass through SSH. Remote loopback addresses refer to the SSH server. If the SSH transport ends, browsers go offline without switching to a direct connection. Website permission requests are denied, including camera, microphone, and geolocation access, apart from writing to the clipboard. Visual Studio Code and T3 Code may also read the clipboard, while saved URL application tabs do not receive clipboard read privileges. A page that crashes, or one outside a built-in remote application that stops responding, shows **Couldn't Load Page**, and **Retry** loads it again.

### Links and Popups

Right-click a link in a page or terminal to open it in a new browser or another browser on the same connection, listed in navigation order with its name and color. Links that Visual Studio Code or T3 Code open go to the browser nearest the application, as a terminal's clicked links do. In a page, **Open Link in New Tab** opens it in a tab behind the current one. **Copy Link** copies the address. **Open in External Browser** appears when `xdg-open` is available; that opens your system browser outside Bartizan's SSH routing.

When a page opens a `mailto:`, `tel:` or `sms:` link, **Open in Another Application?** shows the link as it will be opened, with every recipient but a long subject or body cut short, and **Open** hands it to your system's default application for its scheme, which on Linux is through `xdg-open`. A `mailto:` link keeps only its recipients, subject, and body, in that order; one whose recipients could be read as more fields does nothing. If no application opens the link, Bartizan says so. Only the tab on show asks, while Bartizan's window has focus, one question at a time, and **Cancel** leaves the page asking nothing more until you next act in it. Right-clicking such a link offers **Open Link**, which asks the same, where `xdg-open` is available, and **Copy Link**. Links with other schemes, such as `file:`, open nothing.

Right-clicking an image, a text field, or selected text offers the items for it. Anywhere else, the menu offers **Back**, **Forward**, **Reload**, **Copy Page Address**, **Open Page in External Browser** where it is available, **Save as PDF…**, **Print…**, and **View Page Source**, which opens the page's source in a new tab; in a remote application it leaves out the commands for the page's address and source. Every page menu ends with **Inspect Element**, which opens developer tools on that element.

A page's new windows open as tabs in its own browser and stay connected to the page that opened them, as sign-in popups need. Until such a tab is sent to an address, **Address** shows `about:blank`. Ctrl+click or middle-click a link to open it in a tab behind the current one. Apart from those, each page can open at most one popup per second. Popups from Visual Studio Code and T3 Code open in a browser of the connection.

### Certificates, Sign-In, and Downloads

An untrusted, expired, or hostname-mismatched HTTPS certificate can show a warning with its fingerprint, issuer, and validity dates. **Proceed** accepts that certificate and error for that origin until the browser closes or the SSH connection ends. The exception is not saved.

When such a certificate stops a page from loading a resource or frame from another origin, the page stays in view with a notice above it naming that origin. **Review** opens the warning for that certificate, where **Proceed** accepts it the same way and reloads the page, unless the tab is already loading another. **Cancel** there, or **Dismiss** on the notice, leaves the resource blocked, and the tab does not show that certificate again until a page loads in it. A tab shows one such notice at a time.

HTTP Basic and Digest authentication open a sign-in dialog. For downloads, screenshots, and PDFs, choose a folder on **Local** or on the connected host. Both save pickers start at the home folder. After choosing a location, the download runs in the background. Disconnecting or closing the browser cancels its running downloads.

**Transfers** lists downloads from browsers and application tabs, including T3 Code. Each download appears once, even when Bartizan uploads it to the remote host. **Show in Folder** opens the destination in **Files**. Closing the tab or disconnecting leaves the history available until you choose **Clear Finished** or remove the connection.

Cancelling a sign-in, certificate warning, download save dialog, or **Open in Another Application?**, or dismissing a certificate notice, suppresses further prompts, notices, and popups from that tab. Click in the page, press Enter or Space there, or navigate to allow them again.

## Shortcuts

A page sees the find, reload, print, zoom, back, and forward keys first, so a site that uses them itself keeps them; Bartizan acts when the page leaves the key alone. Ctrl+L, Ctrl+Shift+N, F11, the connection item keys, the browser tab keys, the developer tools keys, and Ctrl+, always belong to Bartizan. Visual Studio Code, T3 Code, and saved URL application tabs keep every key except Ctrl+Shift+N and F11 while their page has focus, including item switching, browser tab keys, and Ctrl+,.

On macOS, use Cmd in place of Ctrl unless a macOS key is listed below; Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+Page Down, Ctrl+Page Up, Ctrl+Alt+1–9 (Control+Option+1–9), and terminal Ctrl+Shift+T and Ctrl+Shift+W use the Control key (terminal Ctrl+Shift+C and Ctrl+Shift+F also work with the Control key). In the desktop app, Bartizan handles these shortcuts directly. In the browser server (`bartizan serve`), the host browser reserves keys such as Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+Page Down, Ctrl+Page Up, and Ctrl+W (which closes the browser tab), and may also reserve Ctrl+Shift+N, Ctrl+Shift+T, Ctrl+Shift+W, and zoom keys; Ctrl+Alt+1–9 (when the desktop environment delivers it to the browser), Ctrl+Shift+F, and Ctrl+, reach Bartizan in the web client.

| Keys | Where | Action |
| --- | --- | --- |
| Ctrl+Shift+N | Main window | New connection |
| Ctrl+, (Cmd+, on macOS) | Main window | Open Settings |
| F11 | Main or pop-out window | Enter or leave fullscreen showing only the current view in that window |
| Ctrl+Tab or Ctrl+Page Down | Connection (desktop) | Next item in the current connection (terminals, VNC tabs, remote applications, and browser tabs in navigation order) |
| Ctrl+Shift+Tab or Ctrl+Page Up | Connection (desktop) | Previous item in the current connection |
| Ctrl+Alt+1–9 | Connection | Jump to the 1st through 9th item of the current connection |
| Ctrl+L | Browser | Focus Address |
| Ctrl+T | Browser | New tab |
| Ctrl+W | Browser | Close tab |
| Ctrl+Shift+T | Browser | Reopen the browser's most recently closed tab |
| Alt+Left, or Cmd+[ on macOS | Browser | Back |
| Alt+Right, or Cmd+] on macOS | Browser | Forward |
| Ctrl+F | Browser | Find in page |
| Ctrl+R or F5 | Browser | Reload |
| Ctrl+Shift+R, Ctrl+F5, or Shift+F5 | Browser | Reload without the cache |
| Ctrl+= (or Ctrl+Plus), Ctrl+-, Ctrl+0 | Browser | Zoom in, zoom out, reset zoom |
| Ctrl+P | Browser | Print |
| F12 or Ctrl+Shift+I; F12 or Cmd+Option+I on macOS | Browser | Open or close the selected tab's developer tools |
| Shift+F10 | Navigation item | Open the row's context menu |
| Shift+F10 | Terminal with links | Open the link menu |
| Up, Down, Home, End, or a letter | Menu | Move to an item |
| Enter or Space | Menu | Choose the item, or open its submenu |
| Right, Left | Menu | Open or close a submenu |
| Escape | Menu | Close the menu or submenu |
| Enter, Space, Up, or Down | Select | Open its list, with the current option checked |
| Home, End, or typing | Select | Open its list at the first, last, or matching option |
| Up, Down, Home, End, Page Up, Page Down, or typing | Select list | Move to an option; Up and Down start from the checked one |
| Enter, Space, Alt+Up, or Alt+Down | Select list | Choose the highlighted option, or close the list when none is |
| Escape or Tab | Select list | Close the list unchanged |
| Ctrl+Shift+T | Terminal or empty connected view | New terminal on the current connection |
| Ctrl+Shift+W | Terminal | Close current terminal |
| Ctrl+Shift+C; Cmd+C on macOS | Terminal | Copy selected text |
| Ctrl+Shift+V or Shift+Insert; Cmd+V on macOS | Terminal | Paste |
| Cmd+A on macOS | Terminal | Select all scrollback |
| Ctrl+Shift+F; Cmd+F on macOS | Terminal | Find in terminal scrollback |
| Ctrl+= (or Ctrl+Plus), Ctrl+-, Ctrl+0 | Terminal | Increase, decrease, or reset that terminal's text size |

Content-only fullscreen (F11 or **Fullscreen Content**) ends if the current SSH connection closes, the selected shell stops, or you close the last open item on that connection, returning the usual controls for reconnecting. Background disconnects leave the active view alone, and **Fullscreen Window** stays fullscreen.

## Appearance and Errors

Open **Settings** with Ctrl+, (Cmd+, or **Bartizan → Settings…** on macOS). **Appearance** has **Color Mode** (System, Light, or Dark), **Theme**, and **Font** for the interface. **Terminal** has **Color Mode** (Match App, Light, or Dark), **Font**, **Font Size**, **Ligatures**, **WebGL Rendering**, and **Scrollback**. The app's **Color Mode** defaults to System. Terminal **Color Mode** defaults to Dark and affects only the terminal area. **General** has **Always Show Focus Outlines** and **Remote Sessions**. Focus outlines appear when you navigate with Tab or Shift+Tab, or when you move between navigation buttons and results using the arrow keys, Home, or End. Clicking hides the outlines unless **Always Show Focus Outlines** is on.

A theme is a layout of the window with its own colours, terminal colours, and scroll bars, in both appearances:

| Theme | Layout |
| --- | --- |
| Rail | Connections as a narrow strip of badges, beside a panel that lists the items of the connection in view |
| Tabs | No side list: connections as pills in the title bar, and the items of the connection in view as a strip of tabs |
| Console | The view at full width over two lines of text, one for the items of the connection in view and one for connections and status |

Rail is the default theme; this guide names controls as Rail places them. **Collapse Sidebar** at the top of Rail's panel narrows it to the icons of the items, each named in a tooltip beside it, hiding the panel's **Add** button, connection toolbar buttons, and row action buttons while the connection and item context menus remain available; **Expand Sidebar** brings back the names and buttons. In Tabs and Console, **List All Items** appears only when the items overflow and opens a menu of all items of the connection in view so you can jump directly to any item. On the home page, Rail hides its panel, Tabs its tab strip, and Console its line of items; in Tabs and Console, **Home** is the Bartizan mark at the start of the title bar. Console uses the terminal font throughout its interface, so **Appearance** has no **Font** control in Console. In Rail, Tabs, and Console, choosing a connection returns to what it last showed. Where the lists run across the window, the row menus offer **Move Left** and **Move Right** and the Left and Right arrow keys move along them. Inter and JetBrains Mono are bundled. System Default uses the system font. The font lists name each font in its own typeface. Settings apply immediately and save to `settings.yaml`. A connection's terminal overrides take priority over global settings.

A connection's status dot marks SSH failure, and a separate alert marks independent problems on that connection. **Errors** at the bottom of the rail counts current problems on its badge and keeps the error history. Current problems include configuration problems and failed SSH transports. Each failed or refused SSH transport adds one current error, and reconnecting, disconnecting, or removing the connection clears it while keeping the history entry. Settings rejected before SSH starts are reported to the initiating form or action and do not add a current SSH error. New failures also appear as short notifications. If a configuration edit fails, fix the affected file and use **Reload Configuration** in Connect. See the [configuration reference](configuration.md) for accepted fields.

## Remote applications

Choose **Visual Studio Code** from a connected profile's add menu to open an application tab. Bartizan checks Microsoft's stable release for the remote platform. When that release is not cached, Bartizan downloads the VS Code Server web archive directly, reports bytes received and the total when available, verifies its SHA-256 checksum, and extracts it into the user's cache. If the update check fails, it uses the newest complete cached release.

After download and before starting the server, the tab displays the license notice from the verified archive unless that notice has already been accepted. A changed notice requires fresh consent. **Accept and Continue** starts the remote server and opens the editor in a separate temporary in-memory browser session for that tab. **Cancel**, in the notice or beside the launch progress, ends the launch. Closing the tab stops its remote server. After a disconnection, the tab starts Visual Studio Code again when the connection reconnects, unless its launch was cancelled. Visual Studio Code settings and extensions persist on the remote system separately from the download cache. Visual Studio Code requires the Electron desktop client and a Linux or macOS remote system with Python 3.9 or later. The Linux builds require glibc. ARMhf also needs libatomic (libatomic1 on Debian).

**T3 Code** appears in the add menu when the remote system has it installed: when the login shell finds `t3`, or `~/.local/bin/t3` is executable. Bartizan looks each time the connection connects and never installs T3 Code itself. Each choice of T3 Code opens a new T3 Code tab, which signs in through a single-use pairing link of its own.

Bartizan uses the T3 Code server already running for the remote account. Without one, it starts a server on a random loopback port, which the connection's T3 Code tabs share; it stops when the last of them closes or the connection ends. A server this connection did not start stays running; if it stops, the tabs using it start T3 Code again. T3 Code keeps its data in `$T3CODE_HOME`, or `~/.t3`; a relative `$T3CODE_HOME` is taken from the home directory.

After a disconnection, the T3 Code tabs stay. When the connection reconnects, they start T3 Code again, unless their launch was cancelled. If T3 Code is no longer installed, the tabs say so and **Retry** tries again.

Saved `application` tabs in `profiles/<id>.yaml` can specify `builtin: vscode` or `builtin: t3` to launch Visual Studio Code or T3 Code, or `url` to open an HTTP or HTTPS page in a dedicated single-tab browser with no address bar and no special clipboard read privileges. See [Saved tabs](configuration.md#saved-tabs).
