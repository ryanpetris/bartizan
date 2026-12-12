import hashlib
import json
import os
import platform
import re
import select
import time
import urllib.parse
import urllib.request
from .applications import atomic_json, read_json, xdg, version_key


class VSCode:
    def __init__(self, launch):
        self.launch = launch
        self.cache = xdg("XDG_CACHE_HOME", ".cache") / "bartizan/tools/vscode-server"
        self.data = xdg("XDG_DATA_HOME", ".local/share") / "bartizan/tools/vscode"

    def release(self):
        target = {
            ("Linux", "x86_64"): "server-linux-x64-web",
            ("Linux", "aarch64"): "server-linux-arm64-web",
            ("Linux", "armv7l"): "server-linux-armhf-web",
            ("Darwin", "x86_64"): "server-darwin-web",
            ("Darwin", "arm64"): "server-darwin-arm64-web",
        }.get((platform.system(), platform.machine()))
        if not target:
            raise ValueError("Visual Studio Code requires a supported Linux or macOS architecture")
        with urllib.request.urlopen("https://update.code.visualstudio.com/api/update/" + target + "/stable/latest", timeout=10) as response:
            release = json.loads(response.read(65536))
        version_key(release["name"])
        if not re.fullmatch(r"[a-f0-9]{40}", release["version"]) or not re.fullmatch(r"[a-f0-9]{64}", release["sha256hash"]):
            raise ValueError("Invalid release metadata")
        return release

    def consent(self, directory):
        product = read_json(directory / "product.json")
        lines = product.get("serverLicense") if isinstance(product, dict) else None
        if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
            raise ValueError("Visual Studio Code did not provide its license notice")
        text = "\n".join(lines).strip()
        if not text:
            raise ValueError("Visual Studio Code did not provide its license notice")
        if len(text.encode("utf-16-le")) // 2 > 32768:
            raise ValueError("Visual Studio Code notice is too large")
        digest = hashlib.sha256(text.encode()).hexdigest()
        consent_file = self.data / "consent" / (digest + ".json")
        if read_json(consent_file) != {"accepted": True}:
            self.launch.consent(text)
            atomic_json(consent_file, {"accepted": True})

    def address(self, process, deadline):
        buffer = b""
        while time.monotonic() < deadline:
            self.launch.check()
            if not select.select([process.stdout], [], [], 0.1)[0]:
                continue
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk:
                raise ValueError("Visual Studio Code exited before reporting a listening address")
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                address = re.search(rb"http://(?:localhost|127\.0\.0\.1):\S+", line)
                if address:
                    parsed = urllib.parse.urlsplit(address.group().decode())
                    if parsed.hostname not in ("localhost", "127.0.0.1") or not parsed.port or parsed.username or parsed.password:
                        raise ValueError("Visual Studio Code reported an invalid listening address")
                    # Use the address the server binds, preserving its path and connection token.
                    return parsed._replace(netloc="127.0.0.1:" + str(parsed.port))
            if len(buffer) > 65536:
                raise ValueError("Visual Studio Code startup output is too large")
        raise ValueError("Visual Studio Code did not report a listening address")

    def start(self):
        launch = self.launch
        launch.component = "Visual Studio Code Server"
        directory, release = launch.install(self.cache, self.release, "bin/code-server",
            valid_release=lambda record: isinstance(record, dict) and isinstance(record.get("version"), str) and re.fullmatch(r"[a-f0-9]{40}", record["version"]))
        self.consent(directory)
        launch.progress("starting", release=release["name"])
        process = launch.spawn([str(directory / "bin/code-server"), "serve-local", "--host", "127.0.0.1", "--port", "0",
                                "--server-data-dir", str(self.data / "server-data"), "--accept-server-license-terms"])
        deadline = time.monotonic() + 45
        address = self.address(process, deadline)
        launch.component = "Visual Studio Code"
        launch.progress("loading", release=release["name"])
        probe = address._replace(path="/version").geturl()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        while True:
            launch.check()
            if process.poll() is not None:
                raise ValueError("Visual Studio Code exited while loading")
            if time.monotonic() > deadline:
                raise ValueError("Visual Studio Code startup timed out")
            try:
                with opener.open(probe, timeout=2) as response:
                    if response.status == 200:
                        if response.read().strip() != release["version"].encode():
                            raise ValueError("Visual Studio Code returned an unexpected server version")
                        break
            except OSError:
                pass
            launch.cancel.wait(0.2)
        (directory / "complete").touch()
        launch.check()
        launch.ready = True
        launch.emit("ready", release=release["name"], view=dict(kind="browser", url=address.geturl()))
