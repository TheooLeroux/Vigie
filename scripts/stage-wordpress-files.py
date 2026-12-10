"""Capture a live o2switch document root using a private, reconciled rsync mirror."""
import hashlib
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import tarfile
import tempfile


def inventory(ssh, remote, root, limit):
    # NUL-delimited paths also support spaces, tabs and line breaks in media names.
    command = 'root=' + shlex.quote(root) + ' && test "$(realpath -- "$root")" = "$root" && cd -- "$root"'
    command += " && LC_ALL=C find . -printf '%y:%m:%U:%G:%s:%T@:%C@:%i %p\\0'"
    result = subprocess.run([*ssh, remote, command], stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=True, timeout=180)
    if not result.stdout.endswith(b"\0"):
        raise ValueError("Inventaire de la racine tronqué")
    entries = {}
    total = 0
    for record in result.stdout[:-1].split(b"\0"):
        metadata, raw_path = record.split(b" ", 1)
        kind, mode, uid, gid, size, mtime, ctime, inode = metadata.decode("ascii").split(":")
        path = os.fsdecode(raw_path)
        if path != "." and (not path.startswith("./") or any(p in {"", ".", ".."} for p in path[2:].split("/"))):
            raise ValueError("Chemin inattendu")
        if kind not in {"d", "f"} or path in entries:
            raise ValueError("Type de fichier ou doublon inattendu")
        entries[path] = (kind, int(mode, 8), int(uid), int(gid), int(size), mtime, ctime, inode)
        if kind == "f":
            total += int(size)
    if total > limit or entries.get(".", (None,))[0] != "d":
        raise ValueError("Périmètre des fichiers hors limite")
    return entries


def stable(first, last):
    # Ignore directory timestamps. Temporary names can come and go without
    # changing any file being restored. Preserve directory identity and access.
    return first.keys() == last.keys() and all(
        first[name] == item if item[0] == "f" else first[name][:4] + first[name][7:] == item[:4] + item[7:]
        for name, item in last.items()
    )


def pack(directory, entries, destination):
    empty = hashlib.sha256()
    with tarfile.open(destination, "w:gz", compresslevel=4) as archive:
        for name in sorted(entries, key=os.fsencode):
            kind, mode, uid, gid, size, mtime, _, _ = entries[name]
            path = directory / name
            status = path.lstat()
            # Every ancestor is checked before its children in this sorted tree.
            info = tarfile.TarInfo(name)
            info.mode, info.uid, info.gid = mode, uid, gid
            info.mtime = int(mtime.split(".")[0])
            info.pax_headers = {"mtime": mtime.rstrip("0").rstrip(".")}
            if kind == "d" and stat.S_ISDIR(status.st_mode):
                info.type = tarfile.DIRTYPE
                archive.addfile(info)
            elif kind == "f" and stat.S_ISREG(status.st_mode) and size == status.st_size:
                info.size = size
                with path.open("rb") as source:
                    archive.addfile(info, source)
                if size == 0:
                    empty.update(os.fsencode(name) + b"\0")
            else:
                raise ValueError("Le miroir local diffère de l’inventaire")
    return empty.hexdigest()


def capture(remote, root, config, destination, limit):
    ssh = ["ssh", "-F", config, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
           "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", "-o", "ControlPath=none",
           "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]
    with tempfile.TemporaryDirectory(prefix="mirror-", dir=destination.parent) as temp:
        directory = Path(temp)
        previous = inventory(ssh, remote, root, limit)
        args = ["rsync", "--recursive", "--links", "--times", "--omit-dir-times", "--protect-args",
                "--chmod=Du+rwx,Fu+r", "--delete", "--compress", "--rsh", shlex.join(ssh)]
        # The receiver creates readable files even when source modes are restrictive.
        # The tar uses the original modes and numeric ownership from the verified host.
        for attempt in range(4):
            sync = subprocess.run([*args, *(["--checksum"] if attempt else []),
                                   remote + ":" + root + "/", str(directory) + "/"],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1800)
            if sync.returncode not in {0, 24}:
                raise ValueError("Synchronisation des fichiers refusée")
            current = inventory(ssh, remote, root, limit)
            if attempt and sync.returncode == 0 and stable(previous, current):
                return pack(directory, current, destination)
            previous = current
        raise ValueError("La racine continue de changer pendant les contrôles")


if __name__ == "__main__":
    remote, root, config, output, limit = sys.argv[1:]
    print(capture(remote, root, config, Path(output), int(limit)))
