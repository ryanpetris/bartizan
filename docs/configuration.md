[Documentation](README.md) | [Project home](../README.md)

# Configuration

Bartizan reads `config.yaml` along with optional `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` files from its configuration directory. By default, that directory is the application data directory:

- Linux: `$XDG_CONFIG_HOME/bartizan`, or `~/.config/bartizan` when `XDG_CONFIG_HOME` is unset.
- macOS: Bartizan's directory under `~/Library/Application Support/`.

Set `BARTIZAN_DATA_DIR` to use a different data directory.

Pass `--config DIR` to `bartizan` or `bartizan serve` to select a different configuration directory, resolved against your working directory. `--config` controls where Bartizan reads and writes all YAML files, including saved profiles and host keys.

The desktop single-instance lock stays tied to the application data directory, including when `BARTIZAN_DATA_DIR` is set. A second launch focuses the running instance for that data directory. Quit the running instance before switching `--config`, or set `BARTIZAN_DATA_DIR` to run a separate instance. Electron stores lock files under `$XDG_RUNTIME_DIR/bartizan` (or `~/.cache/bartizan`) on Linux, and in the Electron cache directory on macOS.

The desktop app runs browser sessions in memory with HTTP caching disabled. Electron stores its disposable files in an `electron-<hash>` directory per data directory under `$XDG_CACHE_HOME/bartizan` (or `~/.cache/bartizan`) on Linux, and under `~/Library/Caches/app.bartizan.desktop` on macOS. You can delete that directory while Bartizan is closed without losing settings or profiles.

## Directory layout

The configuration directory holds four kinds of YAML files:

- `config.yaml` is required and contains only `version: 4` at the top level. Any other key makes it invalid.
- `settings.yaml` is optional and holds app settings at the top level, with no `version` key.
- `defaults.yaml` is optional and hand-edited. It holds shared connection defaults at the top level using only `user`, `port`, `auth`, `trust`, and `ssh`. Direct connections and saved profiles both inherit from it.
- `profiles/<id>.yaml` is optional and stores one saved profile per `.yaml` file directly under `profiles/`. Only profile files accept `name`, `host`, `tags`, `tabs`, and `default_tab`. Profiles can also override every field in `defaults.yaml`, `remote_sessions`, and per-profile `terminal` settings.

The filename without `.yaml` is the profile ID. Profile IDs allow ASCII letters, digits, `_`, and `-`, and disallow `__proto__`. Change `name` to rename a profile in the UI, or rename the `.yaml` file to change its ID.

`config.yaml`:

```yaml
version: 4
```

`settings.yaml`:

```yaml
ui:
  color_mode: system
terminal:
  color_mode: dark
  font_size: 14
```

`defaults.yaml`:

```yaml
user: demo
auth:
  method: key
  key_files:
    - ./keys/demo_ed25519
```

`profiles/development.yaml`:

```yaml
name: Development
host: dev.example.com
tags:
  - web
  - development
```

`profiles/staging.yaml`:

```yaml
name: Staging
host: staging.example.com
port: 2222
tags:
  - web
  - staging
```

These are example values. Substitute your own server and key paths.

## Startup, reload, and file writes

At startup, Bartizan creates `config.yaml` containing `version: 4` if it does not exist. It creates `settings.yaml` on the first settings save and `profiles/` on the first profile save. You can create `settings.yaml` or `defaults.yaml` manually at any time.

### Automatic conversion from older versions

When `config.yaml` has `version: 2` or `version: 3`, Bartizan converts the directory in place to version 4 before loading. It validates the converted configuration before writing anything and updates `config.yaml` to `version: 4` last. If conversion fails, Bartizan restores any written files and stops startup.

- From version 3: Bartizan renames `host_keys` to `trust` in `defaults.yaml` and `profiles/<id>.yaml`, preserves pinned keys and unknown-host behavior, discards any `trust` key that version 3 ignored, and leaves `settings.yaml` untouched.
- From version 2: Bartizan converts settings, defaults, and profiles and writes `trust` directly. Shared terminal defaults take precedence over app settings, and each profile keeps its effective host and inherits its name from the shared label if it had none of its own.

Conversion rewrites touched files in full, dropping comments, formatting, and unknown keys in those files.

### Validation, reloads, and UI saves

At startup, Bartizan validates each YAML file against its schema and skips invalid files in full. Empty and comment-only files parse as empty maps. Unknown keys in `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` are ignored. Bartizan logs unreadable files and directories. On desktop, startup failures open a warning dialog with **Quit** as the default and **Continue** to proceed with the files that loaded. Saving settings after continuing can overwrite a damaged `settings.yaml`.

