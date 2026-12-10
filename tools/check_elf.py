import os
import shutil
import subprocess


def readelf(path, option):
    for name in ("readelf", "llvm-readelf", "x86_64-linux-gnu-readelf", "greadelf"):
        if tool := shutil.which(name):
            break
    else:
        raise ValueError("Install GNU binutils or LLVM and put readelf or llvm-readelf on PATH")

    result = subprocess.run([tool, option, path], capture_output=True, text=True,
                            env=dict(os.environ, LC_ALL="C"))
    # GNU readelf can report a truncated ELF on stderr and still exit successfully.
    if result.returncode or result.stderr:
        raise ValueError(f"Cannot inspect ELF file {path}: {result.stderr.strip()}")
    return result.stdout


def check_x86_64(path):
    header = readelf(path, "-h")
    fields = dict(line.strip().split(":", 1) for line in header.splitlines() if ":" in line)
    if (not header.startswith("ELF Header:\n") or fields.get("Class", "").strip() != "ELF64"
            or fields.get("Data", "").strip() != "2's complement, little endian"
            or fields.get("Machine", "").strip() != "Advanced Micro Devices X86-64"):
        raise ValueError(f"Expected a little-endian x86-64 ELF64 file: {path}")
