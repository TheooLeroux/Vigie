import test from "node:test";
import assert from "node:assert/strict";
import { chooseTrials, exactLock, peerGroups, reuseTrial, trialKey } from "../src/lib/updates/trial-decision";
test("Conserve ensemble un plugin et la version de son moteur devenue obligatoire",async()=>{
  const changes=["plugin","other","compiler","engine"].map(n=>n+" · 1.0.0 → 2.0.0");
  const groups=await peerGroups(changes,async name=>[{version:"2.0.0",peerDependencies:name==="plugin"?{engine:"^2"}:undefined}]);
  assert.deepEqual(groups,[[changes[0],changes[3]],[changes[1],changes[2]]]);
  const d=await chooseTrials(changes,changes,[],async items=>result(!items.includes(changes[1]) &&
    items.includes(changes[0])===items.includes(changes[3])),async()=>undefined,8,Infinity,async()=>groups);
  assert.deepEqual(d.selected,[changes[0],changes[3],changes[2]]);
});
const result=(ok:boolean)=>({scope:"test",status:ok?"passed" as const:"blocked" as const,message:"TypeScript"});
test("Retient uniquement une combinaison réellement exécutée avec une version intermédiaire",async()=>{
  const changes=["a","b","c","d"];
  const calls:string[][]=[];
  const selected=await chooseTrials(changes,changes,["a","b"],async group=>{
    calls.push(group);
    return result(!group.includes("c"));
  },async name=>name==="c"?"c2":undefined);
  assert.deepEqual(selected.selected,["a","b","c2","d"]);
  assert.deepEqual(calls.at(-1),selected.selected);
  assert.match(selected.deferred[0].reason,/Ajout isolé.*TypeScript/);
  assert.equal(selected.limited,false);
});
test("Aucune union implicite, aucun candidat rejeté par le contrôle des alertes",async()=>{
  const run=await chooseTrials(["a","b","c","d"],["a","b","c"],["a"],async changes=>{
    assert.ok(!changes.includes("d"));
    return result(changes.length===1);
  },async()=>undefined,2);
  assert.deepEqual(run.selected,["a"]);
  assert.equal(run.limited,true);
  assert.equal(run.deferred.length,3);
  assert.equal(run.attempts,2);
});
test("Les verrous npm et pnpm doivent confirmer les versions exactes",()=>{
  for (const raw of ['{"packages":{"node_modules/a":{"version":"2.0.0"}}}',"importers:\n  .:\n    dependencies:\n      a:\n        version: 2.0.0(b@1.2.3)"]) {
    assert.equal(exactLock(raw,["a · 1.0.0 → 2.0.0"]),true);
    assert.equal(exactLock(raw,["a · 1.0.0 → 2.0.1"]),false);
  }
});
test("Une preuve réussie est réutilisable uniquement à périmètre inchangé",async()=>{
  let count=0;
  const store=new Map<string,string>();
  const db=async()=>({prepare:()=>({get:(k:string)=>({data:store.get(k)}),run:(k:string,v:string)=>store.set(k,v)})});
  const run=(deployment:string,lock:string)=>reuseTrial(trialKey([deployment,lock]),async()=>String(++count),
    raw=>result(raw!=="1"),db as never);
  await run("d","l");await run("d","l");
  assert.match((await run("d","l")).message,/réutilisé/);
  await run("e","l");await run("e","m");
  assert.equal(count,4);
});
