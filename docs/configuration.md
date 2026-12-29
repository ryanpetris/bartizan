[Documentation](README.md) · [Project home](../README.md)

# Configuration

Bartizan reads `config.yaml` along with optional `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` files from its configuration directory. By default, that directory is the application data directory. On Linux, it is `$XDG_CONFIG_HOME/bartizan`, or `~/.config/bartizan` when `XDG_CONFIG_HOME` is unset. On macOS, it is Bartizan's directory under `~/Library/Application Support/`. `BARTIZAN_DATA_DIR` selects a different data directory.

Pass `--config DIR` to `bartizan` or `bartizan serve` to use a different configuration directory, such as `bartizan --config ./config` or `bartizan serve --config ./config`. The `--config` path resolves against your working directory. `--config` selects where Bartizan reads and writes all YAML configuration files, including saved profiles and their host keys. The desktop app's single-instance lock stays tied to the application data directory, including when `BARTIZAN_DATA_DIR` is set.

A second desktop launch focuses the existing instance for that data directory. Quit the running instance before starting with a different configuration directory, or set `BARTIZAN_DATA_DIR` for a separate instance. On Linux, Electron keeps its lock files under `$XDG_RUNTIME_DIR/bartizan` or, if the runtime directory is unset, `~/.cache/bartizan`. On macOS, it keeps them in the Electron cache directory.

The desktop app runs browser sessions in memory with HTTP caching disabled. On Linux, Electron puts its disposable files under `$XDG_CACHE_HOME/bartizan`, or `~/.cache/bartizan` by default. On macOS, it uses `~/Library/Caches/app.bartizan.desktop`. Each data directory has its own `electron-<hash>` subdirectory there. With Bartizan closed, you can delete that subdirectory without losing settings or profiles.

## Directory layout

The configuration directory holds four kinds of YAML files.

- `config.yaml` is required and holds only `version: 4` at the top level. Any other key makes the file invalid.
- `settings.yaml` is optional and holds app settings at the top level, with no `version` key.
- `defaults.yaml` is optional and hand-edited. It holds shared connection defaults at the top level using only `user`, `port`, `auth`, `trust`, and `ssh`. Both direct connections and saved profiles inherit from it.
- `profiles/<id>.yaml` is optional and holds one saved profile per `.yaml` file directly under `profiles/`, with profile fields at the top level. Only profile files hold `name`, `host`, `tags`, `tabs`, and `default_tab`. Profiles can also override every field in `defaults.yaml`, `remote_sessions`, and per-profile `terminal` settings.

The filename without `.yaml` supplies the profile ID. Profile IDs accept letters, digits, `_`, and `-`, and `__proto__` is disallowed. Edit `name` to change the display name shown in the UI, or rename the `.yaml` file to change the profile ID.

`config.yaml`

```yaml
version: 4
```

`settings.yaml`

```yaml
ui:
  color_mode: system
terminal:
  color_mode: dark
  font_size: 14
```

`defaults.yaml`

```yaml
user: demo
auth:
  method: key
  key_files:
    - ./keys/demo_ed25519
```

`profiles/development.yaml`

```yaml
name: Development
host: dev.example.com
tags:
  - web
  - development
```

`profiles/staging.yaml`

```yaml
name: Staging
host: staging.example.com
port: 2222
tags:
  - web
  - staging
```

These are example destinations and credentials. Substitute your server and key file.

## Startup, reload, and file writes

At startup, Bartizan creates `config.yaml` with only `version: 4` if the file does not exist. Bartizan creates `settings.yaml` when you first save app settings and `profiles/` when you first save a profile. You can add `settings.yaml` or `defaults.yaml` at any time.

