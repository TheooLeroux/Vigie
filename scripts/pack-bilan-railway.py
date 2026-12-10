"""Validate the application trees and checksum all three private payloads."""
import hashlib
import json
from pathlib import Path, PurePosixPath
import sys
import tarfile
from zipfile import ZipFile, ZIP_STORED


def pack(folder, destination):
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    files = {}
    requirements = {
        "frontend": {"app/dist/index.html", "app/package.json", "assets/Caddyfile"},
        "backend": {"app/build/bin/server.js", "app/package.json", "app/build/package.json"},
    }
    for role, required in requirements.items():
        with tarfile.open(folder / (role + ".tar.gz"), "r|gz") as archive:
            for entry in archive:
                path = PurePosixPath(entry.name)
                roots = {"app", "assets"} if role == "frontend" else {"app"}
                if not path.parts or path.parts[0] not in roots or ".." in path.parts or ".git" in path.parts:
                    raise ValueError("Unexpected application path")
                if entry.isfile() or entry.islnk():
                    required.discard(entry.name)
        if required:
            raise ValueError("Missing application entry point")
    with ZipFile(destination, "x", ZIP_STORED, allowZip64=True) as archive:
        for name in ("frontend.tar.gz", "backend.tar.gz", "database.dump"):
            path = folder / name
            with path.open("rb") as stream:
                files[name] = {"bytes": path.stat().st_size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}
            archive.write(path, name)
        archive.writestr("manifest.json", json.dumps({**manifest, "files": files}, ensure_ascii=False))
    with ZipFile(destination) as archive:
        for name, info in files.items():
            with archive.open(name) as stream:
                if archive.getinfo(name).file_size != info["bytes"] or hashlib.file_digest(stream, "sha256").hexdigest() != info["sha256"]:
                    raise ValueError("Invalid archive payload")


if __name__ == "__main__":
    pack(Path(sys.argv[1]), Path(sys.argv[2]))
