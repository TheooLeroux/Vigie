import { authFixture } from "./auth-fixture";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GET, POST } from "../src/app/api/[...path]/route";
import { dueBackupSlot, expiredBackupIds, hasVerifiedBackup, runBackup } from "../src/lib/backups";
import { createProject } from "../src/lib/db";
import { sqliteDatabase } from "../src/lib/db-sqlite";
import { runCommand } from "../src/lib/updates/process";
import { createProjectSchema } from "../src/lib/validation";

test("Le miroir WordPress reprend un fichier modifié et refuse une racine instable", async () => {
  await runCommand(process.platform === "win32" ? "python" : "python3", ["tests/staged-wordpress.py"]);
});

test("Le passage de 03 h 13 suit le calendrier de Paris en hiver et en été", () => {
  assert.equal(dueBackupSlot(new Date("2026-11-09T02:12:59Z")), "2026-11-02");
  assert.equal(dueBackupSlot(new Date("2026-11-09T02:13:00Z")), "2026-11-09");
  assert.equal(dueBackupSlot(new Date("2026-07-06T01:12:59Z")), "2026-06-29");
  assert.equal(dueBackupSlot(new Date("2026-07-06T01:13:00Z")), "2026-07-06");
  assert.equal(dueBackupSlot(new Date("2026-07-08T19:00:00Z")), "2026-07-06");
});

test("La rétention garde cinq semaines et la dernière copie de chaque mois glissant", () => {
  const now = new Date("2026-11-30T07:00:00Z");
  const weeks = Array.from({ length: 120 }, (_, index) => {
    const created_at = new Date(now.getTime() - index * 7 * 24 * 60 * 60_000).toISOString();
    return { id: String(index), slot: created_at.slice(0, 10), created_at };
  });
  const expired = new Set(expiredBackupIds(weeks, now));
  const manual = Array.from({ length: 8 }, (_, index) => {
    const time = new Date(now.getTime() - index * 60_000).toISOString();
    return { id: "manual-" + index, created_at: time, slot: time };
  });
  assert.deepEqual(new Set(expiredBackupIds([...weeks, ...manual], now)), new Set([...expired, ...manual.slice(5).map(row => row.id)]));
  const kept = weeks.filter(week => !expired.has(week.id));
  assert.ok(kept.length <= 17);
  assert.deepEqual(kept.slice(0, 5), weeks.slice(0, 5));
  assert.ok(kept.every(week => week.created_at >= "2025-12-01"));
  for (const month of new Set(weeks.slice(5).map(week => week.created_at.slice(0, 7)).filter(month => month >= "2025-12"))) {
    assert.ok(kept.includes(weeks.find(week => week.created_at.startsWith(month))!));
  }
});

const fixtureCapture = `
import io, pathlib, sys, tarfile
def add(tar, name, data):
    entry = tarfile.TarInfo(name)
    entry.size = len(data)
    tar.addfile(entry, io.BytesIO(data))
with tarfile.open(sys.argv[1], "w:gz") as tar:
    add(tar, "./wp-config.php", b"<?php /* fixture */")
    add(tar, "./index.php", b"<?php /* fixture */")
    entry = tarfile.TarInfo("./wp-content")
    entry.type = tarfile.DIRTYPE
    tar.addfile(entry)
    add(tar, "./wp-content/photo.txt", b"fixture-media")
if sys.argv[3] == "valid":
    pathlib.Path(sys.argv[2]).write_bytes(b"-- MariaDB dump\\nCREATE TABLE wp_posts (id int);\\n-- Dump completed on 2026-11-09\\n")
`;