When an existing configuration directory has `config.yaml` with `version: 2` or `version: 3`, Bartizan converts the directory in place to version 4 at startup before loading. Bartizan validates the converted configuration before writing any file and writes `config.yaml` with `version: 4` last. For version 3, Bartizan renames `host_keys` to `trust` in `defaults.yaml` and `profiles/<id>.yaml`, keeps pinned keys and unknown-host behavior, and leaves `settings.yaml` unchanged. Bartizan discards any `trust` field that version 3 ignored. For version 2, Bartizan writes `trust` directly, and shared terminal defaults take precedence over app settings, including the font that Console uses for its interface. Each version 2 profile keeps its effective host and inherits its name from the shared label if it has no label of its own. Conversion writes full files and drops comments, formatting, and unknown keys in each file it writes. If conversion fails, Bartizan stops startup.

At startup, Bartizan validates each YAML file against its schema and skips invalid files in full. Empty and comment-only `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` files count as empty maps, and those files ignore unknown keys. Bartizan logs unreadable files and directories. In the desktop app, startup failures open one warning dialog listing the failures, with **Quit** as the default and **Continue** to keep going. Continuing uses the valid files that loaded, and saving settings afterwards can overwrite a damaged or unreadable `settings.yaml`.

After editing files on disk, choose **Reload Configuration** in Connect. If any file fails to read or validate during reload, Bartizan keeps the previous configuration active. Otherwise app settings apply immediately, and connection settings take effect on subsequent connections.

UI editors validate changes before saving and name the affected fields in validation errors. Each editor writes only its own file, `settings.yaml` for app settings or `profiles/<id>.yaml` for a profile. Bartizan creates new files directly. For an existing file, it writes a temporary file in the same directory and renames it over the original. Each whole-file write serializes validated data without wrapping long values and drops comments, formatting, and unknown keys in that file. Saving a profile in the UI keeps its YAML-configured `tabs` and `default_tab` intact. Bartizan preserves file permissions and symlinks. If a profile's own file changes on disk after its form opens, reopen the form before saving. Changes to other files do not invalidate an open draft.

## App settings

App settings sit at the top level of `settings.yaml` under `ui`, `terminal`, and `remote_sessions`, with no `version` key.

| Setting | Default | Accepted values |
| --- | --- | --- |
| `ui.theme` | `rail` | `rail`, `tabs`, `console` |
| `ui.color_mode` | `system` | `dark`, `light`, `system` |
| `ui.font` | `Inter` | Font family, or `""` for the system font |
| `ui.focus_outlines` | `auto` | `auto` or `always` |
| `terminal.color_mode` | `dark` | `match`, `light`, `dark` |
| `terminal.font` | `JetBrains Mono` | Font family, or `""` for system monospace |
| `terminal.font_size` | `13` | Integer from 8 to 32 |
| `terminal.ligatures` | `true` | Boolean |
| `terminal.webgl` | `true` | Boolean |
| `terminal.scrollback` | `5000` | Integer from 0 to 100000 lines |
| `remote_sessions` | `true` | Boolean. Discover tmux, screen, and Herdr sessions on the host |

Console uses `terminal.font` for its interface as well. `ui.font` applies to the Rail and Tabs themes. `terminal.color_mode` is app-wide and lives only in `settings.yaml`. In **Settings**, the **Terminal** section includes **Scrollback** alongside the other terminal settings. Changes to scrollback apply when you open a new terminal.

## Defaults and profiles

`defaults.yaml` accepts only `user`, `port`, `auth`, `trust`, and `ssh` at the root. `profiles/<id>.yaml` accepts `name`, `host`, `tags`, `tabs`, and `default_tab`, plus overrides for every `defaults.yaml` field, `remote_sessions`, and the per-profile `terminal` settings.

