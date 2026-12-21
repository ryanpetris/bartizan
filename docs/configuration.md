[Documentation](README.md) · [Project home](../README.md)

# Configuration

Bartizan keeps `config.yaml` and `ssh/known_hosts` in its application data directory. On Linux, that is `$XDG_CONFIG_HOME/bartizan`, or `~/.config/bartizan` by default. On macOS, it is Bartizan's directory under `~/Library/Application Support/`. `BARTIZAN_DATA_DIR` selects a different data directory.

Start with `bartizan --config ./config.yaml` to choose another file. `--config` selects only the YAML file and leaves the data directory unchanged. The command-line path resolves against your working directory, and Bartizan creates a missing file with `version: 1`.

A second launch focuses the existing instance. Quit the running instance before starting with a different configuration.

The desktop app runs browser sessions in memory with HTTP caching disabled. On Linux, Electron puts its disposable files under `$XDG_CACHE_HOME/bartizan`, or `~/.cache/bartizan` by default. On macOS, it uses `~/Library/Caches/app.bartizan.desktop`. Each data directory has its own `electron-<hash>` subdirectory there. With Bartizan closed, you can delete that subdirectory without losing profiles or SSH trust decisions.

## File Structure

The top-level fields are `version`, `settings`, `defaults`, and `profiles`. Only `version` is required, and it must be `1`. Bartizan skips invalid settings, unknown fields, invalid list entries, and malformed profiles. It names skipped items in Errors. Invalid YAML or an unsupported version prevents reload and keeps the previous configuration active. UI editors validate changes, while unrelated edits preserve ignored YAML.

```yaml
version: 1
settings:
  appearance: system
  terminalAppearance: dark
  terminalFontSize: 14
defaults:
  username: demo
  auth:
    method: key
    identity_files: [./keys/demo_ed25519]
profiles:
  development:
    label: Development
    host: dev.example.com
    tags: [web, development]
  staging:
    label: Staging
    host: staging.example.com
    port: 2222
    tags: [web, staging]
```

These are example destinations and credentials. Substitute your server and key file.

Profiles inherit built-in defaults, then `defaults`, then their own fields. Nested mappings merge by field. Lists replace inherited lists; an empty list clears one. A credential source replaces the entire inherited credential source.

Profile IDs use letters, digits, `_` and `-`; `__proto__` is not allowed. Tags belong to profiles, not defaults. Tags are trimmed and deduplicated without regard to case.

After editing the file, choose **Reload Configuration** in Connect. Connection settings take effect on subsequent connections. App settings apply on reload. Saving through the UI edits the YAML document and retains comments, though formatting may change. If the file changed after a profile form opened, reopen the form before saving.

## App Settings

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
| `remoteSessionIntegration` | `true` | Discover tmux, screen and Herdr sessions on the host |

Console uses `terminalFont` for its interface as well; `interfaceFont` applies to the other themes.

## Connection Fields

The fields below work in `defaults` or an individual profile, except `tags`.

| Field | Behavior |
| --- | --- |
| `label` | Display name; otherwise the profile ID or direct connection's host |
| `host` | Required when connecting. Accepts an ASCII or internationalized hostname, an IPv4 address, or an IPv6 address |
| `username` | Remote account, which may contain spaces or `@`. When omitted or empty, OpenSSH uses the local account name |
| `port` | Integer from 1 to 65535; default 22 |
| `tags` | List of search tags, only in profiles |
| `terminal.font` | Override the global terminal font |
| `terminal.font_size` | Override the global size, from 8 to 32 |
| `terminal.ligatures` | Override the global ligature setting |
| `terminal.webgl` | Override the global WebGL setting |
| `remote_sessions` | Boolean; overrides the global remote sessions setting |
| `terminal.scrollback` | Integer from 0 to 100000; default 5000 lines |

Key, agent socket and credential file paths resolve relative to the configuration file. `~` and `~/` expand to your home directory. Environment variables are not expanded.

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
password: {source: prompt}
```

```yaml
password: {source: file, path: ./secrets/password}
```

```yaml
password: {source: literal, value: example-password}
```

Prompting is the default. File sources must contain a single UTF-8 line; one trailing newline is stripped. Credentials have a maximum length of 1023 UTF-8 bytes and cannot contain NUL, CR or LF.

Bartizan supplies a configured password or passphrase once per connection for its matching OpenSSH prompt. Retries and other prompts come to you. Keyboard-interactive prompts are answered interactively. Literal credentials are plain text in your YAML file, but are redacted from renderer state, the form and command preview.

## Host Keys

`host_keys.policy` controls unpinned connections:

| Policy | Behavior |
| --- | --- |
| `ask` | Default. Ask before trusting an unknown key. |
| `strict` | Require a key already in Bartizan's trust store. |
| `accept-new` | Trust unknown keys automatically; reject changed keys. |
| `off` | Disable normal host key checking. |

Bartizan keeps accepted keys in `ssh/known_hosts` inside its application data directory. It does not use your user or system known-hosts files.

Set `host_keys.fingerprints` to a list of `SHA256:` fingerprints or `host_keys.public_keys` to a list of single-line plain public keys supported by your installed OpenSSH, with an optional comment. Bartizan preserves comments without using them for matching. It excludes certificates, known-hosts entries, and private keys. An entirely invalid pin list inherits defaults, while an explicit `[]` clears that list. With no effective pins, normal host key policy applies.

Either nonempty list enables pinning, takes precedence over the policy and bypasses the trust store. A match in either list is sufficient. Each list inherits independently and replaces its inherited list when specified. Set both lists to `[]` to clear all inherited pins.

```yaml
host_keys:
  public_keys:
    - ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA example
  fingerprints: []
```

Obtain public keys or fingerprints through a trusted channel. On the server, an administrator can inspect a public host key with:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
```

Read `/etc/ssh/ssh_host_ed25519_key.pub` on the server to obtain its public key. Public keys remain in the configuration; Bartizan derives their SHA256 fingerprints internally for verification.

Pins support plain public host keys, not host certificates. If the server offers several key types, `ssh.HostKeyAlgorithms` can select the type you pinned.

## OpenSSH Options

Bartizan starts OpenSSH with `-F none`, so neither user nor system SSH configuration applies. The `ssh` mapping accepts only these options:

| Option | Accepted values | Bartizan default |
| --- | --- | --- |
| `ConnectTimeout` | Nonnegative integer seconds or OpenSSH duration, such as `5m` | `15` |
| `ServerAliveInterval` | Nonnegative integer seconds or OpenSSH duration, such as `5m` | `30` |
| `ServerAliveCountMax` | Nonnegative integer | `3` |
| `ForwardAgent` | Boolean | `false` |
| `Compression`, `TCPKeepAlive` | Boolean | OpenSSH default |
| `AddressFamily` | `any`, `inet`, `inet6` | OpenSSH default |
| `LogLevel` | Value accepted by your installed OpenSSH | OpenSSH default |
| `KexAlgorithms`, `Ciphers`, `MACs`, `HostKeyAlgorithms`, `PubkeyAcceptedAlgorithms` | Single-line OpenSSH algorithm list | OpenSSH default |

Your installed OpenSSH checks these options on load and save. Algorithm lists accept a single-line OpenSSH value, and an empty string retains the OpenSSH default.
