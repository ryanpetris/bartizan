import errno
import hashlib
import json
import os
import pwd
import select
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import time
from .messages import MAX_BYTES, emit, emit_snapshot


INTERVAL = 2.0
SNAPSHOT_INTERVAL = 60.0


def identity(*parts):
    return hashlib.sha256(json.dumps(parts, ensure_ascii=True).encode()).hexdigest()


def connect(path, deadline):
    left = min(0.5, deadline - time.monotonic())
    if left <= 0:
        raise TimeoutError("Session scan timed out")
    stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stream.settimeout(left)
    try:
        stream.connect(path)
        return stream
    except Exception:
        stream.close()
        raise


def command(*args):
    return " ".join(shlex.quote(str(arg)) for arg in args)


def record(source, key, label, group, detail, attached, commands):
    return dict(source=source, key=key, label=label[:4096], group=group, detail=detail[:4096], attached=attached, commands=commands)


def tmux(path, source, stamp, deadline):
    prefix = ["tmux", "-u", "-S", path]
    # Keep each session on one line. The path comes last so it can contain tabs.
    fields = ("#{pid}\t#{session_id}\t#{session_attached}\t#{session_windows}\t#{session_created}"
              "\t#{session_name}\t#{s/\n/ /:pane_current_path}")
    result = subprocess.run([*prefix, "list-sessions", "-F", fields], stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=deadline - time.monotonic())
    if result.returncode:
        # A stale socket means its sessions are gone. A live server may have failed just this query.
        with connect(path, deadline):
            raise ValueError(result.stderr.decode("utf-8", "replace").strip() or "tmux query failed")
    found = []
    for row in result.stdout.decode("utf-8", "replace").split("\n"):
        if not row:
            continue
        pid, target, clients, windows, created, name, cwd = row.split("\t", 6)
        if not target.startswith("$") or not target[1:].isdecimal():
            raise ValueError("Invalid tmux session identifier")
        attach = command(*prefix, "attach-session", "-t", target)
        check = command(*prefix, "display-message", "-p", "-t", target, "#{session_attached}")
        resume = "attached=$({}) || exit; if [ \"$attached\" != 0 ]; then printf '%s\\n' 'Session is attached' >&2; exit 1; fi; exec {}".format(check, attach)
        home = os.path.expanduser("~")
        if cwd == home or cwd.startswith(home + "/"):
            cwd = "~" + cwd[len(home):]
        detail = "{} window{}".format(windows, "" if windows == "1" else "s")
        if cwd:
            detail += " · " + cwd
        if int(clients):
            detail += " · {} client{}".format(clients, "" if clients == "1" else "s")
        found.append(record(source, identity(source, stamp, pid, target, created), name, "tmux", detail, int(clients) > 0,
                            dict(resume=resume, takeover="exec " + command(*prefix, "attach-session", "-d", "-t", target),
                                 stop=command(*prefix, "kill-session", "-t", target))))
    return found


def screen(path, source, stamp, deadline):
    with connect(path, deadline):
        pass
    identifier = os.path.basename(path)
    attached = bool(os.stat(path).st_mode & stat.S_IXUSR)
    prefix = ["env", "SCREENDIR=" + os.path.dirname(path), shutil.which("screen") or "screen"]
    return [record(source, identity(source, stamp), identifier.partition(".")[2] or identifier, "Screen",
                   "Attached" if attached else "", attached,
                   dict(resume="exec " + command(*prefix, "-r", identifier),
                        takeover="exec " + command(*prefix, "-d", "-r", identifier),
                        stop=command(*prefix, "-S", identifier, "-X", "quit")))]


def herdr(path, source, stamp, deadline):
    with connect(path, deadline) as stream:
        stream.sendall(b'{"id":"sessions","method":"workspace.list","params":{}}\n')
        data = bytearray()
        while b"\n" not in data:
            stream.settimeout(max(0.001, min(0.5, deadline - time.monotonic())))
            if time.monotonic() >= deadline:
                raise TimeoutError("Session scan timed out")
            chunk = stream.recv(65536)
            if not chunk:
                raise EOFError("Herdr closed its socket")
            data.extend(chunk)
            if len(data) > MAX_BYTES:
                raise ValueError("Herdr response is too large")
        response = json.loads(data.split(b"\n", 1)[0])
        spaces = response.get("result", {}).get("workspaces")
        if not isinstance(spaces, list):
            raise ValueError("Invalid Herdr workspace listing")
    parent = os.path.dirname(path)
    name = os.path.basename(parent) if os.path.basename(os.path.dirname(parent)) == "sessions" else "default"
    prefix = ["env", "HERDR_SOCKET_PATH=" + path, "HERDR_CLIENT_SOCKET_PATH=" + path.removesuffix(".sock") + "-client.sock", shutil.which("herdr") or "herdr"]
    tabs = sum(s.get("tab_count", 0) for s in spaces if isinstance(s.get("tab_count"), int))
    labels = [s["label"] for s in spaces if isinstance(s.get("label"), str)]
    detail = "{} tab{}".format(tabs, "" if tabs == 1 else "s")
    if labels:
        detail += " · " + ", ".join(labels)
    return [record(source, identity(source, stamp), name, "Herdr", detail, False,
                   dict(resume="exec " + command(*prefix), stop=command(*prefix, "server", "stop")))]


