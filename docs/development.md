[Documentation](README.md) · [Project home](../README.md)

# Development

## Run From Source

Use Linux or macOS with Node.js 24 or newer, npm, stable Rust with Cargo, Python, make, and a C/C++ compiler. On macOS, install Xcode Command Line Tools with `xcode-select --install`. On Linux, Electron needs the desktop libraries listed in [the rig image](../packaging/rig.Dockerfile) and a working Chromium sandbox.

From a checkout:

```sh
npm ci
npm start
```

`npm ci` installs the lockfile's dependency versions and downloads the development Electron runtime with `install-electron`. `npm run core` builds `bartizan-core` from the Cargo lockfile and embeds the remote Python helper archive. `npm start` builds the app and launches it. Pass `--config` to use a separate configuration directory.

```sh
npm start -- --config ./demo-config
```

For development with automatic updates:

```sh
npm run dev
```

Vite serves the renderer on loopback with React Fast Refresh and CSS updates, including styles in overlays. Component edits can preserve React state; edits outside refresh boundaries reload the renderer. Preload edits also reload the renderer. Edits to the Electron main process, Rust backend (`backend/`), or remote Python helper (`src/main/remote-helper/`) rebuild `bartizan-core` when needed, restart Electron, and disconnect live sessions. Renderer reloads keep Electron and `bartizan-core` running.

Pass application arguments after an extra separator, for example `npm run dev -- -- --config ./demo-config`. `npm start`, `npm run build`, and packaging use the production build.

The app uses one instance per application data directory. For an isolated development instance, set `BARTIZAN_DATA_DIR` to a separate directory before launching. `--config` selects only the configuration directory, leaving the single-instance lock tied to the data directory.

## Checks

`npm test` and `make check` require OpenSSH's `ssh-keygen` and an `openssl` command that can generate Ed25519 keys.

```sh
npm run typecheck
npm test
cargo test --locked --manifest-path backend/Cargo.toml
npx tsx --test tests/config.test.ts
npm run rigs -- smoke
```

TypeScript checks the source without emitting files. `npm test` builds `bartizan-core`, runs the Rust test suite with `cargo test`, and runs TypeScript unit tests with Node's test runner through `tsx`, which loads helper source files for helper tests; run a single TypeScript file with the `npx tsx` command above. The `ssh-backend` and `files` rigs test `bartizan-core` against a local SSH server with SFTP.

Run all rigs or select them by filename without `.mjs`:

```sh
npm run rigs
npm run rigs -- connect profiles order
npm run rigs -- --docker integration
npm run rigs -- --docker vnc
```

Rigs run under Xvfb and drive Electron with Playwright. The `web` rig starts `bartizan-core serve` through both `node out/main/server.cjs` and Electron's `serve` entry point without a display, then drives Chromium against each to exercise the terminal, SFTP, and configuration backend. It requires `chromium`; `BARTIZAN_CHROMIUM` can select its executable. They use temporary configuration and application data directories. Some start an isolated SSH server; the network rig starts a Docker container. The runner builds the app first unless `--no-build` or `BARTIZAN_EXECUTABLE` is set.

The `vnc` rig uses real TigerVNC servers and a Tk desktop that records input with its modifier state and remote clipboard observations, changes its pixels, and takes the pointer shape the rig gives it. The rig uses `xclip` to set the remote clipboard. One server accepts remote resizing and the other refuses it. Isolated user, network, and mount namespaces contain the SSH server and both VNC destinations. A private `/tmp` keeps X sockets and locks separate from other runs. A Unix-socket bridge exposes only SSH to Electron, so neither remote loopback nor the non-loopback VNC destination is directly reachable by the desktop. It requires Linux user/network/mount namespaces, `unshare`, `mount`, `ip`, TigerVNC, `xclip`, Python Tk, and Chromium. The rig image includes these tools. It runs with remote session integration disabled and checks that no helper starts. The fixture tests no authentication and VNC password authentication, not every security type supported by noVNC. Its SSH server denies PTYs; terminal behavior is covered by the other rigs. The rig reads the X screen to check that the VNC menu stays drawn in place, frame by frame, as a submenu opens beside it, and does so again in a short window at a high application zoom, where the submenu scrolls. The rig and native Linux package checks read the bundled noVNC notices from the application payload.

The `dev` rig runs `npm run dev` in a temporary source copy and edits that copy to check component and CSS updates, font loading, renderer reloads, and Electron restarts. It slows the overlays' requests to check that menus, tooltips, and dialogs stay styled while the app renders and while updated stylesheets load. On restart, it uses `flock` to wait for the previous Electron process to release the profile and debugging port.

The `popouts` rig runs against a local SSH server to verify desktop pop-out live view handoff, focus, return on close, and the absence of a preload API. Run it with `npm run rigs -- popouts` or `npm run rigs -- --docker popouts`.

A local run needs `xvfb-run` and each selected rig's required tools. If a command is missing, the runner names it, continues with the other rigs and reports failure.

