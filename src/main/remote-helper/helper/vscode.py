import hashlib
import http.cookiejar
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
        self.cache = xdg("XDG_CACHE_HOME", ".cache") / "bartizan/tools/vscode"
        self.data = xdg("XDG_DATA_HOME", ".local/share") / "bartizan/tools/vscode"

    def release(self):
        target = {
            ("Linux", "x86_64"): "cli-linux-x64",
            ("Linux", "aarch64"): "cli-linux-arm64",
            ("Linux", "armv7l"): "cli-linux-armhf",
            ("Darwin", "x86_64"): "cli-darwin-x64",
            ("Darwin", "arm64"): "cli-darwin-arm64",
        }.get((platform.system(), platform.machine()))
        if not target:
            raise ValueError("Visual Studio Code requires a supported Linux or macOS architecture")
        with urllib.request.urlopen("https://update.code.visualstudio.com/api/update/" + target + "/stable/latest", timeout=10) as response:
            release = json.loads(response.read(65536))
        version_key(release["name"])
        if not re.fullmatch(r"[a-f0-9]{40}", release["version"]) or not re.fullmatch(r"[a-f0-9]{64}", release["sha256hash"]):
            raise ValueError("Invalid release metadata")
        return release

    def start(self):
        launch = self.launch
        launch.component = "Visual Studio Code Launcher"
        directory, release = launch.install(self.cache, self.release, "code", valid_release=lambda record: isinstance(record, dict) and isinstance(record.get("version"), str) and re.fullmatch(r"[a-f0-9]{40}", record["version"]))
        launch.component = "Visual Studio Code"
        self.data.mkdir(parents=True, exist_ok=True)
        # Serialize initial CLI token creation; the CLI locks its own server downloads.
        with launch.lock(directory / "launch.lock"):
            launch.progress("starting", release=release["name"])
            args = [str(directory / "code"), "serve-web", "--host", "127.0.0.1", "--port", "0",
                    "--cli-data-dir", str(directory / "cli-data"), "--server-data-dir", str(self.data / "server-data"),
                    "--commit-id", release["version"], "--log", "off"]
            process = launch.spawn(args)
            notice, notice_size, buffer, url = [], 0, b"", None
            deadline = time.monotonic() + 45
            while url is None:
                launch.check()
                if time.monotonic() > deadline:
                    raise ValueError("Visual Studio Code did not report a listening address")
                if not select.select([process.stdout], [], [], 0.1)[0]:
                    continue
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    raise ValueError("Visual Studio Code exited before reporting a listening address")
                buffer += chunk
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    text = line.decode("utf-8", "replace").rstrip("\r")
                    # With logging off the CLI prints its notice, then the loopback URL.
                    address = re.search(r"http://127\.0\.0\.1:\S+", text)
                    if address:
                        url = address.group()
                        break
                    notice_size += len(text.encode("utf-16-le")) // 2 + 1
                    if notice_size > 32768:
                        raise ValueError("Visual Studio Code notice is too large")
                    notice.append(text)
                if len(buffer) > 65536:
                    raise ValueError("Visual Studio Code startup output is too large")
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port or parsed.username or parsed.password:
            raise ValueError("Visual Studio Code reported an invalid listening address")
        text = "\n".join(notice).strip()
        if not text:
            raise ValueError("Visual Studio Code did not provide its license notice")
        digest = hashlib.sha256(text.encode()).hexdigest()
        consent_file = self.data / "consent" / (digest + ".json")
        if read_json(consent_file) != {"accepted": True}:
            launch.consent(text)
            atomic_json(consent_file, {"accepted": True})
        launch.progress("loading", release=release["name"])
        inactivity = 180
        deadline = time.monotonic() + inactivity
        probe = parsed._replace(path="/version").geturl()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        downloading = False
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
                    if response.status == 202:
                        # The launcher reports a pending download without exposing its byte count.
                        deadline = time.monotonic() + inactivity
                        if not downloading:
                            downloading = True
                            launch.component = "Visual Studio Code Server"
                            launch.progress("downloading", release=release["name"])
            except (OSError, urllib.error.URLError):
                pass
            launch.cancel.wait(0.2)
        if downloading:
            launch.component = "Visual Studio Code"
            launch.progress("loading", release=release["name"])
        (directory / "complete").touch()
        launch.check()
        launch.ready = True
        launch.emit("ready", release=release["name"], view=dict(kind="browser", url=url))
