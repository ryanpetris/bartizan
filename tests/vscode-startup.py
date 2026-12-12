"""Runs the VS Code startup loop on a scripted clock."""
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/main/remote-helper"))
from helper import vscode

POLL_SECONDS = 31
COMMIT = "a" * 40
URL = "http://127.0.0.1:1/?tkn=fixture"


class VSCodeStartupTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.elapsed = 0
        self.launch = Mock()
        self.launch.install.return_value = self.directory, {"name": "1.2.3", "version": COMMIT}
        self.launch.spawn.return_value.poll.return_value = None
        self.launch.cancel.wait.side_effect = self.wait

    def wait(self, seconds):
        self.elapsed += POLL_SECONDS

    def start(self, polls, notice=("Fixture terms", "https://example.com/terms")):
        polls = iter(polls)
        (self.directory / "product.json").write_text(json.dumps({"serverLicense": notice}))
        output = iter([b"Server diagnostics\nEditor: http://local", b"host:1/?tkn=fixture\r\n"])

        def open_url(url, timeout):
            self.assertEqual(url, "http://127.0.0.1:1/version?tkn=fixture")
            poll = next(polls)
            if isinstance(poll, Exception):
                raise poll
            status, body = poll
            response = io.BytesIO(body)
            response.status = status
            return response

        with patch.multiple(vscode, time=SimpleNamespace(monotonic=lambda: self.elapsed),
                            select=SimpleNamespace(select=lambda readers, *_: (readers, [], [])),
                            os=SimpleNamespace(read=lambda *_: next(output, b"")), xdg=lambda name, _: self.directory / name), \
             patch.object(vscode.urllib.request, "build_opener", return_value=SimpleNamespace(open=open_url)):
            vscode.VSCode(self.launch).start()
        self.launch.emit.assert_called_once_with("ready", release="1.2.3", view={"kind": "browser", "url": URL})
        self.assertTrue((self.directory / "complete").is_file())

    def test_notice_and_editor_address(self):
        self.start([TimeoutError(), (200, COMMIT.encode())])
        self.launch.consent.assert_called_once_with("Fixture terms\nhttps://example.com/terms")
        self.assertEqual([call.args[0] for call in self.launch.progress.call_args_list], ["starting", "loading"])

    def test_unresponsive_server_times_out(self):
        with self.assertRaisesRegex(ValueError, "startup timed out"):
            self.start([TimeoutError()] * 2)
        self.assertFalse((self.directory / "complete").exists())

    def test_unexpected_commit_does_not_complete_release(self):
        with self.assertRaisesRegex(ValueError, "unexpected server version"):
            self.start([(200, b"b" * 40)])
        self.launch.emit.assert_not_called()
        self.assertFalse((self.directory / "complete").exists())

    def test_missing_notice_prevents_loading(self):
        with self.assertRaisesRegex(ValueError, "license notice"):
            self.start([], notice=None)
        self.launch.consent.assert_not_called()
        self.launch.spawn.assert_not_called()

    def test_server_exit_ends_startup(self):
        self.launch.spawn.return_value.poll.side_effect = [None, 1]
        with self.assertRaisesRegex(ValueError, "exited while loading"):
            self.start([TimeoutError()])
        self.launch.emit.assert_not_called()


if __name__ == "__main__":
    unittest.main()
