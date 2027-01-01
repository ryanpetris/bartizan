[Documentation](README.md) | [Project home](../README.md)

# Development

## Run from source

Development requires Linux or macOS with Node.js 24 or newer, npm, stable Rust with Cargo, Python 3.9 or newer as `python3` on `PATH`, `make`, and a C/C++ compiler. On macOS, install Xcode Command Line Tools with `xcode-select --install`. On Linux, Electron needs the desktop libraries listed in [the rig Dockerfile](../packaging/rig.Dockerfile) and a working Chromium sandbox.

```sh
npm ci
npm start
```

`npm ci` installs locked dependencies and downloads Electron via `install-electron`. `npm run core` builds `bartizan-core` from `backend/Cargo.lock`, and [`backend/build.rs`](../backend/build.rs) runs `python3` to embed the remote Python helper zipapp from `src/main/remote-helper/` into the binary. `npm start` builds everything and launches the desktop app. Pass `--config` to use a separate configuration directory:

```sh
npm start -- --config ./demo-config
```

For live development:

```sh
npm run dev
```

Vite serves the renderer on loopback with React Fast Refresh and live CSS updates, including styles in overlays. Edits outside Fast Refresh boundaries or to the preload reload the renderer while keeping Electron and `bartizan-core` running. Edits to the Electron main process, Rust backend in `backend/`, or remote Python helper in `src/main/remote-helper/` rebuild `bartizan-core` when needed, restart Electron, and disconnect live sessions. Pass application flags after an extra separator, such as `npm run dev -- -- --config ./demo-config`.

Because Bartizan enforces one desktop instance per application data directory, set `BARTIZAN_DATA_DIR` to run an isolated development instance. `--config` changes only the YAML directory, not the instance lock.

## Checks

`npm test` and `make check` require OpenSSH's `ssh-keygen` and an `openssl` capable of generating Ed25519 keys.

```sh
npm run typecheck
npm test
make check
cargo test --locked --manifest-path backend/Cargo.toml
npx tsx --test tests/config.test.ts
```

- `npm run typecheck` checks TypeScript without emitting files.
- `npm test` builds `bartizan-core`, runs the Rust test suite with `cargo test --locked`, and runs TypeScript unit tests in `tests/*.test.ts` through `tsx`.
- `make check` runs `npm run typecheck`, `npm test`, and the Python packaging tests in `tools/`.

### End-to-end rigs

Rigs live in `scripts/rigs/`, run under `xvfb-run`, drive Electron or Chromium with Playwright, and use temporary data and config directories. Run all rigs or select them by filename without `.mjs`:

```sh
npm run rigs
npm run rigs -- smoke connect profiles
npm run rigs -- --docker integration vnc
```

For local runs, the runner builds the app first unless `--no-build` or `BARTIZAN_EXECUTABLE` is set. It enables software WebGL by default; set `BARTIZAN_RIG_SOFTWARE_GL=0` to disable it. Local runs check for `xvfb-run` and each rig's external tools, reporting missing commands, continuing with the remaining rigs, and exiting with failure if any rig could not run.

`--docker` builds and runs inside [`packaging/rig.Dockerfile`](../packaging/rig.Dockerfile), which includes all rig dependencies except Docker itself. `--no-build` and `BARTIZAN_EXECUTABLE` skip the local app build, while `--docker` still builds the rig image. When `BARTIZAN_EXECUTABLE` is set, including repo-relative paths, `--docker` mounts only that executable's directory.

Special rig notes:

- `web`: tests `bartizan-core serve` via both `node out/main/server.cjs` and Electron's `serve` entry point using Chromium. Set `BARTIZAN_CHROMIUM` to override the browser executable.
- `vnc`: runs real TigerVNC servers inside isolated Linux user, network, and mount namespaces behind a Unix-socket SSH bridge so VNC targets are not directly reachable. Under `--docker`, it passes `apparmor=unconfined` so private mounts succeed.
- `connect`: under `--docker`, adds `NET_ADMIN` to assign a link-local IPv6 address on `lo` for scoped IPv6 testing. Local runs test scoped IPv6 when available.
- `network`: manages its own container, so it always runs on the host even with `--docker`.
- `sessions`, `applications`, and `monitor`: run the Python helper test suites in `tests/` alongside their Playwright checks.

