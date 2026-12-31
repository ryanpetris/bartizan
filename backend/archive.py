from io import BytesIO
from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parent.parent / "src/main/remote-helper"
output = BytesIO()
with ZipFile(output, "w") as archive:
    for file in sorted(root.rglob("*.py")):
        if file.name != "loader.py":
            entry = ZipInfo(file.relative_to(root).as_posix())
            archive.writestr(entry, file.read_bytes(), compress_type=ZIP_DEFLATED)
sys.stdout.buffer.write(output.getvalue())
