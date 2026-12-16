import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { postgresRestore, recoveryEvidence, verifyRestore } from "../src/lib/updates/postgres-rehearsal";
import { runCommand } from "../src/lib/updates/process";

test("Restauration PostgreSQL · les trois comptages doivent correspondre, y compris pour un export vide",()=>{
  assert.deepEqual(verifyRestore("verified 12 12 7\n",12),{readable:12,populated:7});
  assert.deepEqual(verifyRestore("verified 0 0 0",0),{readable:0,populated:0});
  for (const bad of ["verified 12 1 1","verified 1 12 1","verified 12 12 13","12","verified 12 12 1\nsecret"])
    assert.throws(()=>verifyRestore(bad,12));
  assert.throws(()=>verifyRestore("verified 0 1 0",0));
  const meta={imageDigest:"sha256:"+"a".repeat(64),volumeId:crypto.randomUUID(),deploymentId:crypto.randomUUID(),tables:[0,12]};
  const verified={major:"18",restarted:true,readable:[0,12],populated:[0,5]};
  assert.ok(recoveryEvidence.safeParse({...meta,verified}).success);
  assert.ok(!recoveryEvidence.safeParse(meta).success);
  for (const change of [{restarted:false},{readable:[12,0]},{readable:[0]},{populated:[1,0]},{populated:[]}])
    assert.ok(!recoveryEvidence.safeParse({...meta,verified:{...verified,...change}}).success);
});

test("Docker · restauration de tables vides et remplies, arrêt et reprise, détection de perte",{
  skip:process.env.VIGIE_TEST_DOCKER!=="1"
},async()=>{
  const simulate=(corrupt=false,empty=false)=>{
    const script=postgresRestore.replaceAll("/backup.dump","/tmp/demo.dump")
      .replace("  createdb trial",`  createdb fixture
  ${empty?"":'psql -X -q -v ON_ERROR_STOP=1 -d fixture -c "create table a(n int); insert into a values (1),(2); create table b(n int)" >/dev/null'}
  pg_dump -Fc -f /tmp/demo.dump fixture
  createdb trial`)
      .replace("  scan >/tmp/after",corrupt?'  psql -X -q -d trial -c "truncate table a"\n  scan >/tmp/after':"  scan >/tmp/after");
    return runCommand("docker",["run","--rm","--network=none","--read-only","--cap-drop=ALL","--user=postgres",
      "--security-opt=no-new-privileges","--pids-limit=120","--memory=1g","--tmpfs","/tmp:rw,noexec,nosuid,size=768m",
      "--entrypoint","sh",process.env.VIGIE_TEST_PG_IMAGE||"postgres:18-bookworm","-ec",script],{timeout:180000});
  };
  assert.deepEqual(verifyRestore(await simulate(),2),{readable:2,populated:1});
  assert.deepEqual(verifyRestore(await simulate(false,true),0),{readable:0,populated:0});
  await assert.rejects(simulate(true));
});
