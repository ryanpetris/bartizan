[Documentation](README.md) · [Project home](../README.md)

# Configuration

Bartizan reads `config.yaml` along with optional `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` files from its configuration directory. By default, that directory is the application data directory. On Linux, it is `$XDG_CONFIG_HOME/bartizan`, or `~/.config/bartizan` when `XDG_CONFIG_HOME` is unset. On macOS, it is Bartizan's directory under `~/Library/Application Support/`. `BARTIZAN_DATA_DIR` selects a different data directory.

Pass `--config DIR` to `bartizan` or `bartizan serve` to use a different configuration directory, such as `bartizan --config ./config` or `bartizan serve --config ./config`. The `--config` path resolves against your working directory. `--config` selects where Bartizan reads and writes all YAML configuration files, including saved profiles and their host keys. The desktop app's single-instance lock stays tied to the application data directory, including when `BARTIZAN_DATA_DIR` is set.

At startup, Bartizan creates `config.yaml` with only `version: 2` if the file does not exist. Bartizan creates `settings.yaml` when you first save app settings and `profiles/` when you first save a profile. You can add `settings.yaml` or `defaults.yaml` at any time.

A second desktop launch focuses the existing instance for that data directory. Quit the running instance before starting with a different configuration directory, or set `BARTIZAN_DATA_DIR` for a separate instance. On Linux, Electron keeps its lock files under `$XDG_RUNTIME_DIR/bartizan` or, if the runtime directory is unset, `~/.cache/bartizan`. On macOS, it keeps them in the Electron cache directory.

The desktop app runs browser sessions in memory with HTTP caching disabled. On Linux, Electron puts its disposable files under `$XDG_CACHE_HOME/bartizan`, or `~/.cache/bartizan` by default. On macOS, it uses `~/Library/Caches/app.bartizan.desktop`. Each data directory has its own `electron-<hash>` subdirectory there. With Bartizan closed, you can delete that subdirectory without losing settings or profiles.

## Directory Layout

The configuration directory holds four kinds of YAML files.

- `config.yaml` holds only `version` at the top level. `version` is required and must be `2`.
- `settings.yaml` is optional and holds app settings at the top level, with no `version` key.
- `defaults.yaml` is optional and holds direct connection fields at the top level, with no wrapper mapping. Both direct connections and saved profiles inherit from it.
- `profiles/<id>.yaml` is optional and holds one saved profile per `.yaml` file directly under `profiles/`, with profile fields at the top level and no wrapper mapping.

The filename without `.yaml` supplies the profile ID. Profile IDs accept letters, digits, `_`, and `-`, and `__proto__` is not allowed. Edit `label` to change the display name shown in the UI, or rename the `.yaml` file to change the profile ID.

`config.yaml`

```yaml
version: 2
```

`settings.yaml`

```yaml
appearance: system
terminalAppearance: dark
terminalFontSize: 14
```

`defaults.yaml`

```yaml
username: demo
auth:
  method: key
  identity_files:
    - ./keys/demo_ed25519
```

`profiles/development.yaml`

```yaml
label: Development
host: dev.example.com
tags:
  - web
  - development
```

`profiles/staging.yaml`

```yaml
label: Staging
host: staging.example.com
port: 2222
tags:
  - web
  - staging
```

These are example destinations and credentials. Substitute your server and key file.

Direct connections inherit built-in defaults, then `defaults.yaml`. Saved profiles inherit built-in defaults, then `defaults.yaml`, then their own `profiles/<id>.yaml`. Nested mappings merge by field. Lists replace inherited lists, and an empty list `[]` clears an inherited list. A credential source replaces the entire inherited credential source.

Tags belong only in profile files, not in `defaults.yaml`. Bartizan trims tags and deduplicates them without regard to case.

At startup, Bartizan validates each YAML file against its schema and skips invalid files in full. Empty and comment-only `settings.yaml`, `defaults.yaml`, and `profiles/<id>.yaml` files count as empty maps, and those files ignore unknown keys. Bartizan logs unreadable files and directories. In the desktop app, startup failures open one warning dialog listing the failures, with **Quit** as the default and **Continue** to keep going. Continuing uses the valid files that loaded, and saving settings afterwards can overwrite a damaged or unreadable `settings.yaml`.

After editing files on disk, choose **Reload Configuration** in Connect. If any file fails to read or validate during reload, Bartizan keeps the previous configuration active. Otherwise, app settings apply immediately and connection settings take effect on subsequent connections.

UI editors validate changes before saving and name the affected fields in validation errors. Each editor writes only its own file, `settings.yaml` for app settings or `profiles/<id>.yaml` for a profile. Bartizan creates new files directly. For an existing file, it writes a temporary file in the same directory and renames it over the original. Each save serializes validated data with the `yaml` package defaults, writes the whole file, and drops comments, formatting, and unknown keys in that file. Bartizan preserves file permissions and symlinks. If a profile's own file changes on disk after its form opens, reopen the form before saving. Changes to other files do not invalidate an open draft.

## App Settings

App settings sit at the top level of `settings.yaml`, with no `version` key.

| Setting | Default | Accepted values |
| --- | --- | --- |
| `appearance` | `system` | `dark`, `light`, `system` |
| `terminalAppearance` | `dark` | `match`, `light`, `dark` |
| `theme` | `rail` | `rail`, `tabs`, `console` |
| `interfaceFont` | `Inter` | Font family, or `""` for the system font |
| `terminalFont` | `JetBrains Mono` | Font family, or `""` for system monospace |
| `terminalFontSize` | `13` | Integer from 8 to 32 |
| `terminalLigatures` | `true` | Boolean |
| `terminalWebgl` | `true` | Boolean |
| `alwaysShowFocusOutlines` | `false` | Boolean |
| `remoteSessionIntegration` | `true` | Discover tmux, screen, and Herdr sessions on the host |