test("Le ZIP vérifié s’affiche une seule fois et se télécharge uniquement avec une session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vigie-backup-test-"));
  process.env.VIGIE_BACKUP_DIRECTORY = directory;
  const python = process.env.VIGIE_BACKUP_PYTHON || (process.platform === "win32" ? "python" : "python3");
  try {
    const project = await createProject("live", createProjectSchema.parse({ name: "Copie WP" }));
    const sqlite = sqliteDatabase();
    sqlite.exec(`CREATE TABLE project_backups (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slot TEXT NOT NULL, state TEXT NOT NULL,
      owner TEXT NOT NULL, next_attempt_at TEXT NOT NULL, created_at TEXT, bytes BIGINT, UNIQUE(project_id, slot)
    );`);
    const legacyId = randomUUID();
    sqlite.prepare("INSERT INTO project_backups VALUES(?,?,?,'expired',?,?,?,NULL)")
      .run(legacyId, project.id, "2025-11-03", randomUUID(), "2025-11-03", "2025-11-03");
    let packs = 0;
    const capture = (mode: "valid" | "partial") => async (folder: string, output: string) => {
      packs++;
      const files = join(folder, "files.tar.gz");
      const database = join(folder, "database.sql");
      await runCommand(python, ["-c", fixtureCapture, files, database, mode]);
      await runCommand(python, ["scripts/pack-site-backup.py", files, database, output, project.id, "wp.example.test"]);
    };
    const slot = new Date("2026-11-09T02:13:00Z");
    const results = await Promise.all([runBackup(project.id, capture("valid"), slot), runBackup(project.id, capture("valid"), slot)]);
    assert.equal(packs, 1);
    assert.equal(await hasVerifiedBackup(project.id, slot), true);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(sqlite.prepare("SELECT source_id FROM project_backups WHERE id=?").get(legacyId)?.source_id, "project:" + project.id);
    await assert.rejects(runBackup(project.id, capture("partial"), new Date("2026-11-16T02:13:00Z")));
    const [{ cookie }, [name]] = await Promise.all([authFixture(), readdir(directory)]);
    assert.match(name, /^[a-f0-9-]+\.zip$/);
    const get = (path: string[], authenticated = true) => GET(
      new Request(`http://127.0.0.1:3001/api/${path.join("/")}`, { headers: authenticated ? { cookie } : {} }),
      { params: Promise.resolve({ path }) },
    );
    const listing = await get(["backups"]);
    assert.equal(listing.status, 200);
    const invalidRequest = (authenticated: boolean) => POST(new Request("http://127.0.0.1:3001/api/backups", {
      method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { cookie } : {}) },
      body: JSON.stringify({ scope: "unknown" }),
    }), { params: Promise.resolve({ path: ["backups"] }) });
    assert.equal((await invalidRequest(false)).status, 401);
    assert.equal((await invalidRequest(true)).status, 400);
    const targets = await get(["backups", "targets"]);
    assert.equal(targets.status, 200);
    assert.deepEqual(await targets.json(), []);
    const groups = await listing.json();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].projectName, project.name);
    assert.deepEqual(groups[0].latestAttempt, { slot: "2026-11-16", state: "failed" });
    assert.equal(groups[0].backups.length, 1);
    const [{ id, createdAt }] = groups[0].backups;
    assert.equal(createdAt, slot.toISOString());
    assert.doesNotMatch(JSON.stringify(groups), /sha256|transfer|example\.test/);

    const route = ["backups", id, "download"];
    assert.equal((await get(route, false)).status, 401);
    assert.equal((await get(["backups", randomUUID(), "download"])).status, 404);
    const response = await get(route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.match(response.headers.get("content-disposition")!, /attachment;.*2026-11-09\.zip/);
    const downloaded = Buffer.from(await response.arrayBuffer());
    assert.equal(Number(response.headers.get("content-length")), downloaded.length);
    const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    assert.equal(sha(downloaded), sha(await readFile(join(directory, name))));
    await unlink(join(directory, name));
    assert.equal((await get(route)).status, 404);
    const missingGroups = await (await get(["backups"])).json();
    assert.equal(missingGroups[0].latestAttempt.state, "failed");
    assert.deepEqual(missingGroups[0].backups, []);

    const sites = [
      { installationId: "one", projectId: project.id, domain: "one.example.test" },
      { installationId: "two", projectId: project.id, domain: "two.example.test" },
      { installationId: "unlinked", projectId: null, domain: "unlinked.example.test" },
    ];
    const copy = (_folder: string, output: string) => writeFile(output, downloaded);
    assert.deepEqual(await Promise.all(sites.map(site => runBackup(site, copy, slot))), [true, true, true]);
    assert.equal(await hasVerifiedBackup(sites[0], slot), true);
    assert.equal(await hasVerifiedBackup({ ...sites[0], projectId: randomUUID() }, slot), false);
    assert.equal(await hasVerifiedBackup(sites[0], new Date("2026-11-16T02:13:00Z")), false);
    assert.deepEqual(await Promise.all(sites.map(site => runBackup(site, copy, slot))), [false, false, false]);
    const bySite = (await (await get(["backups"])).json()).filter((group: { id: string }) => group.id.startsWith("o2switch:"));
    assert.deepEqual(bySite.map((site: { projectName: string }) => site.projectName), sites.map(site => site.domain));
    assert.ok(bySite.every((site: { backups: unknown[] }) => site.backups.length === 1));
    const unlinked = await get(["backups", bySite[2].backups[0].id, "download"]);
    assert.equal(unlinked.status, 200);
    assert.equal((await unlinked.arrayBuffer()).byteLength, downloaded.length);
    const stored = sqlite.prepare("SELECT owner FROM project_backups WHERE source_id=?").get("o2switch:one");
    await unlink(join(directory, stored!.owner + ".zip"));
    await assert.rejects(hasVerifiedBackup(sites[0], slot), /indisponible/);
    const linked = { provider:"vercel" as const, remoteId:"prj_test", projectId:project.id };
    const component = { ...linked, component:"postgres" as const };
    assert.equal(await runBackup(component,capture("valid"),slot),true);
    assert.equal(await hasVerifiedBackup(component,slot),true);
    assert.equal(await hasVerifiedBackup(linked,slot),false);
    const components = await (await get(["backups"])).json() as {id:string;projectName:string}[];
    assert.match(components.find(g=>g.id === "vercel:prj_test:postgres")!.projectName,/PostgreSQL/);
    process.env.VIGIE_MANUAL_BACKUP_SLOT = "2026-11-09T12:15:00.000Z";
    try {
      assert.equal(await hasVerifiedBackup(component, slot), false);
      assert.equal(await runBackup(component, copy, slot), true);
      assert.equal(await runBackup(component, copy, slot), false);
      const history = await (await get(["backups"])).json() as {id: string; backups: {slot: string}[]}[];
      assert.deepEqual(history.find(group => group.id === "vercel:prj_test:postgres")?.backups.map(item => item.slot),
        ["2026-11-09T12:15:00.000Z", "2026-11-09"]);
    } finally { delete process.env.VIGIE_MANUAL_BACKUP_SLOT; }
  } finally {
    delete process.env.VIGIE_BACKUP_DIRECTORY;
    for (const name of await readdir(directory)) await unlink(join(directory, name));
    await rmdir(directory);
  }
});