def candidates():
    """Common directories plus explicit inherited socket locations, without executing backends."""
    user = pwd.getpwuid(os.getuid()).pw_name
    home = os.path.expanduser("~")
    paths, errors = {}, []

    def add(backend, path):
        paths[os.path.abspath(path)] = backend

    def directory(backend, path):
        try:
            with os.scandir(path) as entries:
                for entry in entries:
                    if len(paths) >= 1024:
                        raise ValueError("Too many session sockets")
                    if backend == "herdr":
                        if entry.is_dir(follow_symlinks=False):
                            add(backend, os.path.join(entry.path, "herdr.sock"))
                    elif stat.S_ISSOCK(entry.stat(follow_symlinks=False).st_mode):
                        add(backend, entry.path)
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as error:
            errors.append(dict(message=(path + ": " + str(error))[:1024]))

    if shutil.which("tmux"):
        directory("tmux", os.path.join(os.environ.get("TMUX_TMPDIR", "/tmp"), "tmux-" + str(os.getuid())))
        if os.environ.get("TMUX"):
            add("tmux", os.environ["TMUX"].split(",")[0])
    for root in set(map(os.path.realpath, filter(None, [os.environ.get("SCREENDIR"), "/run/screen/S-" + user, "/var/run/screen/S-" + user, "/tmp/screens/S-" + user, "/tmp/uscreens/S-" + user, os.path.join(home, ".screen")]))):
        directory("screen", os.path.realpath(root))
    config = os.path.join(os.environ.get("XDG_CONFIG_HOME", os.path.join(home, ".config")), "herdr")
    add("herdr", os.path.join(config, "herdr.sock"))
    directory("herdr", os.path.join(config, "sessions"))
    if os.environ.get("HERDR_SOCKET_PATH"):
        add("herdr", os.environ["HERDR_SOCKET_PATH"])
    return paths, errors


def monitor(applications):
    known, previous = {}, {}
    enabled = None
    next_scan = next_snapshot = 0.0
    pending = bytearray()
    while True:
        now = time.monotonic()
        if enabled is not None and now >= next_scan:
            paths, errors = candidates() if enabled else ({}, [])
            known.update(paths)
            full = now >= next_snapshot
            covered, sessions, changes = [], [], []
            deadline = time.monotonic() + 10
            for path, backend in list(known.items()):
                source = identity(backend, path)
                try:
                    metadata = os.stat(path)
                    if not stat.S_ISSOCK(metadata.st_mode):
                        raise ValueError("Session path is not a socket")
                    if metadata.st_uid != os.getuid():
                        raise ValueError("Session socket is not owned by this user")
                    stamp = [metadata.st_dev, metadata.st_ino, metadata.st_mtime_ns]
                    found = globals()[backend](path, source, stamp, min(deadline, time.monotonic() + 2))
                except OSError as error:
                    if error.errno in (errno.ENOENT, errno.ECONNREFUSED):
                        found = []
                    else:
                        errors.append(dict(source=source, message=(backend + ": " + path + ": " + str(error))[:1024]))
                        continue
                except Exception as error:
                    errors.append(dict(source=source, message=(backend + ": " + path + ": " + str(error))[:1024]))
                    continue
                current = {s["key"]: s for s in found}
                if full:
                    covered.append(source)
                    sessions.extend(found)
                else:
                    old = previous.get(source, {})
                    for key in old.keys() - current.keys():
                        changes.append(dict(type="sessions.remove", source=source, key=key))
                    for key, session in current.items():
                        if old.get(key) != session:
                            changes.append(dict(type="sessions.upsert", source=source, session=session))
                previous[source] = current
            if full:
                emit_snapshot(covered, sessions, errors)
                next_snapshot = time.monotonic() + SNAPSHOT_INTERVAL
                for path in list(known):
                    source = identity(known[path], path)
                    if path not in paths and source in covered and not previous.get(source):
                        del known[path]
                        previous.pop(source, None)
            for index, change in enumerate(changes):
                if index + 1 < len(changes):
                    change["more"] = True
                emit(change)
            next_scan = time.monotonic() + INTERVAL if enabled else next_snapshot
        if select.select([sys.stdin], [], [], max(0, next_scan - time.monotonic()) if enabled is not None else None)[0]:
            chunk = os.read(sys.stdin.fileno(), 4096)
            if not chunk:
                return
            pending.extend(chunk)
            while b"\n" in pending:
                line, _, tail = pending.partition(b"\n")
                pending[:] = tail
                message = json.loads(line)
                if message.get("type", "").startswith("applications."):
                    applications.request(message)
                elif message.get("type") == "sessions.configure":
                    enabled = message["enabled"]
                    if not enabled:
                        known.clear()
                        previous.clear()
                    next_scan = next_snapshot = 0.0
                elif message.get("type") == "sessions.refresh":
                    next_scan = next_snapshot = 0.0