`--docker` installs dependencies and builds the application inside `packaging/rig.Dockerfile`, then runs the selected rigs there. The image has its own dependencies and output. Packaged runs mount only the executable's directory. The network rig runs on the host because it manages its own container. The Docker rig invocation enables the privileges needed for Chromium's sandbox inside the container. When `vnc` is selected, it also uses `apparmor=unconfined` for that container because Docker's default AppArmor profile denies the fixture's private mounts. When `connect` is selected, it also adds `NET_ADMIN` to assign a link-local IPv6 address to the container's loopback interface before dropping to the `node` user. The rig connects using that interface scope even when the host has no link-local IPv6 address. Outside Docker, `connect` runs that check when a link-local IPv6 address is available.

The runner uses software WebGL by default. Set `BARTIZAN_RIG_SOFTWARE_GL=0` to use the normal graphics backend.

## Screenshots

```sh
npm run screenshots
```

This regenerates `docs/images/bartizan.png`, the animated screenshot in the README, which shows the Rail, Tabs, and Console themes in turn. Docker installs dependencies, builds the app, and captures inside the rig image. The workspace is synthetic: an SSH server in the container whose shell prints canned output, and a small web app served there for the browser sessions. Nothing of the machine running the script appears in the image. `npm run screenshots -- --no-build` uses the existing rig image.

## Build and Package

`npm run build` compiles `bartizan-core` and uses Vite to bundle the Electron main process and server launcher (`server.cjs`) into `out/main/`, the preload into `out/preload/`, and the renderer into `out/renderer/`. The renderer includes its styles, font worker, bundled fonts, and font licenses, plus noVNC and its license notices.

```sh
make portable
```

Portable packaging requires Linux x86-64 and Docker. Dependencies and the application are built inside the pinned Debian 12 image in `packaging/build.Dockerfile`. Electron Builder writes an AppImage and tar archive to `release/`. Packages include the release build of `bartizan-core` alongside the application archive.

Native packages consume the same validated tar archive. Run these commands on the target distribution with its packaging tools installed:

```sh
make arch
make deb
```

Arch uses `makepkg`. Debian and Ubuntu use `dpkg-buildpackage`, debhelper, and `dh_shlibdeps` to calculate library dependencies. Both install into `/opt/bartizan`, with a launcher in `/usr/bin`, a desktop entry, icon, and license. Native packages install the setuid Chromium sandbox helper; Debian packages also install an AppArmor user namespace profile. Packages are written to `build/packages/`. `BARTIZAN_ARCHIVE` selects another portable tar archive; `DEB_DISTRIBUTION` and `DEB_REVISION` select the Debian package suffix.

To check the unpacked packaged application:

```sh
BARTIZAN_EXECUTABLE=release/linux-unpacked/bartizan npm run rigs -- --docker smoke vnc
```

`BARTIZAN_EXECUTABLE` accepts a path relative to the repository for both local and Docker runs.

On an Apple Silicon Mac:

```sh
make mac
```

Electron Builder writes `release/mac-arm64/Bartizan.app` and a `bartizan-<version>-mac-arm64.dmg` to `release/`. Packaging uses an ad-hoc signature, with hardened runtime and notarization disabled. It needs no Apple Developer account, certificates, or signing secrets. Chromium's renderer sandbox remains enabled.

`BARTIZAN_VERSION` supplies a strict `X.Y.Z` application version, defaulting to `0.0.0`, without editing either package manifest. `SOURCE_DATE_EPOCH` defaults to the current commit's timestamp. `make check` runs type, unit, and packaging validation tests. `make clean` clears generated build output.

`make check` and Linux packaging validation use GNU `readelf` or LLVM `llvm-readelf` to inspect ELF binaries. These are developer and packaging tools, not runtime dependencies of the installed application. The packaging test suite includes a compact compiled Linux x86-64 ELF fixture and runs its checks on each development host. On Linux, install GNU `binutils` for `readelf` (or LLVM for `llvm-readelf`). On macOS, run `brew install x86_64-linux-gnu-binutils` (whose prefixed `x86_64-linux-gnu-readelf` binary is discovered automatically) or `brew install llvm` and add `$(brew --prefix llvm)/bin` to `PATH`.

## Releases

The [release workflow](../.github/workflows/release.yml) validates `vX.Y.Z` tags and passes the version and commit timestamp to each build. Linux portable packages feed Arch and distribution-specific Debian 13, Ubuntu 24.04, and Ubuntu 26.04 package jobs. CI runs type checks, Rust and TypeScript unit tests, and the `ssh-backend` rig. Linux checks cover the packaged `serve` command, archive boundaries, installation, reinstall, removal, system libraries, and starting the bundled `bartizan-core` binary. The Apple Silicon job starts the bundled `bartizan-core` binary and checks the packaged `serve` command. Browser and desktop rigs run locally, outside CI. The repository's package version is `0.0.0`.

The workflow requires every expected package and verifies `SHA256SUMS` before creating and publishing a GitHub release. Publishing requires pushing a release tag; ordinary local builds do not publish.

See [Architecture](architecture.md) for the source layout and state flow.

See [Remote helper](remote-helper.md) for the session stream, remote application lifecycle, and socket discovery checks.

## Python helper

Building and developing Bartizan requires Python 3.9 or later on `PATH` as `python3`. At compile time, [`backend/build.rs`](../backend/build.rs) runs `python3` to package `src/main/remote-helper/__main__.py` and the `helper/` package into a compressed zipapp (`helper.pyz`), which `bartizan-core` embeds alongside `loader.py`. During `npm run dev`, Vite watches the Python helper and Rust backend sources and rebuilds `bartizan-core` when they change.
