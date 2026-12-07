import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { staticCaptureScript } from "../scripts/backup-worker";

test("La capture tolère une date de dossier modifiée et refuse les changements de fichiers", async t => {
  const bash = process.platform === "win32" ? join(process.env.ProgramFiles || "C:/Program Files", "Git/bin/bash.exe") : "bash";
  if (process.platform === "darwin" || (process.platform === "win32" && !existsSync(bash))) return t.skip("Outils GNU requis.");
  const cwd = await mkdtemp(join(tmpdir(), "vigie-capture-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(join(cwd, "site"));
  await writeFile(join(cwd, "site/index.html"), "fixture");
  await writeFile(join(cwd, "site/.hidden file"), "included");
  await writeFile(join(cwd, "site/empty file"), "");
  const shell = (command: string) => spawnSync(bash, ["-c", 'export PATH=/usr/bin:/bin:$PATH\n' + command], { cwd });
  const path = shell("cd site && pwd -P");
  assert.equal(path.status, 0, path.stderr.toString());
  const script = staticCaptureScript(path.stdout.toString().trim(), "files");
  function capture(afterTar: string, beforeTar = ":") {
    return shell('tar() { ' + beforeTar + '; command tar "$@" || return; ' + afterTar + '; }\n' + script);
  }
  const stable = capture('touch -d yesterday . "empty file"');
  assert.equal(stable.status, 0, stable.stderr.toString());
  await writeFile(join(cwd, "files.tar.gz"), stable.stdout);
  const list = shell("tar -tzf files.tar.gz");
  assert.equal(list.status, 0, list.stderr.toString());
  assert.deepEqual(list.stdout.toString().trim().split("\n").sort(), ["./", "./.hidden file", "./empty file", "./index.html"]);
  async function pack(result: ReturnType<typeof capture>, name: string) {
    const hash = result.stderr.toString().match(/VIGIE_EMPTY_SHA256=([a-f0-9]{64})/);
    assert.ok(hash);
    const path = join(cwd, name + ".tar.gz");
    await writeFile(path, result.stdout);
    return spawnSync(process.env.VIGIE_BACKUP_PYTHON || (process.platform === "win32" ? "python" : "python3"),
      ["scripts/pack-site-backup.py", path, "-", join(cwd, name + ".zip"), "-", "fixture.invalid", hash[1]]);
  }
  const packed = await pack(stable, "stable");
  assert.equal(packed.status, 0, packed.stderr.toString());
  const transient = capture(': > "empty file"', 'echo content > "empty file"');
  assert.equal(transient.status, 0, transient.stderr.toString());
  const rejected = await pack(transient, "transient");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr.toString(), /fichiers vides/);
  for (const change of ["echo added > new-file", "echo updated >> index.html", "rm -- new-file"]) {
    const changed = capture(change);
    assert.equal(changed.status, 1, changed.stderr.toString());
    assert.match(changed.stderr.toString(), /VIGIE_BACKUP_ERROR=changed/);
  }
});