Console uses `terminalFont` for its interface as well, while `interfaceFont` applies to the other themes.

## Connection Fields

The fields below work at the top level of `defaults.yaml` or any `profiles/<id>.yaml` file, except `tags`, which belongs only in profile files.

| Field | Behavior |
| --- | --- |
| `label` | Display name, defaulting to the profile ID or the direct connection host |
| `host` | Required when connecting. Accepts an ASCII or internationalized hostname, an IPv4 address, or an IPv6 address |
| `username` | Remote account, which may contain spaces or `@`. When omitted or empty, OpenSSH uses the local account name |
| `port` | Integer from 1 to 65535, defaulting to 22 |
| `tags` | List of search tags, allowed only in profile files |
| `terminal.font` | Override the global terminal font |
| `terminal.font_size` | Override the global size, from 8 to 32 |
| `terminal.ligatures` | Override the global ligature setting |
| `terminal.webgl` | Override the global WebGL setting |
| `remote_sessions` | Boolean that overrides the global remote sessions setting |
| `terminal.scrollback` | Integer from 0 to 100000, defaulting to 5000 lines |

Key, agent socket, and credential file paths resolve relative to the configuration root directory, even inside `profiles/<id>.yaml`. `~` and `~/` expand to your home directory. Environment variables are not expanded.

## Authentication

Set `auth.method` to choose how OpenSSH authenticates:

| Method | Behavior |
| --- | --- |
| `auto` | Default. Try public keys, keyboard-interactive, then password. A configured password moves password ahead of keyboard-interactive. |
| `agent` | Use keys from the SSH agent only. |
| `key` | Use the files in `identity_files` only. At least one file is required. |
| `password` | Use password authentication. |
| `keyboard-interactive` | Answer the server's interactive prompts. |

`auth.identity_files` is a list of private key paths. In `auto` mode, listing files restricts the keys offered to those identities; otherwise OpenSSH uses its default identity files and agent.

`auth.agent` selects an agent socket. Omit it or use `SSH_AUTH_SOCK` for the environment's agent, provide a socket path, or use `none` to disable it. The `agent` method cannot use `none`.

### Passwords and Passphrases

`auth.password` and `auth.passphrase` each accept one of these mappings:

```yaml
auth:
  password:
    source: prompt
```

```yaml
auth:
  password:
    source: file
    path: ./secrets/password
```

```yaml
auth:
  password:
    source: literal
    value: "example-password"
```

Prompting is the default. File sources must contain a single UTF-8 line; one trailing newline is stripped. Credentials have a maximum length of 1023 UTF-8 bytes and cannot contain NUL, CR, or LF.

Bartizan supplies a configured password or passphrase once per connection for its matching OpenSSH prompt. Retries and other prompts come to you. Keyboard-interactive prompts are answered interactively. Literal credentials sit in plain text in your YAML files, and Bartizan redacts them from renderer state, the form, and the command preview.

## Host Keys

Bartizan verifies SSH host keys using full plain OpenSSH public keys and ignores system and user SSH configuration and known hosts.

Set `host_keys.public_keys` to a YAML list of full plain OpenSSH public keys, one per entry, such as `ssh-ed25519` followed by a valid base64 key. Optional comments do not affect trust. OpenSSH checks configured public keys with `ssh-keygen`. A profile's `host_keys.public_keys` replaces any list inherited from `defaults.yaml`, and `[]` clears inherited keys.

```yaml
host_keys:
  public_keys:
    - "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
```

When effective public keys exist, they override all `host_keys.policy` values including `off`. Any matching public key passes, and a mismatch fails before sign-in. Host key verification supports plain host keys, not host certificates.

Without effective public keys, `host_keys.policy` controls verification.

| Policy | Behavior |
| --- | --- |
| `ask` | Default. Show the host and full public key, then save it to the profile when you choose **Trust and Save**. |
| `accept-new` | Save the offered public key to the profile automatically. |
| `strict` | Require a configured public key. |
| `off` | Skip host key checking and do not save public keys. |

On one-off connections without configured public keys, both `ask` and `accept-new` prompt for **Trust Once** each time and never save a key. Saving an accepted public key to a profile uses the ordinary profile writer for `profiles/<id>.yaml`, which serializes the validated profile with the `yaml` package defaults and drops comments, formatting, and unknown keys. If saving the profile fails, host key verification fails before sign-in.

If a host key changes, verify the new public key through a separate channel. For a saved profile, go to **Home**, choose **Edit Host Keys** for the failed connection, update **Public Keys**, save the profile, and reconnect. For a one-off connection with inherited keys, edit `defaults.yaml` and choose **Reload Configuration**.

Read a server's public host key locally on that server.

```sh
cat /etc/ssh/ssh_host_ed25519_key.pub
```

## OpenSSH Options

Bartizan starts OpenSSH with `-F none` and ignores system and user SSH configuration and known hosts. The `ssh` mapping accepts only these options:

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

Your installed OpenSSH checks these options when you save a profile in the editor or connect. An empty string keeps the default in the table. Bartizan passes explicit `HostKeyAlgorithms` values to OpenSSH unchanged. Relative lists such as `+ssh-rsa` can reenable host certificates. If OpenSSH selects a certificate, host key verification fails.
