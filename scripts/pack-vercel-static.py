"""Pack and independently re-read captured Vercel files, without executing site code."""
import base64
import hashlib
import json
import sys
import zipfile

payload = json.load(sys.stdin)
manifest = payload["manifest"]
with zipfile.ZipFile(sys.argv[1], "x", compression=zipfile.ZIP_DEFLATED) as archive:
    for item in payload["files"]:
        archive.writestr("site/" + item["path"], base64.b64decode(item["data"], validate=True))
    archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
with zipfile.ZipFile(sys.argv[1]) as archive:
    entries = manifest["files"]
    if len(archive.namelist()) != len(entries) + 1 or archive.testzip() is not None:
        raise ValueError("Invalid archive")
    for item in entries:
        data = archive.read("site/" + item["path"])
        if len(data) != item["bytes"] or hashlib.sha256(data).hexdigest() != item["sha256"]:
            raise ValueError("File verification failed")
