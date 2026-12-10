"""Runs the VS Code startup loop on a scripted clock."""
from contextlib import nullcontext
import io
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/main/remote-helper"))
from helper import vscode

LOG_PREFIX = b"[2026-01-01 00:00:00] "
STARTING = LOG_PREFIX + b"info Starting server " + b"a" * 40 + b"\n"
POLL_SECONDS = 31


def transfer(received, total):
    return LOG_PREFIX + f"trace Downloading server: {received}/{total}\n".encode()


class VSCodeStartupTest(unittest.TestCase):
    def start(self, polls):
        polls = iter(polls)
        self.elapsed = 0
        output = b"Fixture terms\nWeb UI available at http://127.0.0.1:1/\n"

        def open_url(*args, **kwargs):
            nonlocal output
            status, output, *body = next(polls)
            response = io.BytesIO(*body)
            response.status = status
            return response

        def read(*args):
            nonlocal output
            chunk, output = output, b""
            return chunk

        def wait(seconds):
            self.elapsed += POLL_SECONDS

        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            launch = Mock()
            launch.install.return_value = directory, {"name": "1.2.3", "version": "a" * 40}
            launch.lock.return_value = nullcontext()
            launch.spawn.return_value = SimpleNamespace(stdout=SimpleNamespace(fileno=lambda: 1), poll=lambda: None)
            launch.cancel.wait.side_effect = wait
            with patch.multiple(vscode, time=SimpleNamespace(monotonic=lambda: self.elapsed),
                                select=SimpleNamespace(select=lambda readers, *_: (readers if output else [], [], [])),
                                os=SimpleNamespace(read=read), xdg=lambda name, _: directory / name), \
                 patch.object(vscode.urllib.request, "build_opener", return_value=SimpleNamespace(open=open_url)):
                vscode.VSCode(launch).start()
            launch.emit.assert_called_once_with("ready", release="1.2.3", view={"kind": "browser", "url": "http://127.0.0.1:1/"})
            self.assertTrue((directory / "complete").is_file())
            return [call.args[0] for call in launch.progress.call_args_list]

    def test_slow_download_and_startup_phases_extend_the_deadline(self):
        downloading = [(202, transfer(received, 100)) for received in range(10, 100, 10)]
        self.assertGreater((len(downloading) - 1) * POLL_SECONDS, 240)
        quiet = [(202, b"")] * 4
        phases = self.start(downloading + quiet + [(202, transfer(100, 100))] + quiet + [(202, STARTING)]
                            + quiet + [(200, b"")] * 5 + [(200, b"", b"vscode workbench")])
        self.assertEqual(phases[-3:], ["extracting", "starting", "loading"])

    def test_repeated_status_and_byte_counts_do_not_extend_the_deadline(self):
        # A larger advertised total and an older byte count do not advance the download.
        polls = [(202, transfer(10, 100)), (200, b""), (202, transfer(20, 100))]
        polls += [(200, transfer(10, 100)), (202, transfer(20, 200))] * 8
        with self.assertRaisesRegex(ValueError, "Visual Studio Code startup timed out"):
            self.start(polls)
        self.assertEqual(self.elapsed, 8 * POLL_SECONDS)

    def test_repeated_and_out_of_order_phases_do_not_extend_the_deadline(self):
        polls = [(202, transfer(100, 100)), (202, STARTING), (200, b"")]
        polls += [(202, transfer(100, 100)), (202, STARTING), (200, b"")] * 6
        with self.assertRaisesRegex(ValueError, "Visual Studio Code startup timed out"):
            self.start(polls)
        self.assertEqual(self.elapsed, 8 * POLL_SECONDS)


if __name__ == "__main__":
    unittest.main()