After editing files on disk, choose **Reload Configuration** in Connect. If any file fails to read or validate during reload, Bartizan keeps the previous configuration active. Otherwise app settings apply immediately and connection settings apply to subsequent connections.

UI editors validate changes before saving and name invalid fields in errors. Saving settings writes only `settings.yaml`; saving a profile writes only `profiles/<id>.yaml` and preserves YAML-configured `tabs` and `default_tab`. Bartizan writes through a temporary file in the same directory, preserving the permissions and symlinks of existing files. Whole-file writes do not wrap long lines and drop comments, formatting, and unknown keys in the written file. If a profile's own file changes on disk while its form is open, reopen the form before saving; changes to other files do not invalidate the draft.

## App settings

App settings live at the top level of `settings.yaml` under `ui`, `terminal`, and `remote_sessions`.

| Setting | Default | Accepted values |
| --- | --- | --- |
| `ui.theme` | `rail` | `rail`, `tabs`, `console` |
| `ui.color_mode` | `system` | `dark`, `light`, `system` |
| `ui.font` | `Inter` | Font family, or `""` for the system font |
| `ui.focus_outlines` | `auto` | `auto`, `always` |
| `terminal.color_mode` | `dark` | `match`, `light`, `dark` |
| `terminal.font` | `JetBrains Mono` | Font family, or `""` for system monospace |
| `terminal.font_size` | `13` | Integer from 8 to 32 |
| `terminal.ligatures` | `true` | Boolean |
| `terminal.webgl` | `true` | Boolean |
| `terminal.scrollback` | `5000` | Integer from 0 to 100000 lines |
| `remote_sessions` | `true` | Boolean. Discover tmux, Screen, and Herdr sessions on the host |

Console uses `terminal.font` for its interface as well, while `ui.font` applies to Rail and Tabs. `terminal.color_mode` is app-wide and lives only in `settings.yaml`. Scrollback changes apply to terminals opened afterwards.

## Defaults and profiles

