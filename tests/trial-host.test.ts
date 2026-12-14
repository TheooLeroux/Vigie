import assert from "node:assert/strict";
import test from "node:test";
import { comparePlan, vercelProfile } from "../src/lib/updates/trial-host";

test("Le manifeste, la production et les réglages Vercel doivent concorder",()=>{
  const base={nodeVersion:"24.x",buildCommand:"npm run build"};
  assert.equal(vercelProfile([base],"","build","24","^24").status,"passed");
  assert.equal(vercelProfile([base],"","build","26.13.0","26.13.0").status,"blocked");
  assert.equal(vercelProfile([base,{installCommand:"other"}],"","build","24").status,"incomplete");
  assert.equal(vercelProfile([{nodeVersion:"24.x",installCommand:"npm ci --prefix ../.."}],"apps/api","vercel-build","24").status,"passed");
});
test("Le plan Railpack doit reprendre la construction et le démarrage sans l’exécuter",()=>{
  const build={builder:"NIXPACKS",buildCommand:"pnpm install && pnpm build"};
  const deploy={startCommand:"npx serve dist -s -l $PORT"};
  const plan={steps:[{name:"build",commands:[{cmd:build.buildCommand}]}],deploy};
  assert.equal(comparePlan(plan,{build,deploy}).status,"passed");
  assert.equal(comparePlan({...plan,steps:[]},{build,deploy}).status,"blocked");
  assert.equal(comparePlan({...plan,deploy:{startCommand:"other"}},{build,deploy}).status,"blocked");
  assert.throws(()=>comparePlan(plan,{build,deploy:{startCommand:"other"}}));
});