## Screenshots

```sh
npm run screenshots
```

This builds the rig Docker image and regenerates `docs/images/bartizan.png` along with the Files, Transfers, System Monitor, and Connection Details screenshots in `docs/images/` against a synthetic workspace. Nothing from the host appears in the images. Pass `--no-build` to reuse the existing rig image: `npm run screenshots -- --no-build`.

## Build and package

`npm run build` compiles `bartizan-core` and bundles the main process and server launcher into `out/main/`, the preload into `out/preload/`, and the renderer into `out/renderer/` along with bundled fonts, noVNC, and license notices.

### Linux packages

```sh
make portable
```

Portable packaging requires Linux x86-64 and Docker. It builds inside the pinned Debian 12 image in [`packaging/build.Dockerfile`](../packaging/build.Dockerfile) and writes an AppImage, a `.tar.gz` archive, and `release/linux-unpacked/`, including the release `bartizan-core` binary, to `release/`.

Native packages consume the validated `.tar.gz` archive and run on their target distribution:

```sh
make arch
make deb
```

`make arch` uses `makepkg`; `make deb` uses `dpkg-buildpackage`, debhelper, and `dh_shlibdeps`. Both install into `/opt/bartizan` with a `/usr/bin/bartizan` launcher, desktop entry, icon, license, and setuid `chrome-sandbox` helper; Debian packages also install an AppArmor profile. Outputs go to `build/packages/`. Override defaults with `BARTIZAN_ARCHIVE`, `DEB_DISTRIBUTION`, and `DEB_REVISION`.

To run rigs against the unpacked package:

```sh
BARTIZAN_EXECUTABLE=release/linux-unpacked/bartizan npm run rigs -- --docker smoke vnc
```

### macOS packages

On Apple Silicon macOS:

```sh
make mac
```

This writes `release/mac-arm64/Bartizan.app` and `release/bartizan-<version>-mac-arm64.dmg` using an ad-hoc signature with hardened runtime and notarization disabled, while keeping Chromium's renderer sandbox enabled. No Apple Developer account or signing certificates are needed.

### Build variables and ELF checks

`BARTIZAN_VERSION` sets a strict `X.Y.Z` build version without editing manifests, defaulting to `0.0.0`. `SOURCE_DATE_EPOCH` defaults to the current commit timestamp. `make clean` removes `out/`, `release/`, `build/`, and `backend/target/`.

`make check` and Linux packaging validation inspect ELF binaries using GNU `readelf` or LLVM `llvm-readelf`. These are developer tools only, not runtime dependencies. On Linux, install GNU `binutils` or LLVM. On macOS, run `brew install x86_64-linux-gnu-binutils`, which is detected automatically, or `brew install llvm` and add `$(brew --prefix llvm)/bin` to `PATH`.

## Releases

The [release workflow](../.github/workflows/release.yml) runs on `vX.Y.Z` tags, validating the version and running `make check` plus the `ssh-backend` rig before building portable Linux, Arch, Debian 13 (`trixie`), Ubuntu 24.04 (`noble`), Ubuntu 26.04 (`resolute`), and Apple Silicon macOS packages.

Linux jobs verify archive boundaries, `bartizan serve`, installation, reinstall, removal, system libraries, and `bartizan-core` startup; the macOS job verifies `bartizan-core` and `bartizan serve`. Browser and desktop rigs run locally outside CI. The final publish job checks that every expected artifact exists and matches `SHA256SUMS` before publishing the GitHub release. The repository's manifest version remains `0.0.0`.

See [Architecture](architecture.md) for the source layout and process design, and [Remote helper](remote-helper.md) for the embedded Python helper protocol.
