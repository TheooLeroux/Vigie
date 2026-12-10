import "./shared-lock-candidate.test.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectSharedLock,lockNameFor } from "../src/lib/updates/shared-lock";

for (const manager of ["pnpm","npm"] as const) test("Précontrôle multi-membres " + manager, async () => {
  const dir = await mkdtemp(join(tmpdir(),"vigie-test-workspace-"));
  const apps = ["apps/api","packages/shared"];
  const manifest = { name:"@test/api", scripts:{"vercel-build":"tsc",build:"tsc"}, dependencies:{lib:"^1.0.0"} };
  const sibling = {name:"@test/shared",devDependencies:{compiler:"^2.0.0"}};
  const declarations = ["apps/*","packages/*"];
  const root = manager === "pnpm" ? {packageManager:"pnpm@11.23.0"} : {workspaces:declarations};
  const lock = manager === "npm" ? {lockfileVersion:3,packages:{"":root,[apps[0]]:manifest,[apps[1]]:sibling}} :
    {importers:{".":{},[apps[0]]:{dependencies:{lib:{specifier:"^1.0.0",version:"1.0.0"}}},[apps[1]]:{devDependencies:{compiler:{specifier:"^2.0.0",version:"2.0.0"}}}}};
  const names = ["package.json",lockNameFor(manager),...apps.map(p=>p+"/package.json")];
  const inspect = () => inspectSharedLock(dir,names,manager,manager === "pnpm" ? "@test/api" : apps[0],manager === "pnpm");
  try {
    for (const app of apps) await mkdir(join(dir,app),{recursive:true});
    await writeFile(join(dir,"package.json"),JSON.stringify(root));
    await writeFile(join(dir,lockNameFor(manager)),JSON.stringify(lock));
    await writeFile(join(dir,"pnpm-workspace.yaml"),JSON.stringify({packages:declarations}));
    await writeFile(join(dir,apps[0],"package.json"),JSON.stringify(manifest));
    await writeFile(join(dir,apps[1],"package.json"),JSON.stringify(sibling));
    const profile = await inspect();
    assert.equal(profile.member,apps[0]);
    assert.deepEqual(profile.members,apps);
    assert.match(profile.lockHash,/^[a-f0-9]{64}$/);
    await writeFile(join(dir,apps[1],"package.json"),JSON.stringify({...sibling,devDependencies:{}}));
    await assert.rejects(inspect,/Manifeste différent/);
    names.push("apps/other/package.json");
    await assert.rejects(inspect,/membres du verrou/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
