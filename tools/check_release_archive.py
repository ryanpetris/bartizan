"""Check a Linux release archive before native packaging and print its timestamp."""
import argparse
from pathlib import PurePosixPath
import shutil
import tarfile
import tempfile

from check_elf import check_x86_64


def check(path, version):
    prefix = f"bartizan-{version}-linux-x64/"
    with tarfile.open(path, "r:gz") as archive:
        members = {}
        for member in archive:
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts:
                raise ValueError("Archive paths must stay inside the package")
            if not member.isfile() and not member.isdir():
                raise ValueError("Release archives contain only files and directories")
            if member.mode & 0o7022:
                raise ValueError("Archive permissions must not grant special bits or write access to other users")
            normalized = str(name)
            if normalized != prefix.rstrip("/") and not normalized.startswith(prefix):
                raise ValueError("Archive must contain one application directory")
            if normalized in members:
                raise ValueError(f"Duplicate archive path: {normalized}")
            members[normalized] = member
        metadata = members.get(prefix + "VERSION")
        if not metadata or not metadata.isfile() or metadata.size > 64:
            raise ValueError("Archive must contain a regular VERSION file")
        if archive.extractfile(metadata).read().decode("ascii").strip() != version:
            raise ValueError("Archive version does not match BARTIZAN_VERSION")
        for file in ("resources/app.asar", "resources/app.asar.unpacked/out/renderer/index.html",
                     "chrome-sandbox", "LICENSE", "bartizan.desktop", "bartizan.png", "AppRun"):
            member = members.get(prefix + file)
            if not member or not member.isfile():
                raise ValueError(f"Missing payload file: {file}")
        for file in ("bartizan", "resources/bartizan-core"):
            binary = members.get(prefix + file)
            if not binary or not binary.isfile() or not binary.mode & 0o111:
                raise ValueError(f"Missing executable: {file}")
            with tempfile.NamedTemporaryFile() as executable, archive.extractfile(binary) as source:
                shutil.copyfileobj(source, executable)
                executable.flush()
                try:
                    check_x86_64(executable.name)
                except ValueError as error:
                    raise ValueError(f"Invalid archive member {binary.name}: {error}") from error
        return int(metadata.mtime)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("version")
    args = parser.parse_args()
    try:
        print(check(args.archive, args.version))
    except (OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"{error}\n")
