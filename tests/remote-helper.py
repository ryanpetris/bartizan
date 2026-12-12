"""Socket integration checks; run by the sessions Docker rig."""
import json
import os
import pwd
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1] / "src/main/remote-helper"))
from helper import sessions as helper


def run():
    with tempfile.TemporaryDirectory(prefix="helper-") as directory:
        root = Path(directory)
        sockets = root / ("tmux-" + str(os.getuid()))
        sockets.mkdir()
        path = str(sockets / "quoted ' 雪")
        def tmux(*args):
            return subprocess.check_output(["tmux", "-S", path, *args], stderr=subprocess.PIPE)
        cwd = root / "working directory 雪\u2028one\ntwo\tthree"
        cwd.mkdir()
        tmux("-f", "/dev/null", "new-session", "-d", "-c", str(cwd), "-s", "unicode session 雪", "sleep 300")
        second_path = str(sockets / "other")
        child = None
        try:
            metadata = os.stat(path)
            before = tmux("list-sessions", "-F", "#{session_attached} #{window_width} #{window_height}")
            os.environ["LC_ALL"] = "C"
            records = helper.tmux(path, "source", [metadata.st_ino], time.monotonic() + 3)
            assert records[0]["label"] == "unicode session 雪", records
            assert str(cwd).replace("\n", " ") in records[0]["detail"], records
            with patch.dict(os.environ, PATH=str(root / "empty"), TMUX=path, TMUX_TMPDIR=directory):
                assert path not in helper.candidates()[0]
            assert before == tmux("list-sessions", "-F", "#{session_attached} #{window_width} #{window_height}")
            assert path in subprocess.check_output(["sh", "-c", "printf '%s' " + helper.command(path)]).decode()
            # Grouped sessions share one window, so each server needs only one running shell.
            for i in range(100):
                tmux("new-session", "-d", "-t", "$0", "-s", "group-" + str(i))
            with patch.object(subprocess, "run", wraps=subprocess.run) as query:
                assert len(helper.tmux(path, "source", [], time.monotonic() + 3)) == 101
                query.assert_called_once()
            env = {**os.environ, "TMUX_TMPDIR": directory, "XDG_CONFIG_HOME": directory}
            env.pop("TMUX", None)
            invalid = root / "herdr" / "herdr.sock"
            invalid.parent.mkdir()
            invalid.write_text("not a socket")
            program = "import sys; sys.path.insert(0, " + repr(sys.path[0]) + "); from helper import sessions as m; m.INTERVAL=.1; m.SNAPSHOT_INTERVAL=1.5; m.monitor(None)"
            child = subprocess.Popen([sys.executable, "-B", "-u", "-c", program], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            child.stdin.write(b'{"type":"sessions.configure","enabled":true}\n'); child.stdin.flush()
            pending = bytearray()
            def message(kind=None, predicate=lambda m: True):
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if b"\n" not in pending:
                        if not select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                            break
                        data = os.read(child.stdout.fileno(), 65536)
                        assert data, "helper exited"
                        pending.extend(data)
                    while b"\n" in pending:
                        line, _, tail = pending.partition(b"\n")
                        pending[:] = tail
                        result = json.loads(line)
                        if (kind is None or result["type"] == kind) and predicate(result):
                            return result
                raise AssertionError("No matching message: " + str(kind))
            def listed(m):
                return [m["session"]] if "session" in m else m.get("sessions", [])

            def removed(session):
                message(predicate=lambda m: m.get("key") == session["key"] or
                        m["type"] == "sessions.snapshot" and session["source"] in m["sources"]
                        and all(s["key"] != session["key"] for s in m["sessions"]))

            first = message()
            assert first["type"] == "sessions.snapshot", first["type"]
            assert any(str(invalid) in error["message"] and "not a socket" in error["message"] for error in first["errors"]), first
            found = next(s for s in first["sessions"] if s["label"] == "unicode session 雪")
            assert len({s["key"] for s in first["sessions"] if s["source"] == found["source"]}) == 101
            message("sessions.snapshot")  # Periodic reconciliation without a request.
            child.stdin.write(b'{"type":"sessions.configure","enabled":false}\n'); child.stdin.flush()
            assert not message("sessions.snapshot")["sessions"]
            assert not message("sessions.snapshot")["sessions"]
            child.stdin.write(b'{"type":"sessions.configure","enabled":true}\n'); child.stdin.flush()
            assert message("sessions.snapshot")["sessions"]
            tmux("new-window", "-d", "-t", "$0", "sleep 300")
            changed = message(predicate=lambda m: any(s["source"] == found["source"] and s["detail"].startswith("2 windows") for s in listed(m)))
            updated = list(listed(changed))
            while changed.get("more"):
                changed = message()
                updated.extend(listed(changed))
            assert len({s["key"] for s in updated if s["source"] == found["source"] and s["detail"].startswith("2 windows")}) == 101
            for i in range(50):
                tmux("kill-session", "-t", "=group-" + str(i))
            second = ["tmux", "-S", second_path]
            subprocess.run(second + ["-f", "/dev/null", "new-session", "-d", "-s", "second", "sleep 300"], check=True)
            for i in range(49):
                subprocess.run(second + ["new-session", "-d", "-t", "$0", "-s", "other-" + str(i)], check=True)
            both = message("sessions.snapshot", lambda m: any(s["label"] == "other-48" for s in m["sessions"]))
            other = next(s for s in both["sessions"] if s["label"] == "second")
            assert sum(s["source"] == found["source"] for s in both["sessions"]) == 51
            assert sum(s["source"] == other["source"] for s in both["sessions"]) == 50
            subprocess.run(second + ["kill-server"], check=True)
            removed(other)
            tmux("rename-session", "-t", "$0", "renamed")
            message(predicate=lambda m: any(s["key"] == found["key"] and s["label"] == "renamed"
                                            for s in listed(m)))
            tmux("kill-server")
            removed(found)
            child.stdin.write(b'{"type":"sessions.refresh"}\n'); child.stdin.flush()
            message("sessions.snapshot", lambda m: not any(s["source"] == found["source"] for s in m["sessions"]))
            child.stdin.close()
            assert child.wait(timeout=3) == 0, child.stderr.read()
        finally:
            if child and child.poll() is None:
                child.kill(); child.wait()
            subprocess.run(["tmux", "-S", second_path, "kill-server"], stderr=subprocess.DEVNULL)
            try:
                tmux("kill-server")
            except subprocess.CalledProcessError:
                pass

        # A real Unix listener verifies the Herdr request and response contract.
        path = str(root / "herdr.sock")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(path); server.listen()
            errors = []
            def serve():
                try:
                    with server.accept()[0] as stream:
                        request = json.loads(stream.recv(4096))
                        assert request["method"] == "workspace.list"
                        stream.sendall(json.dumps({"id": request["id"], "result": {"workspaces": [{"label": "build", "tab_count": 2}]}}).encode() + b"\n")
                except Exception as error:
                    errors.append(error)
            worker = threading.Thread(target=serve); worker.start()
            records = helper.herdr(path, "herdr", [os.stat(path).st_ino], time.monotonic() + 2)
            worker.join(timeout=3)
            assert not errors, errors
            assert records[0]["detail"] == "2 tabs · build", records
            assert "HERDR_SOCKET_PATH=" + path in records[0]["commands"]["resume"]

        # Screen's conventional /tmp socket directory works without SCREENDIR in the helper environment.
        screen_root = Path("/tmp/screens") / ("S-" + pwd.getpwuid(os.getuid()).pw_name)
        existed = screen_root.exists()
        screen_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        name = root.name
        env = {**os.environ, "SCREENDIR": str(screen_root)}
        subprocess.run(["screen", "-dmS", name, "sleep", "300"], env=env, check=True)
        try:
            path = None
            for _ in range(40):
                path = next((str(p) for p in screen_root.iterdir() if p.name.endswith("." + name)), None)
                if path:
                    break
                time.sleep(.05)
            assert path, "Screen did not create its socket"
            inherited = os.environ.pop("SCREENDIR", None)
            try:
                assert helper.candidates()[0][path] == "screen"
            finally:
                if inherited is not None:
                    os.environ["SCREENDIR"] = inherited
            assert helper.screen(path, "screen", [os.stat(path).st_ino], time.monotonic() + 2)[0]["label"] == name
        finally:
            subprocess.run(["screen", "-S", name, "-X", "quit"], env=env, check=True)
            if not existed:
                for _ in range(40):
                    if not any(screen_root.iterdir()):
                        break
                    time.sleep(.05)
                screen_root.rmdir()
    print("Helper socket checks passed: UTF-8, unchanged attachments, one query per tmux socket, updates, snapshots, EOF and Herdr RPC.")


if __name__ == "__main__":
    run()
