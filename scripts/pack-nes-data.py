"""Assemble the NES data pilot ZIP and read every payload back before accepting it."""
import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile
from zipfile import ZIP_DEFLATED, ZipFile


def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def pack(mode, folder, destination, files):
    with ZipFile(destination, "x" if mode == "create" else "a", ZIP_DEFLATED, compresslevel=1) as archive:
        if mode == "create":
            archive.write(folder / "database.dump", "database.dump")
        elif mode == "append":
            for name in files:
                if not re.fullmatch(r"object-\d+", name):
                    raise ValueError("Invalid staged object")
                archive.write(folder / name, "objects/" + name)
        elif mode == "finish":
            manifest_path = folder / "manifest.json"
            for runtime in json.loads(manifest_path.read_text(encoding="utf8")).get("runtime", []):
                name = runtime["file"]
                required = {"backend.tar.gz": "dist/index.js", "docs.tar.gz": "build/index.html", "frontend.tar.gz": "dist/index.html"}[name]
                with tarfile.open(folder / name, "r:gz") as tar:
                    if not tar.getmember(required).isfile():
                        raise ValueError("Incomplete runtime archive")
                archive.write(folder / name, name, compress_type=0)
            archive.write(manifest_path, "manifest.json")
        else:
            raise ValueError("Unknown action")
    if mode != "finish":
        return
    with ZipFile(destination) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        expected = {"objects/" + obj["file"]: (obj["bytes"], obj["sha256"]) for obj in manifest["objects"]}
        for runtime in manifest.get("runtime", []):
            expected[runtime["file"]] = (runtime["bytes"], runtime["sha256"])
        expected["database.dump"] = (manifest["database"]["bytes"], manifest["database"]["sha256"])
        if len(archive.infolist()) != len(expected) + 1 or set(archive.namelist()) != set(expected) | {"manifest.json"}:
            raise ValueError("Incomplete ZIP")
        for name, (size, sha256) in expected.items():
            with archive.open(name) as payload:
                if archive.getinfo(name).file_size != size or digest(payload) != sha256:
                    raise ValueError("Payload integrity check failed")


if __name__ == "__main__":
    action, directory, output, *members = sys.argv[1:]
    pack(action, Path(directory), Path(output), members)