| Field | Files | Behavior |
| --- | --- | --- |
| `name` | `profiles/<id>.yaml` | Display name, defaulting to the profile ID |
| `host` | `profiles/<id>.yaml` | Required when connecting. Accepts an ASCII or internationalized hostname, an IPv4 address, or an IPv6 address |
| `tags` | `profiles/<id>.yaml` | List of search tags. Bartizan trims tags and deduplicates them without regard to case |
| `tabs` | `profiles/<id>.yaml` | YAML-only mapping of saved tabs for the profile. See [Saved tabs](#saved-tabs) |
| `default_tab` | `profiles/<id>.yaml` | YAML-only key from `tabs` to open when connecting to an empty profile. See [Saved tabs](#saved-tabs) |
| `user` | `defaults.yaml`, `profiles/<id>.yaml` | Remote account, which may contain spaces or `@`. An omitted field inherits the shared user. An empty string or `null` uses the local account name |
| `port` | `defaults.yaml`, `profiles/<id>.yaml` | Integer from 1 to 65535, defaulting to `22` |
| `auth` | `defaults.yaml`, `profiles/<id>.yaml` | Authentication settings. See [Authentication](#authentication) |
| `trust` | `defaults.yaml`, `profiles/<id>.yaml` | Host key pins and unknown-host behavior. See [Host keys](#host-keys) |
| `ssh` | `defaults.yaml`, `profiles/<id>.yaml` | Canonical OpenSSH options. See [OpenSSH options](#openssh-options) |
| `terminal.font` | `profiles/<id>.yaml` | Override `terminal.font` from `settings.yaml` |
| `terminal.font_size` | `profiles/<id>.yaml` | Override `terminal.font_size` from `settings.yaml`, from 8 to 32 |
| `terminal.ligatures` | `profiles/<id>.yaml` | Override `terminal.ligatures` from `settings.yaml` |
| `terminal.webgl` | `profiles/<id>.yaml` | Override `terminal.webgl` from `settings.yaml` |
| `terminal.scrollback` | `profiles/<id>.yaml` | Override `terminal.scrollback` from `settings.yaml`, from 0 to 100000 lines |
| `remote_sessions` | `profiles/<id>.yaml` | Override `remote_sessions` from `settings.yaml` |

Paths in `auth.key_files`, `auth.agent`, `auth.password.file`, `auth.passphrase.file`, and `tabs.<id>.password.file` resolve relative to the configuration root directory, including inside `profiles/<id>.yaml`. `~` and `~/` expand to your home directory. Environment variables are not expanded. `tabs.<id>.directory` is instead a remote path on the SSH host.

### Inheritance and resets

Direct connections inherit built-in defaults, then `defaults.yaml` for connection fields and `settings.yaml` for terminal settings and `remote_sessions`. Saved profiles inherit those same layers, then their own `profiles/<id>.yaml`.

Nested mappings merge by field. Omitting a key inherits from the lower layer. Set an individual field such as `port` or `ssh.ConnectTimeout` to `null` to use its built-in or OpenSSH default. Sections such as `ssh` and `auth` must be mappings. Choosing **Built-in** saves `null`. Choosing **Reset** for a field in the profile editor deletes that key from `profiles/<id>.yaml` so the profile inherits again.

List fields, `auth.key_files` and `trust.pinned`, replace inherited lists in full, and an empty list `[]` clears an inherited list. `auth.password` and `auth.passphrase` replace inherited credentials atomically as a whole.

## Authentication

Set `auth.method` to choose how OpenSSH authenticates.

| Method | Behavior |
| --- | --- |
| `auto` | Default. Try public keys, keyboard-interactive, then password. A configured password moves password ahead of keyboard-interactive. |
| `agent` | Use keys from the SSH agent only. |
| `key` | Use the files in `auth.key_files` only. At least one file is required. |
| `password` | Use password authentication. |
| `keyboard-interactive` | Answer the server's interactive prompts. |

`auth.key_files` is a list of private key paths. In `auto` mode, listing files restricts the keys offered to those files. When `auth.key_files` is empty or omitted in `auto` mode, OpenSSH uses its default identity files and agent.

`auth.agent` selects the SSH agent. It defaults to `true`, which uses the agent from `SSH_AUTH_SOCK`. Set it to `false` to disable the agent, or set a socket path string. The `agent` authentication method cannot use `false`.

### Passwords and passphrases

`auth.password` and `auth.passphrase` each accept `prompt` or a single-key mapping containing `file` or `literal`. `file` and `literal` are mutually exclusive.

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

`prompt` is the default, and setting `auth.password` or `auth.passphrase` to `null` restores `prompt`. File sources must contain a single UTF-8 line, and one trailing newline is stripped. Credentials have a maximum length of 1023 UTF-8 bytes and cannot contain NUL, CR, or LF.

Bartizan supplies a configured password or passphrase once per connection for its matching OpenSSH prompt. Retries and other prompts come to you. Keyboard-interactive prompts are answered interactively. Literal credentials sit in plain text in your YAML files, and Bartizan redacts them from renderer state, the form, and the command preview.

## Host keys

Bartizan verifies SSH host keys using full plain OpenSSH public keys and ignores system and user SSH configuration and known hosts.

Set `trust.pinned` to a YAML list of full plain OpenSSH public keys, one per entry, such as `ssh-ed25519` followed by a valid base64 key. Optional comments do not affect trust. OpenSSH checks configured public keys with `ssh-keygen`. A profile's `trust.pinned` replaces any list inherited from `defaults.yaml`. Both `[]` and `null` clear inherited pins.

```yaml
trust:
  pinned:
    - "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
```

When effective pinned keys exist, Bartizan enforces them first regardless of `trust.on_unknown`, including `ignore`. Any matching pinned key passes, and a mismatch fails before sign-in. Host key verification accepts plain OpenSSH host keys and rejects host certificates.

Without effective pinned keys, `trust.on_unknown` controls verification.

| Value | Behavior |
| --- | --- |
| `ask` | Default. Show the host and full public key, then save it to `trust.pinned` in the profile when you choose **Trust and Save**. |
| `accept-new` | Save the offered public key to `trust.pinned` in the profile automatically. |
| `reject` | Require a pinned public key and reject unknown hosts. |
| `ignore` | Skip host key checking and do not save public keys. |

On one-off connections without effective pinned keys, both `ask` and `accept-new` prompt for **Trust Once** each time and never save a key. Saving an accepted public key to a profile uses the ordinary profile writer for `profiles/<id>.yaml`, which keeps each key on one line and drops comments, formatting, and unknown keys. If saving the profile fails, host key verification fails before sign-in.

If a host key changes, verify the new public key through a separate channel. For a saved profile, go to **Home**, choose **Edit Host Keys** for the failed connection, update **Public Keys**, save the profile, and reconnect. For a one-off connection with inherited pins, edit `defaults.yaml` and choose **Reload Configuration**.

Read a server's public host key locally on that server.

```sh
cat /etc/ssh/ssh_host_ed25519_key.pub
```

## OpenSSH options

Bartizan starts OpenSSH with `-F none` and ignores system and user SSH configuration and known hosts. The `ssh` mapping accepts only these canonical OpenSSH options.

| Option | Accepted values | Bartizan default |
| --- | --- | --- |
| `ConnectTimeout` | Nonnegative integer seconds or OpenSSH duration, such as `5m` | `15` |
| `ServerAliveInterval` | Nonnegative integer seconds or OpenSSH duration, such as `5m` | `30` |
| `ServerAliveCountMax` | Nonnegative integer | `3` |
| `ForwardAgent` | Boolean | `false` |
| `Compression`, `TCPKeepAlive` | Boolean | OpenSSH default |
| `AddressFamily` | `any`, `inet`, `inet6` | OpenSSH default |
| `LogLevel` | Value accepted by your installed OpenSSH | OpenSSH default |
| `HostKeyAlgorithms` | Single-line OpenSSH algorithm list | `-*-cert*` when using the host key helper, otherwise OpenSSH default |
| `KexAlgorithms`, `Ciphers`, `MACs`, `PubkeyAcceptedAlgorithms` | Single-line OpenSSH algorithm list | OpenSSH default |

Your installed OpenSSH checks these options when you save a profile in the editor or connect. Setting an option to `null`, or an algorithm list to `""`, keeps the default in the table. Bartizan passes explicit `HostKeyAlgorithms` values to OpenSSH unchanged. Relative lists such as `+ssh-rsa` can reenable host certificates. If OpenSSH selects a certificate, host key verification fails.

## Saved tabs

Profiles can define optional `tabs` and `default_tab` fields in `profiles/<id>.yaml`. Both are YAML-only. The profile editor does not display or edit them, and saving other profile fields leaves them unchanged.

`tabs` is a mapping whose keys follow profile ID syntax: letters, digits, `_`, and `-`, excluding `__proto__`. Each entry requires `type` (`terminal`, `vnc`, `browser`, or `application`) and accepts an optional single-line `name` without control characters, defaulting to the tab key. `default_tab` references one key in `tabs` to open when you connect to the profile with no items open. An unknown `default_tab` key makes the profile file invalid.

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

If you change a profile's SSH host, user, or port, close its saved tabs and reconnect before launching saved tabs at the new destination.

In the browser server (`bartizan serve`), only `terminal` tabs are offered. When `default_tab` points to a desktop-only tab (`vnc`, `browser`, or `application`), selecting an empty profile opens a normal shell.

### Terminal tabs

| Field | Default | Behavior |
| --- | --- | --- |
| `directory` | Remote login directory | Remote path without control characters or `$` environment variable expansion. `~` and `~/` expand to the remote user's home directory, and relative paths resolve from the remote login directory. |
| `command` | Interactive shell | Non-empty command string without NUL bytes, run with `sh` inside the remote login shell environment. When `directory` is set without `command`, Bartizan changes into `directory` and starts an interactive shell. |
| `reconnect` | `manual` when `command` is set, `restart` for shells | `manual` leaves an interrupted tab closed after SSH reconnects until you reconnect it or open the saved tab again. `restart` starts the tab again when an interrupted SSH connection reconnects. |

### VNC tabs

Saved `vnc` tabs are available in the desktop app only.

| Field | Default | Behavior |
| --- | --- | --- |
| `host` | `localhost` | Hostname, IPv4, or IPv6 address resolved by the SSH host. |
| `port` | `5900` | Integer from 1 to 65535. |
| `username` | Prompted if needed | Optional single-line username without control characters. |
| `password` | `prompt` | Accepts `prompt`, `{ file: <path> }`, or `{ literal: <value> }`. Uses the same configuration-root-relative path rules (`~` and `~/` expanded, no environment variables), single-line UTF-8 check, and 1023-byte limit as `auth.password`. |
| `scaling` | `zoom` when `zoom` is set, otherwise `fit` | `fit`, `resize`, or `zoom`. |
| `zoom` | `100` | Integer from 10 to 500 percent. Setting `zoom` without `scaling` selects `zoom` scaling. |
| `view_only` | `false` | Boolean. |
| `dot_cursor` | `false` | Boolean. |
| `quality` | `6` | Integer from 0 to 9. |
| `compression` | `2` | Integer from 0 to 9. |

Literal VNC passwords sit in plain text in your YAML files. Bartizan excludes VNC credentials from profile and draft snapshots, and sends configured sign-in credentials to the Electron VNC viewer only with the first read of each attempt.

### Browser and application tabs

Saved `browser` and `application` tabs are available in the desktop app only. All `url` values must use `http://` or `https://` and cannot include URL userinfo (`user:pass@`).

- `browser` requires `url` and opens it as an ordinary tab in the connection's browser.
- `application` requires either `url` or `builtin`, never both.
  - `url` opens the page in a dedicated single-tab browser with no address bar and no special clipboard read privileges.
  - `builtin` accepts `vscode` or `t3` to launch the built-in Visual Studio Code or T3 Code remote application.
