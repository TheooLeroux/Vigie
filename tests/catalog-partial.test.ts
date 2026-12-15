import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CatalogResolution } from "../src/components/catalog-resolution";
import { inspectCatalog } from "../src/lib/updates/catalog-plan";
import { readCatalogLock, pinnedInput, type Versions } from "../src/lib/updates/catalog-lock";
import { verifyPins } from "../src/lib/updates/catalog-partial";

const before={app:"1.0.0",other:"1.0.0"};
const proposed={app:"2.0.0",other:"1.1.0"};
const release="1.0.2";
const rules=[{parent:"app@2.0.0",child:"lib",from:"1.0.0",to:release}];
const inventory=[{name:"app",version:before.app},{name:"other",version:before.other},{name:"lib",version:"1.0.1"}];
const input={before,proposed,node:"24.24.0",limits:{},inventory,
  replan:async (limits:Versions)=>({...proposed,...limits})};
const scan=async (items:typeof inventory)=>items.map(p=>({...p,ids:p.name==="lib"&&p.version==="1.0.0"?["A"]:[]}));
const tools={scan,repair:async()=>undefined,catalog:async()=>[{version:"2.0.0"},{version:"1.0.4",deprecated:"old"},
  {version:"1.0.3",engines:{node:"<18"}},{version:release},{version:"1.0.1"}]};
function lock(manager:"npm"|"pnpm",versions:Versions,child:string,otherChild?:string) {
  function artifact(name:string,version:string,deps?:Versions) {
    return {version,dependencies:deps,resolved:"https://registry.npmjs.org/"+name+"/-/pkg.tgz",integrity:"sha512-YQ=="};
  }
  const packages:Record<string,unknown>={"":{dependencies:versions},"node_modules/lib":artifact("lib",child)};
  const snapshots:Record<string,unknown>={["lib@"+child]:{}};
  for (const [name,v] of Object.entries(versions)) {
    const deps=name==="app"?{lib:child}:otherChild?{lib:otherChild}:{};
    packages["node_modules/"+name]=artifact(name,v,deps as Versions);
    snapshots[name+"@"+v]={dependencies:deps};
  }
  if(otherChild){
    packages["node_modules/other/node_modules/lib"]=artifact("lib",otherChild);
    snapshots["lib@"+otherChild]={};
  }
  const pnpm={lockfileVersion:"9.0",importers:{".":{dependencies:Object.fromEntries(
    Object.entries(versions).map(([name,v])=>[name,{specifier:v,version:v}]))}},
    packages:Object.fromEntries(Object.keys(snapshots).map(k=>[k,{resolution:{integrity:"sha512-YQ=="}}])),snapshots};
  const raw=manager==="npm"?JSON.stringify({lockfileVersion:3,packages}):"---\n"+JSON.stringify(pnpm);
  const result=readCatalogLock(raw,manager,versions);
  if ("reason" in result)throw new Error();
  return result;
}

for(const manager of ["npm","pnpm"] as const){
  test(manager+" · conserve les changements avec une règle ciblée et un contrôle OSV complet",async()=>{
    let runs=0;
    const checked=await inspectCatalog({...input,manager,trial:async(versions,selected,pins,node)=>{
      runs++;
      assert.deepEqual(versions,proposed);
      assert.deepEqual(pins,rules);
      assert.equal(node,input.node);
      assert.equal(selected.hash,lock(manager,proposed,release).hash);
      return [{scope:"Compilation",status:"blocked",message:"Erreur de types"}];
    }},{...tools,
      resolve:async(m,_,v,__,___,pins)=>lock(m,v,pins?.[0]?.to??(v.app===before.app?"1.0.1":"1.0.0"))});
    assert.equal(runs,1);
    assert.equal(checked.report.partial?.trials?.[0].status,"blocked");
    assert.doesNotMatch(JSON.stringify(checked.report),/registry.npmjs.org/);
    assert.deepEqual(checked.versions,proposed);
    assert.deepEqual(checked.report.partial?.pins,rules);
    assert.equal(checked.report.status,"review");
    assert.equal(checked.report.added,0);
    assert.equal(checked.report.manual,true);
    assert.deepEqual(checked.report.partial?.avoided,["lib A"]);
    assert.equal(checked.report.digest,lock(manager,proposed,release).hash);
    assert.match(renderToStaticMarkup(createElement(CatalogResolution,{selection:{node:input.node,
      examined:2,changes:["app","other"],residual:0,simulated:true,lock:checked.report}})),/app@2.0.0/);
    const data=pinnedInput(manager,proposed,rules).split("\n").map(v=>JSON.parse(v));
    assert.deepEqual(data.at(-1).dependencies,proposed);
    assert.deepEqual(data[0].overrides,manager==="npm"?{"app@2.0.0":{lib:release}}:{"app@2.0.0>lib":release});
  });
  test(manager+" · reporte uniquement le parent responsable si la règle indirecte échoue",async()=>{
    const checked=await inspectCatalog({...input,manager},{...tools,
      resolve:async(m,_,v)=>lock(m,v,v.app===before.app?"1.0.1":"1.0.0")});
    assert.deepEqual(checked.versions,{...proposed,app:before.app});
    assert.deepEqual(checked.report.partial?.held,["app"]);
    assert.equal(checked.report.added,0);
    assert.deepEqual(checked.report.partial?.pins,[]);
  });
  test(manager+" · refuse une règle qui atteint un autre parent",()=>{
    assert.equal(verifyPins(lock(manager,proposed,"1.0.0","1.0.1"),lock(manager,proposed,release,release),rules),false);
  });
}

test("Aucune alternative sur contrôle incomplet, alerte de substitution ou verrou refusé",async()=>{
  for(const mode of ["missing","new","broken","stale"]){
    let calls=0;
    const checked=await inspectCatalog({...input,manager:"npm"},{...tools,
      resolve:async(m,_,v)=>{
        if(calls++ && mode==="broken")throw Error("secret");
        return lock(m,v,calls===1?"1.0.0":release);
      },scan:async items=>{
        const found=await scan(items);
        if(calls===1)return found;
        if(mode==="missing")return found.slice(1);
        return found.map(p=>({...p,ids:p.name===(mode==="stale"?"other":"app")?["B"]:[]}));
      }});
    assert.equal(checked.versions,undefined);
    assert.equal(checked.report.partial,undefined);
    assert.equal(checked.report.status,"regression");
    assert.equal(checked.report.added,1);
    assert.doesNotMatch(JSON.stringify(checked.report),/secret/);
  }
});
test("Aucun remplacement global, régressif, direct ou hors majeure",()=>{
  for(const change of [{parent:"app"},{parent:"app@*"},{child:"app"},{child:"__proto__"},{to:"0.1.0"},{to:"2.0.1"},{to:"1.0.0"}])
    assert.throws(()=>pinnedInput("npm",proposed,[{...rules[0],...change}]));
});
