"""Run the live-file reconciliation against a changing, synthetic document root."""
import hashlib
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
from unittest.mock import patch


capture = runpy.run_path("scripts/stage-wordpress-files.py")["capture"]


def exercise(directory, changing):
    inventory_count = 0
    transfers = []

    def command(args, **options):
        nonlocal inventory_count
        if args[0] == "ssh":
            inventory_count += 1
            revision = inventory_count if changing else min(inventory_count, 2)
            records = [
                "d:755:123:321:0:1.0:1.0:1 .",
                f"f:640:123:321:1:{revision}.0:{revision}.0:2 ./content",
                "f:600:123:321:0:1.0:1.0:3 ./empty",
            ]
            return subprocess.CompletedProcess(args, 0, stdout=("\0".join(records) + "\0").encode())
        assert args[0] == "rsync"
        transfers.append("--checksum" in args)
        mirror = Path(args[-1])
        (mirror / "content").write_bytes(b"a" if len(transfers) == 1 else b"b")
        (mirror / "empty").touch()
        return subprocess.CompletedProcess(args, 0)

    archive = directory / "files.tar.gz"
    with patch("subprocess.run", side_effect=command):
        if changing:
            try:
                capture("user@host", "/root", "config", archive, 1000)
            except ValueError as error:
                assert "continue de changer" in str(error)
            else:
                raise AssertionError("Une source instable doit être refusée")
            assert not archive.exists()
            return
        empty = capture("user@host", "/root", "config", archive, 1000)
    assert transfers == [False, True] and empty == hashlib.sha256(b"./empty\0").hexdigest()
    with tarfile.open(archive, "r:gz") as packed:
        item = packed.getmember("./content")
        assert packed.extractfile(item).read() == b"b"
        assert (item.uid, item.gid, item.mode) == (123, 321, 0o640)
    archive.unlink()


with tempfile.TemporaryDirectory() as test_root:
    exercise(Path(test_root), changing=False)
    exercise(Path(test_root), changing=True)
