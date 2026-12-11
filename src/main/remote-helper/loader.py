import os
import signal
import sys
import tempfile
import runpy


SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)


def terminate(*_):
    for signum in SIGNALS:
        signal.signal(signum, signal.SIG_IGN)
    sys.exit(0)


for signum in SIGNALS:
    signal.signal(signum, terminate)

remaining = int(sys.argv[1])
with tempfile.TemporaryDirectory(prefix="bartizan-helper-") as directory:
    path = os.path.join(directory, "helper.pyz")
    with open(path, "wb") as archive:
        while remaining:
            chunk = os.read(0, min(remaining, 256 * 1024))
            if not chunk:
                raise EOFError
            archive.write(chunk)
            remaining -= len(chunk)
    runpy.run_path(path, run_name="__main__")
