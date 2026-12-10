import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { nextTraceVersions } from "../src/lib/updates/next-trace-versions";

test("Le build et la collecte recoupent la trace de chaque route avec le verrou de la même révision", async () => {
  const root = await mkdtemp(join(tmpdir(), "vigie-next-trace-"));
  const sha = "a".repeat(40), route = join(root, ".next/server/app");
  const lock = Array.from({ length: 60 }, (_,i) => ({ name: "pkg-" + i, version: "1.0.0" }));
  try {
    await mkdir(route, { recursive: true });
    for (const p of lock) {
      const dir = join(root,"node_modules",p.name);
      await mkdir(dir,{ recursive: true });
      await writeFile(join(dir,"package.json"), JSON.stringify(p));
    }
    await writeFile(join(route, "page.js.nft.json"), JSON.stringify({ version: 1,
      files: [...lock.map(p => "../../../node_modules/" + p.name + "/package.json"), "../../../.env"] }));
    const log = execFileSync(process.execPath,[join(process.cwd(),"scripts/collect-next-traces.mjs")],{
      cwd:root,env:{ ...process.env,VERCEL:"1",VERCEL_GIT_COMMIT_SHA:sha },encoding:"utf8",
    });
    const chunks = log.trim().split(/\r?\n/);
    assert.ok(chunks.length > 1);
    assert.doesNotMatch(log, /\.env|pkg-1/);
    const proof = nextTraceVersions(chunks.toReversed(),sha,lock);
    assert.equal(proof?.routes[0].route, "app/page");
    assert.equal(proof?.routes[0].packages.length, 60);
    assert.equal(nextTraceVersions(chunks,sha,lock.slice(1))?.routes[0].unmatched, 1);
    assert.equal(nextTraceVersions(chunks.slice(1),sha,lock), undefined);
    assert.equal(nextTraceVersions(chunks,"b".repeat(40),lock), undefined);
    assert.equal(nextTraceVersions([...chunks,chunks[0]],sha,lock), undefined);
  } finally { await rm(root,{ recursive:true, force:true }); }
});
