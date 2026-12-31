import base64
import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from check_release_archive import check
from version import resolve


# GNU as and ld build this stripped Linux x86-64 ELF. Its entry point calls exit(0).
LINUX_X86_64 = base64.b64decode(
    "f0VMRgIBAQAAAAAAAAAAAAIAPgABAAAAeABAAAAAAABAAAAAAAAAAJgAAAAAAAAAAAAAAEAAOAAB"
    "AEAAAwACAAEAAAAFAAAAAAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAgQAAAAAAAACBAAAAAAAAAAAQ"
    "AAAAAAAAuDwAAAAx/w8FAC5zaHN0cnRhYgAudGV4dAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACwAAAAEAAAAGAAAA"
    "AAAAAHgAQAAAAAAAeAAAAAAAAAAJAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAD"
    "AAAAAAAAAAAAAAAAAAAAAAAAAIEAAAAAAAAAEQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAA"
    "AAA="
)


class PackagingTests(unittest.TestCase):
    def test_versions(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(resolve(), "0.0.0")
        for value in ("0.0.0", "1.2.3", "100.20.30"):
            with patch.dict(os.environ, BARTIZAN_VERSION=value):
                self.assertEqual(resolve(), value)
        for value in ("", "v1.2.3", "01.2.3", "1.2", "1.2.3-beta", "1.2.3\n", "../1.2.3"):
            with patch.dict(os.environ, BARTIZAN_VERSION=value), self.assertRaises(ValueError):
                resolve()

    def archive(self, path, extra=None, version=b"1.2.3\n", executable=LINUX_X86_64, omit=None):
        prefix = "bartizan-1.2.3-linux-x64/"
        with tarfile.open(path, "w:gz") as archive:
            files = {"VERSION": version, "bartizan": executable, "resources/bartizan-core": LINUX_X86_64,
                     **{name: b"payload" for name in ("resources/app.asar", "resources/app.asar.unpacked/out/renderer/index.html",
                                                    "chrome-sandbox", "LICENSE",
                                                    "bartizan.desktop", "bartizan.png", "AppRun")}}
            for name, data in files.items():
                if name == omit:
                    continue
                member = tarfile.TarInfo(prefix + name)
                member.size = len(data)
                member.mode = 0o755 if name in ("bartizan", "resources/bartizan-core") else 0o644
                member.mtime = 12345
                archive.addfile(member, io.BytesIO(data))
            if extra:
                archive.addfile(extra, io.BytesIO(bytes(extra.size)))

    def test_archive_boundary(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "release.tar.gz"
            self.archive(path)
            self.assertEqual(check(path, "1.2.3"), 12345)
            for name, mode, kind in (("/outside", 0o644, tarfile.REGTYPE),
                                     ("bartizan-1.2.3-linux-x64/../outside", 0o644, tarfile.REGTYPE),
                                     ("other/file", 0o644, tarfile.REGTYPE),
                                     ("bartizan-1.2.3-linux-x64/VERSION", 0o644, tarfile.REGTYPE),
                                     ("bartizan-1.2.3-linux-x64/link", 0o644, tarfile.SYMTYPE),
                                     ("bartizan-1.2.3-linux-x64/special", 0o4755, tarfile.REGTYPE),
                                     ("bartizan-1.2.3-linux-x64/writable", 0o666, tarfile.REGTYPE)):
                member = tarfile.TarInfo(name)
                member.mode, member.type = mode, kind
                self.archive(path, extra=member)
                with self.subTest(name=name), self.assertRaises(ValueError):
                    check(path, "1.2.3")
            for args in ({"version": b"2.0.0"}, {"omit": "resources/app.asar"}, {"omit": "resources/bartizan-core"},
                         {"omit": "resources/app.asar.unpacked/out/renderer/index.html"}):
                self.archive(path, **args)
                with self.subTest(args=args), self.assertRaises(ValueError):
                    check(path, "1.2.3")

    def test_archive_rejects_invalid_elf(self):
        wrong_machine = LINUX_X86_64[:18] + b"\xb7\x00" + LINUX_X86_64[20:]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "release.tar.gz"
            for name, executable in (("not ELF", b"not ELF"),
                                     ("truncated file header", LINUX_X86_64[:20]),
                                     ("truncated section headers", LINUX_X86_64[:-1]),
                                     ("wrong architecture", wrong_machine)):
                self.archive(path, executable=executable)
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Invalid archive member"):
                    check(path, "1.2.3")


if __name__ == "__main__":
    unittest.main()
