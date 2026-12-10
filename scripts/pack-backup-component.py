"""Store the component payload and check every archived byte before publishing."""
import hashlib
import json
from pathlib import Path
import stat
import sys
import zipfile

root, output = map(Path, sys.argv[1:])
manifest = json.load(sys.stdin)
entries = []
with zipfile.ZipFile(output, "x", zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
    for item in sorted(root.rglob("*")):
        mode = item.lstat().st_mode
        if stat.S_ISDIR(mode):
            continue
        if not stat.S_ISREG(mode):
            raise ValueError("Unsupported file")
        name = item.relative_to(root).as_posix()
        if name == "backup-manifest.json":
            raise ValueError("Reserved path")
        with item.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        archive.write(item, name)
        entries.append({"path": name, "bytes": item.stat().st_size, "sha256": digest})
    if not entries:
        raise ValueError("No component files")
    manifest["files"] = entries
    archive.writestr("backup-manifest.json", json.dumps(manifest, ensure_ascii=False))
with zipfile.ZipFile(output) as archive:
    for item in entries:
        with archive.open(item["path"]) as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != item["sha256"]:
                raise ValueError("Archive verification failed")