| Field | Files | Behavior |
| --- | --- | --- |
| `name` | `profiles/<id>.yaml` | Display name, defaulting to the profile ID |
| `host` | `profiles/<id>.yaml` | Required when connecting. Accepts an ASCII or internationalized hostname, an IPv4 address, or an IPv6 address |
| `tags` | `profiles/<id>.yaml` | List of search tags, trimmed and deduplicated case-insensitively |
| `tabs` | `profiles/<id>.yaml` | YAML-only mapping of saved tabs for the profile. See [Saved tabs](#saved-tabs) |
| `default_tab` | `profiles/<id>.yaml` | YAML-only key from `tabs` opened when connecting to an empty profile. See [Saved tabs](#saved-tabs) |
| `user` | `defaults.yaml`, `profiles/<id>.yaml` | Remote username, which may contain spaces or `@`. Omitting inherits the shared user; `""` or `null` uses the local account name |
| `port` | `defaults.yaml`, `profiles/<id>.yaml` | Integer from 1 to 65535, defaulting to `22` |
| `auth` | `defaults.yaml`, `profiles/<id>.yaml` | Authentication settings. See [Authentication](#authentication) |
| `trust` | `defaults.yaml`, `profiles/<id>.yaml` | Host key pins and unknown-host behavior. See [Host keys](#host-keys) |
| `ssh` | `defaults.yaml`, `profiles/<id>.yaml` | SSH client options. See [SSH options](#ssh-options) |
| `terminal.font` | `profiles/<id>.yaml` | Override `terminal.font` from `settings.yaml` |
| `terminal.font_size` | `profiles/<id>.yaml` | Override `terminal.font_size` from `settings.yaml`, from 8 to 32 |
| `terminal.ligatures` | `profiles/<id>.yaml` | Override `terminal.ligatures` from `settings.yaml` |
| `terminal.webgl` | `profiles/<id>.yaml` | Override `terminal.webgl` from `settings.yaml` |
| `terminal.scrollback` | `profiles/<id>.yaml` | Override `terminal.scrollback` from `settings.yaml`, from 0 to 100000 lines |
| `remote_sessions` | `profiles/<id>.yaml` | Override `remote_sessions` from `settings.yaml` |

Paths in `auth.key_files`, `auth.agent`, `auth.password.file`, `auth.passphrase.file`, and `tabs.<id>.password.file` resolve relative to the configuration root directory, including inside `profiles/<id>.yaml`. `~` and `~/` expand to your home directory. Environment variables are not expanded. `tabs.<id>.directory` is instead a remote path on the SSH host.

### Inheritance and resets

Direct connections layer built-in defaults, then `defaults.yaml` for connection fields and `settings.yaml` for terminal settings and `remote_sessions`. Saved profiles add their own `profiles/<id>.yaml` on top.

Nested mappings merge by field. Omitting a key inherits from the layer below. Setting a field such as `port` or `ssh.tcp_timeout` to `null` resets it to the built-in default (choosing **Built-in** in the UI writes `null`). Sections such as `ssh` and `auth` must be mappings. Choosing **Reset** in the profile editor deletes that key from `profiles/<id>.yaml` so it inherits again.

List fields (`auth.key_files` and `trust.pinned`) replace inherited lists in full; `[]` clears an inherited list. `auth.password` and `auth.passphrase` replace inherited credentials as a whole.

## Authentication

Choose an authentication method with `auth.method`.

| Method | Behavior |
| --- | --- |
| `auto` | Default. Try public keys, keyboard-interactive, then password. A configured password moves password ahead of keyboard-interactive. |
| `agent` | Use keys from the SSH agent only. |
| `key` | Use only the files in `auth.key_files`. At least one file is required. |
| `password` | Use password authentication. |
| `keyboard-interactive` | Answer the server's interactive prompts. |

When a server accepts an initial authentication factor with partial success and requests another, Bartizan continues with the remaining supported methods even if `auth.method` restricts the first factor.

`auth.key_files` lists private key paths. In `auto` mode, listing files restricts offered keys to those files. When empty or omitted, `auto` tries the configured SSH agent first, then looks in `~/.ssh/` for `id_mldsa44_ed25519`, `id_ed25519`, `id_ecdsa`, and `id_rsa`, in that order.

`auth.agent` selects the SSH agent. It defaults to `true`, which uses `SSH_AUTH_SOCK`. Set it to `false` to disable agent use, or set a socket path string. `auth.method: agent` cannot use `false`.

### Passwords and passphrases

`auth.password` and `auth.passphrase` each accept `prompt` or a single-key mapping containing `file` or `literal` (`file` and `literal` are mutually exclusive).

```yaml
auth:
  password: prompt
```

```yaml
auth:
  password:
    file: ./secrets/password
```

```yaml
auth:
  password:
    literal: "example-password"
```

`prompt` is the default, and `null` restores `prompt`. Credential values must be a single line with no NUL, CR, or LF characters. A `file` source must be a regular UTF-8 file; Bartizan strips one trailing LF or CRLF before applying the single-line check.

Bartizan submits a configured password or passphrase once per connection for its matching prompt. Retries and other prompts ask you interactively, as do keyboard-interactive challenges. Literal credentials sit in plain text in YAML files and are redacted from renderer state and forms.

## Host keys

Bartizan verifies SSH host keys using full plain OpenSSH public keys and ignores system and user SSH configuration and known hosts.

Set `trust.pinned` to a YAML list of full plain OpenSSH public keys, such as `ssh-ed25519` followed by its base64 key material. Optional trailing comments do not affect matching. A profile's `trust.pinned` replaces any list inherited from `defaults.yaml`; both `[]` and `null` clear inherited pins.

```yaml
trust:
  pinned:
    - "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
```

When effective pinned keys exist, Bartizan enforces them first regardless of `trust.on_unknown`, including `ignore`. Any matching pin passes, and a mismatch fails before sign-in. Host certificates are rejected.

Without effective pinned keys, `trust.on_unknown` controls verification:

| Value | Behavior |
| --- | --- |
| `ask` | Default. Show the host and full public key, then save it to `trust.pinned` in the profile when you choose **Trust and Save**. |
| `accept-new` | Save the offered public key to `trust.pinned` in the profile automatically. |
| `reject` | Require a pinned public key and reject unknown hosts. |
| `ignore` | Skip host key checking and do not save public keys. |

On one-off connections without effective pinned keys, both `ask` and `accept-new` prompt for **Trust Once** each time and never save a key. Saving an accepted key writes `profiles/<id>.yaml` using the normal profile writer (one key per line, dropping comments and unknown keys). If saving fails, verification fails before sign-in.

If a host key changes, verify the new public key out of band. For a saved profile, open **Home**, choose **Edit Host Keys** on the failed connection, update **Public Keys**, save, and reconnect. For a one-off connection with inherited pins, update `defaults.yaml` and choose **Reload Configuration**.

Read a server's host public key directly on that server:

```sh
cat /etc/ssh/ssh_host_ed25519_key.pub
```

## SSH options

The `ssh` mapping configures the bundled SSH client.

| Field | Value | Default |
| --- | --- | --- |
| `tcp_timeout` | Positive integer. Seconds to establish TCP connection | `15` |
| `keepalive_interval` | Positive integer. Seconds between keepalives | `30` |
| `keepalive_max` | Nonnegative integer. Maximum unanswered keepalives | `3` |
| `forward_agent` | Boolean. Allow the remote host to use your SSH agent | `false` |
| `compression` | Boolean. Request SSH compression | `false` |

## Saved tabs

Profiles can define optional `tabs` and `default_tab` fields in `profiles/<id>.yaml`. Both are YAML-only. The profile editor hides them, and saving other fields leaves them intact.

`tabs` is a mapping whose keys follow profile ID syntax (ASCII letters, digits, `_`, and `-`, excluding `__proto__`). Each entry requires `type` (`terminal`, `files`, `vnc`, `browser`, or `application`) and accepts an optional single-line `name` without control characters. Omitting `name` uses the tab key. `default_tab` names a key in `tabs` to open when connecting to an empty profile; an unknown key makes the profile invalid.

```yaml
name: Production
host: prod.example.com
tags:
  - prod
default_tab: ops

tabs:
  ops:
    type: terminal
    name: Ops Shell
    directory: ~/ops
    command: tail -f /var/log/app.log
    reconnect: manual
  desktop:
    type: vnc
    name: Console Desktop
    port: 5901
    password:
      file: ./secrets/vnc-password
    zoom: 125
  grafana:
    type: browser
    name: Grafana
    url: https://grafana.internal.example
  metrics:
    type: application
    name: Metrics
    url: https://metrics.internal.example
  editor:
    type: application
    name: VS Code
    builtin: vscode
```

If you change a profile's SSH host, user, or port, close its saved tabs and reconnect before launching saved tabs on the new destination.

The browser server (`bartizan serve`) exposes only `terminal` and `files` tabs. When `default_tab` points to a desktop-only tab (`vnc`, `browser`, or `application`), connecting to an empty profile opens a normal shell.

### Terminal tabs

| Field | Default | Behavior |
| --- | --- | --- |
| `directory` | Remote login directory | Remote path without control characters or `$` expansion. `~` and `~/` expand to the remote user's home directory; relative paths resolve from the remote login directory. |
| `command` | Interactive shell | Non-empty command string without NUL bytes, run via `sh` in the remote login shell environment. Setting `directory` without `command` changes into `directory` and starts an interactive shell. |
| `reconnect` | `manual` when `command` is set, `restart` for shells | `manual` leaves an interrupted tab closed after SSH reconnects until you reconnect it or choose the saved tab again. `restart` restarts it automatically when SSH reconnects. |

### Files tabs

Set `type: files` to open the file manager. The optional `directory` field sets the starting remote folder, defaulting to the SFTP server's starting directory. The tab displays the current remote folder name unless `name` is set, and hovering shows the full remote path.

### VNC tabs

Saved `vnc` tabs are available in the desktop app only.

| Field | Default | Behavior |
| --- | --- | --- |
| `host` | `localhost` | Hostname, IPv4, or IPv6 address resolved by the SSH host. |
| `port` | `5900` | Integer from 1 to 65535. |
| `username` | Prompted if needed | Optional single-line username without control characters. |
| `password` | `prompt` | `prompt`, `{ file: <path> }`, or `{ literal: <value> }`, using the same path and single-line UTF-8 rules as `auth.password`. |
| `scaling` | `zoom` when `zoom` is set, otherwise `fit` | `fit`, `resize`, or `zoom`. |
| `zoom` | `100` | Integer from 10 to 500 percent. Setting `zoom` without `scaling` selects `zoom` scaling. |
| `view_only` | `false` | Boolean. |
| `dot_cursor` | `false` | Boolean. |
| `quality` | `6` | Integer from 0 to 9. |
| `compression` | `2` | Integer from 0 to 9. |

Literal VNC passwords sit in plain text in YAML files. Bartizan omits VNC credentials from profile and draft snapshots and sends them to the desktop VNC viewer only with the first read of each attempt.

### Browser and application tabs

Saved `browser` and `application` tabs are available in the desktop app only. Every `url` must use `http://` or `https://` without userinfo (`user:pass@`).

- `browser` requires `url` and opens it as an ordinary tab in the connection's browser.
- `application` requires either `url` or `builtin`, never both.
  - `url` opens the page in a dedicated single-tab browser with no address bar and no clipboard read permission.
  - `builtin` accepts `vscode` or `t3` to launch the built-in Visual Studio Code or T3 Code remote application.
