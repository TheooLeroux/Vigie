"""Re-read a checked backup. Never unpack the application or run its code."""
import hashlib
import json
from pathlib import Path
import runpy
import sys
import zipfile


def verify(folder, project, service, kind, site):
    with zipfile.ZipFile(folder / "archive.zip") as archive:
        if len(set(archive.namelist())) != len(archive.namelist()) or archive.getinfo("manifest.json").file_size > 65536:
            raise ValueError("manifest")
        manifest = json.loads(archive.read("manifest.json"))
        if manifest["projectId"] != project or manifest["version"] != 1:
            raise ValueError("project")
        if kind == "wordpress":
            if manifest["format"] != "vigie.site-backup" or manifest["provider"] != "o2switch" or manifest["site"] != site:
                raise ValueError("site")
            required = ["database.sql", "files.tar.gz"]
        elif kind == "secondary":
            db = manifest["database"]
            if manifest["format"] != "vigie.bilan-secondary" or db["serviceId"] != service:
                raise ValueError("service")
            required = [dump["file"] for dump in db["dumps"]]
            if not 1 <= len(required) <= 10 or required != [f"database-{i}.dump" for i in range(len(required))]:
                raise ValueError("dumps")
        else:
            db = manifest["database"]
            if manifest["format"] != "vigie.bilan-railway" or db["serviceId"] != service or db["tableDataEntries"] < 1:
                raise ValueError("database")
            required = ["database.dump"]
        for name in required:
            info = manifest["files"][name]
            if not 0 < info["bytes"] == archive.getinfo(name).file_size <= 3_000_000_000:
                raise ValueError("size")
            digest = hashlib.sha256()
            with archive.open(name) as stream:
                if name.endswith(".dump") or name == "database.sql":
                    with (folder / name).open("xb") as file:
                        while block := stream.read(1024 * 1024):
                            file.write(block)
                            digest.update(block)
                else:
                    digest = hashlib.file_digest(stream, "sha256")
            if info["sha256"] != digest.hexdigest():
                raise ValueError("hash")
        if kind == "wordpress":
            checks = runpy.run_path(str(Path(__file__).with_name("pack-site-backup.py")))
            checks["validate_files"](archive, True)
            checks["validate_database"](archive)
            return {}
        tables = [dump["tableDataEntries"] for dump in db["dumps"]] if kind == "secondary" else [db["tableDataEntries"]]
        return {"imageDigest": db["imageDigest"], "volumeId": db["volumeId"], "deploymentId": db["deploymentId"], "tables": tables}


if __name__ == "__main__":
    print(json.dumps(verify(Path(sys.argv[1]), *sys.argv[2:])))
