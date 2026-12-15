import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UpdateTrials } from "../src/components/update-trials";
import { assessmentResultIsSafe } from "../src/lib/updates/assessment";
import { hookEdit, additionalEdits, correctionDiagnostic, correctedSource, explainUnmatched, planCorrection, type CorrectionTrial } from "../src/lib/updates/source-correction";
import { compareCorrection, trialKind, runCorrectionTrial, offlineArguments } from "../src/lib/updates/isolated-review";
import type { UpdateTarget } from "../src/lib/updates/types";

const {matchesDiagnostic,lintEvidence,lintLocations,hookSuggestions} = createRequire(import.meta.url)("../scripts/isolated-review.cjs");
const reason = "Mise à jour bloquée. components/contact-content.tsx, ligne 3 (TS2769). Zod 4 refuse l’option errorMap. Adaptez le schéma du formulaire.";
const zod = correctionDiagnostic(reason)!;
const eslint = correctionDiagnostic("Mise à jour bloquée. src/pages/onboarding/Step8Results.tsx, ligne 6. Corrigez la règle ESLint @typescript-eslint/no-unused-vars pour que la compilation CI réussisse.")!;
const schema = 'import {z} from "zod";\nconst schema = z.enum(["a","b"], {\n  errorMap: () => ({message: "Choix requis"})\n});';
const commit = "b".repeat(40);
const correction = ():CorrectionTrial => ({description:{...zod,symbol:"errorMap",commit,status:"incomplete"},content:"private",changes:[],callLine:2});

test("Le bilan exige le diagnostic précis et une racine Git autonome",()=>{
  const target = {mode:"git",provider:"vercel",root:"",unavailable:reason,sourceBlock:reason} as UpdateTarget;
  assert.equal(trialKind(target),"correction");
  assert.equal(trialKind({...target,root:"apps/demo"}),undefined);
  assert.equal(trialKind({...target,unavailable:"autre"}),undefined);
  for (const path of ["../demo.tsx","/app.tsx","node_modules/app.tsx","app//demo.tsx","test.d.ts","file.js"]) {
    assert.equal(correctionDiagnostic(reason.replace(zod.file,path)),undefined);
  }
  assert.equal(correctionDiagnostic(reason.replace("TS2769","TS2305")),undefined);
  assert.equal(correctionDiagnostic(reason+"\n"),undefined);
});

test("Zod 4 conserve le message, les espaces et les autres options du fichier",()=>{
  const source = schema.replaceAll("\n","\r\n")+'\r\n// errorMap';
  assert.equal(correctedSource(zod,source)?.content,source.replace("errorMap:","error:"));
  assert.equal(correctedSource({...zod,line:2},schema)?.symbol,"errorMap");
  for (const bad of [schema.replace('"zod"','"other"'),schema.replace("() =>","(ctx) =>"),
    schema.replace("message:","other:"),schema.replace("errorMap:","error: existing, errorMap:"),schema+"(",
    schema.replace("const schema =","const schema = (z: any) =>"),schema.replace("z.enum","other.enum"),schema.replace("const schema","\n\nconst schema")])
    assert.equal(correctedSource(zod,bad),undefined);
});

test("ESLint ne retire qu’un import unique sans référence JSX, type ou valeur",()=>{
  const unused = (input:string) => correctedSource(eslint,"\n".repeat(5)+input)?.content.trim();
  assert.equal(unused('import { A, B } from "x";\nconst x = <A/>;'),'import { A } from "x";\nconst x = <A/>;');
  assert.equal(unused('import { A, B } from "x";\ntype T = B;'),'import { B } from "x";\ntype T = B;');
  assert.equal(unused('import { A as Alias } from "x";\nconst a = 1;'),"const a = 1;");
  for (const input of ['import { A, B } from "x";','import A from "x"; void A;', 'import React from "react";',
    'import { A } from "x"; const x = <A />;', 'import "x";','const a = request();', 'import { A } from "x"; eval(A);'])
    assert.equal(unused(input),undefined);
});

test("ESLint exige chaque nom sur la même ligne avant l’essai d’un import groupé",()=>{
  const header = "\n".repeat(5);
  const edit = correctedSource(eslint,header+'import React, { A, B, C } from "x"; const u = <B />;',true);
  assert.equal(edit?.content.trim(),'import React, { B } from "x"; const u = <B />;');
  assert.equal(edit?.symbol,"A, C");
  const probe = {...eslint,symbol:edit!.symbol};
  const text = eslint.file+"\n  Line 6:10:  'A' is defined but never used  @typescript-eslint/no-unused-vars";
  const second = "\n  Line 6:18:  'C' is defined but never used  @typescript-eslint/no-unused-vars";
  assert.ok(!matchesDiagnostic(text,probe));
  assert.ok(!matchesDiagnostic(text+second.replace("6:18","7:18"),probe));
  assert.ok(matchesDiagnostic(text+second,probe));
  const lint = (...ids:string[]) => JSON.stringify([{filePath:"/tmp/"+probe.file,
    messages:ids.map(id=>({ruleId:"@typescript-eslint/no-unused-vars",line:6,message:"'"+id+"' is defined but never used."}))}]);
  assert.equal(lintEvidence(lint("A","C"),probe),"matched");
  assert.equal(lintEvidence(lint("A"),probe),undefined);
  assert.equal(lintEvidence(lint(),probe),"clear");
  assert.equal(lintEvidence(lint().replace(probe.file,"other.tsx"),probe),undefined);
  assert.match(explainUnmatched(eslint,header+"const n = request()"),/variable/);
  assert.match(explainUnmatched(eslint,header+'import React from "react"'),/Import/);
  assert.match(explainUnmatched(eslint,header+"interface Props {}"),/TypeScript/);
});

test("ESLint garde les appels et les positions lors du retrait des variables locales",()=>{
  const edit = (body:string) => correctedSource(eslint,"\n".repeat(4)+"const view = () => {\n"+body+"\n};",true);
  assert.match(edit("const x = request();")!.content,/void \(request\(\)\);/);
  assert.match(edit("const [x, setX] = useState(1); setX(2);")!.content,/const \[, setX\]/);
  assert.match(edit("const [x, setX] = useState(1); return x;")!.content,/const \[x, ,\]/);
  assert.match(edit("const [x, setX,] = useState(1); return x;")!.content,/const \[x, ,\]/);
  assert.equal(edit("const {unused: local, a, b} = props; return b;")?.symbol,"local, a");
  assert.match(edit("const {a, b}: Props = props; return b;")!.content,/const \{b\}: Props = props/);
  assert.doesNotMatch(edit("const name = 'abc';")!.content,/abc/);
  for (const body of ["let x = effect();","const x = effect(); return x;", "const x = effect(); const y = effect();",
    "const x = effect(), y = 1;", "const [x,y] = effect();", "const {x, ...rest} = effect(); return rest;",
    "const {x = effect(), y} = obj; return y;", "const x = /* garder */ effect();", "const x = obj.value;",
    "const X = () => null; return <X />;", "for (const x of items) {}"]) assert.equal(edit(body),undefined,body);
  assert.equal(correctedSource(eslint,"\n".repeat(5)+"export const x = effect();",true),undefined);
});

test("Le bilan décrit la variable et ne conserve ni source ni argument de l’appel",async()=>{
  const dir = mkdtempSync(join(tmpdir(),"local-constant-"));
  try {
    mkdirSync(join(dir,"src/pages/onboarding"),{recursive:true});
    const body = "\n".repeat(5)+'const unused = prepare("private");';
    writeFileSync(join(dir,eslint.file),body);
    const trial = await planCorrection(eslint,commit,dir,[eslint.file],"{}","{}","24");
    assert.equal(trial?.description.variable,"call");
    assert.equal(readFileSync(join(dir,eslint.file),"utf8"),body);
    const trials = await compareCorrection(trial!,"24",undefined,async after=>JSON.stringify(after ?
      {node:"24.1.0",passed:["eslint"],step:"test",reason:"no-tests"} :
      {node:"24.1.0",passed:[],step:"eslint",matched:true,reason:"lint"}));
    assert.equal(trial!.description.status,"linted");
    const review = {kind:"catalog" as const,offers:[],blocker:"ESLint",correction:trial!.description,trials};
    const html = renderToStaticMarkup(createElement(UpdateTrials,{review}));
    assert.match(html,/Conserver l’appel/);
    assert.doesNotMatch(html+JSON.stringify(review),/private|prepare\(|de l’import/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("Le contrôle TypeScript distingue les types corrigés et la construction encore bloquée",async()=>{
  for (const [passed,expected] of [[["tsc"],"typechecked"],[[],"incomplete"]] as const) {
    const trial = correction();
    await compareCorrection(trial,"24",undefined,async after=>JSON.stringify({node:"24.1.0",...(after ?
      {passed,step:"build",reason:"fonts"} : {passed:[],step:"tsc",matched:true,reason:"typescript"})}));
    assert.equal(trial.description.status,expected);
  }
  const trial = correction();
  await compareCorrection(trial,"24",undefined,async after=>JSON.stringify({node:"24.1.0",...(after ?
    {passed:["build"]} : {passed:[],step:"tsc",matched:true,reason:"typescript"})}));
  assert.equal(trial.description.status,"incomplete");
});

test("Le plan exige la révision, le chemin du fichier et une version Zod 4 admissible",async()=>{
  const dir = mkdtempSync(join(tmpdir(),"review-plan-"));
  try {
    mkdirSync(join(dir,"components"));
    writeFileSync(join(dir,zod.file),schema);
    const lock = JSON.stringify({packages:{"node_modules/zod":{version:"3.25.76"}}});
    const manifest = JSON.stringify({dependencies:{zod:"^3.0.0"}});
    const plan = (files:string[], allow:boolean) => planCorrection(zod,commit,dir,files,lock,manifest,"24",
      async()=>[{version:"4.6.7"},{version:"3.25.76"}],async(_,versions)=>allow ? versions : []);
    assert.equal(await plan([],true),undefined);
    assert.equal(await plan([zod.file],false),undefined);
    const candidate = await plan([zod.file],true);
    assert.deepEqual(candidate?.changes,["zod · 3.25.76 → 4.6.7"]);
    assert.equal(candidate?.description.commit,commit);
    assert.doesNotMatch(JSON.stringify(candidate?.description),/Choix requis/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("Les journaux bruts restent isolés et seule l’erreur attendue déclenche le second essai",()=>{
  const log = zod.file+"(3,5): error TS2769: No overload matches this call.\n'errorMap' does not exist in type 'ZodParams'";
  assert.ok(matchesDiagnostic(log,zod));
  assert.ok(matchesDiagnostic(log.replace("(3,","(2,"),{...zod,callLine:2}));
  assert.ok(!matchesDiagnostic(log,{...zod,line:33}));
  const probe = {...eslint,symbol:"Unused"};
  const lint = eslint.file+"\n  Line 6:10:  'Unused' is defined but never used  @typescript-eslint/no-unused-vars";
  assert.ok(matchesDiagnostic(lint,probe));
  assert.ok(!matchesDiagnostic(lint,{...probe,symbol:"Other"}));
  assert.ok(!matchesDiagnostic(lint,{...probe,line:60}));
  assert.ok(!matchesDiagnostic(lint.replace("Line 6:", "unrelated.tsx\n  Line 6:"),probe));
  assert.ok(!matchesDiagnostic(log.replace("\n'", "\nother.tsx(3,5): '"),zod));
});

test("Une compilation après correction n’autorise jamais une installation",async()=>{
  const fixed = correction();
  const result = await compareCorrection(fixed,"24",undefined,async after=>JSON.stringify(after ?
    {node:"24.1.0",passed:["test","build"]} : {node:"24.1.0",passed:[],step:"build",matched:true,reason:"exit"}));
  assert.deepEqual(result.map(t=>t.status),["blocked","passed"]);
  assert.equal(fixed.description.status,"compiled");
  const review = {kind:"catalog" as const,offers:[],blocker:reason,correction:fixed.description,trials:result};
  const html = renderToStaticMarkup(createElement(UpdateTrials,{review}));
  assert.match(html,/Compilation réussie en isolation/);
  assert.match(html,/contact-content.tsx/);
  assert.doesNotMatch(html,/private/);
  assert.equal(assessmentResultIsSafe({review,targetId:"x",name:"test",warnings:[],message:"",stage:"completed",assessment:{changes:["x"]}}),false);
});

test("Docker applique la correction uniquement au second conteneur et conserve le fichier d’origine",
  {skip: process.env.VIGIE_TEST_DOCKER !== "1"}, async()=>{
  const work = mkdtempSync(join(tmpdir(),"correction-docker-"));
  const source = join(work,"source"), prepared = join(work,"prepared");
  try {
    mkdirSync(join(source,"components"),{recursive:true});
    mkdirSync(prepared);
    writeFileSync(join(source,zod.file),schema);
    const manifest = JSON.stringify({scripts:{build:"node check.cjs"}});
    for (const dir of [source,prepared]) writeFileSync(join(dir,"package.json"),manifest);
    // Stand-in for a compiler, testing file mounts and the diagnostic protocol only.
    writeFileSync(join(source,"check.cjs"),[
      'const input = require("node:fs").readFileSync("components/contact-content.tsx","utf8");',
      'if (input.includes("errorMap:")) {',
      '  console.error("components/contact-content.tsx(2,1): error TS2769: \'errorMap\' does not exist");',
      '  process.exit(1);',
      '}',
      'if (!input.includes("error:") || !input.includes("Choix requis")) process.exit(2);',
    ].join("\n"));
    const profile = {git:false, member:"", node:"24", custom:false, pnpm:false};
    const trial = correction();
    trial.content = correctedSource(zod,schema)!.content;
    const reports = await runCorrectionTrial(trial,work,offlineArguments(source,prepared,profile),profile);
    assert.deepEqual(reports.map(t=>t.status),["blocked","passed"]);
    assert.equal(trial.description.status,"compiled");
    assert.equal(readFileSync(join(source,zod.file),"utf8"),schema);
  } finally {rmSync(work,{recursive:true,force:true});}
});

test("Une suite vide permet de diagnostiquer la compilation sans valider le bilan",async()=>{
  const base = mkdtempSync(join(tmpdir(),"checks-no-tests-"));
  const src = join(base,"source"), prepared = join(base,"prepared");
  const {exercise} = createRequire(import.meta.url)("../scripts/isolated-review.cjs");
  try {
    mkdirSync(src);
    mkdirSync(prepared);
    writeFileSync(join(src,"package.json"),JSON.stringify({scripts:{test:"jest",build:"build"}}));
    const replay = (probe:boolean, output:string, build=0) => {
      let copy = "";
      try {
        return exercise({probe:probe ? {...eslint,symbol:"unused"} : undefined},src,prepared,(_cmd:string,args:string[],options:{cwd:string})=>{
          copy = options.cwd;
          return args[1]==="test" ? {status:1,stdout:output} : {status:build,stdout:""};
        });
      } finally { if (copy.startsWith(join(tmpdir(),"trial-"))) rmSync(copy,{recursive:true,force:true}); }
    };
    const empty = "No tests found, exiting with code 1\n";
    assert.equal(replay(false,empty).step,"test");
    assert.equal(replay(true,"AssertionError: No tests found").step,"test");
    assert.equal(replay(true,empty,1).step,"build");
    const result = replay(true,empty);
    assert.deepEqual(result.passed,["build"]);
    assert.equal(result.missingTests,true);
    const trial = correction();
    trial.description = {...trial.description,...eslint,symbol:"prevStep",variable:"object"};
    const run = async (after:boolean)=>JSON.stringify(after ? {...result,passed:["eslint","build"]} :
      {passed:[],step:"eslint",reason:"lint",matched:true,node:result.node});
    const outcomes = await compareCorrection(trial,process.versions.node,undefined,run);
    assert.equal(trial.description.status,"compiled-untested");
    assert.equal(outcomes[1].status,"incomplete");
    assert.match(outcomes[1].message,/Aucun test détecté/);
    const review = {kind:"catalog" as const,offers:[],blocker:"ESLint",correction:trial.description,trials:outcomes};
    assert.match(renderToStaticMarkup(createElement(UpdateTrials,{review})),/Compilation réussie en isolation, aucun test détecté/);
    assert.equal(assessmentResultIsSafe({review,targetId:"x",name:"test",warnings:[],message:"",stage:"completed",assessment:{changes:["x"]}}),false);
  } finally {rmSync(base,{recursive:true,force:true});}
});

test("La reprise ESLint exige les noms et lignes reproduits et ne conserve aucun extrait",async()=>{
  const base = mkdtempSync(join(tmpdir(),"additional-lint-"));
  const file = "src/demo.tsx";
  const issue = (name:string,line:number)=>"  Line "+line+":4:  '"+name+"' is assigned a value but never used  @typescript-eslint/no-unused-vars";
  const issues=lintLocations(["[eslint]",file,issue("unused",1),issue("next",2),
    "  Line 3:2:  private debug text  react-hooks/exhaustive-deps","../demo.tsx",issue("invalid",2)].join("\n"));
  assert.equal(issues.length,3);
  assert.doesNotMatch(JSON.stringify(issues),/private|invalid/);
  try {
    mkdirSync(join(base,"src"));
    const input="const unused = compute();\nconst {next, used} = obj;\nexport default used;";
    writeFileSync(join(base,file),input);
    const trial=correction();
    const result=await additionalEdits(base,[file],trial,issues);
    assert.deepEqual(result.edits.map(e=>e.symbol),["next","unused"]);
    assert.equal(result.sources.get(file),"void (compute());\nconst {used} = obj;\nexport default used;");
    assert.equal(readFileSync(join(base,file),"utf8"),input);
    assert.equal((await additionalEdits(base,[],trial,issues)).edits.length,0);
    assert.equal((await additionalEdits(base,[file],trial,[{...issues[0],name:"other"}])).edits.length,0);
    await compareCorrection(trial,"24",undefined,async after=>JSON.stringify({node:"24.1.0",...(after ?
      {passed:["eslint"],step:"build",reason:"lint",lint:issues} :
      {passed:[],step:"eslint",matched:true,reason:"lint"})}));
    assert.equal(trial.description.status,"linted");
    assert.equal(trial.description.remaining?.length,3);
    assert.doesNotMatch(JSON.stringify(trial.description.remaining),/private|unused"|next"/);
  } finally {rmSync(base,{recursive:true,force:true});}
});

test("Une suggestion React doit viser la liste exacte, sans retirer une dépendance ni exécuter une expression",async()=>{
  const base=mkdtempSync(join(tmpdir(),"hooks-"));
  const file="src/context/Demo.tsx", rule="react-hooks/exhaustive-deps";
  try {
    mkdirSync(join(base,"src/context"),{recursive:true});
    const source="function Demo({run, id}) {\n  React.useEffect(()=>run(id), [id]);\n}";
    writeFileSync(join(base,file),source);
    const start=source.indexOf("[id]"),end=start+4;
    const diagnostic={file,line:2,rule};
    const suggest=(text:string,line=2)=>{
      const issue={...diagnostic};
      const fix={range:[start,end],text};
      const messages=[{line,ruleId:rule,message:"React Hook useEffect has a missing dependency: 'run'.",suggestions:[{fix}]}];
      hookSuggestions(JSON.stringify([{filePath:join(base,file),messages}]),[issue],base);
      return issue;
    };
    const accepted=suggest("[id, run]");
    const trial=correction();
    const result=await additionalEdits(base,[file],trial,[accepted]);
    assert.deepEqual(result.edits,[{file,line:2,symbol:"run",hook:"React.useEffect"}]);
    assert.equal(result.sources.get(file),source.replace("[id]","[id, run]"));
    assert.equal(readFileSync(join(base,file),"utf8"),source);
    for(const bad of ["[run]","[id, run()]","[id, other]","[id, run, run]","[id, ...run]","[id, run]; bad()"])
      assert.equal(hookEdit(source,suggest(bad)),undefined,bad);
    assert.equal(hookEdit(source,suggest("[id, run]",1)),undefined);
    assert.equal(hookEdit(" "+source,accepted),undefined);
    assert.equal(hookEdit(source.replace("useEffect","myHandler"),accepted),undefined);
    assert.equal(hookEdit(source.replace("[id]","[/*id*/id]"),accepted),undefined);
    trial.description.additional=result.edits;
    const html=renderToStaticMarkup(createElement(UpdateTrials,{review:{kind:"catalog",offers:[],blocker:"ESLint",correction:trial.description}}));
    assert.match(html,/React\.useEffect/);
    assert.match(html,/démontage/);
    assert.doesNotMatch(html,/Retirer le nom inutilisé/);
  } finally {rmSync(base,{recursive:true,force:true});}
});

test("Un effet conserve la portée du composant et ne référence pas une fonction déclarée plus bas",()=>{
  const header='import React, {useEffect} from "react";\n';
  const edit=(body:string,name:string)=>{
    const source=header+"function Demo(){"+body+"}";
    const start=source.indexOf(", [])")+2;
    return hookEdit(source,{file:"src/component.tsx",line:2,rule:"react-hooks/exhaustive-deps",
      suggestion:{start,end:start+2,deps:[name]}});
  };
  const helper="const loadSession = async () => {await load();};";
  const effect="useEffect(()=>{loadSession();}, []);";
  for (const body of [helper+effect,effect+helper]) {
    const result=edit(body,"loadSession");
    assert.equal(result?.mode,"inside");
    assert.ok(result?.content.includes("useEffect(()=>{\n"+helper+"\nloadSession();}, [])"));
    assert.equal(result?.content.split(helper).length,2);
  }
  const callback=edit(effect+helper+"return loadSession;","loadSession");
  assert.equal(callback?.mode,"useCallback");
  assert.ok(callback!.content.indexOf("const loadSession")<callback!.content.indexOf("useEffect("));
  assert.match(callback!.content,/useCallback\(async \(\) => .*?, \[\]\)/);
  assert.match(callback!.content,/}, \[loadSession\]\)/);
  const steps=edit('const steps=["a","b"]; useEffect(()=>{show(steps);}, []); return steps;',"steps");
  assert.equal(steps?.mode,"useMemo");
  assert.match(steps!.content,/useMemo\(\(\) => \["a","b"\], \[\]\)/);
  assert.equal(edit('const steps=[call()]; useEffect(()=>{show(steps);}, []); return steps;',"steps")?.mode,undefined);
});

test("Le contrôle Zod vérifie les valeurs statiques, le refus et le message sans appeler le code applicatif",()=>{
  const {schemaCheck}=createRequire(import.meta.url)("../scripts/isolated-behavior.cjs");
  const directory=mkdtempSync(join(tmpdir(),"vigie-zod-"));
  const file=join(directory,"form.tsx");
  const check=(field:string,options='error:()=>({message:"Choisir"})')=>{
    writeFileSync(file,'const choices=["a","b"] as const;\nconst field=z.'+field+'{'+options+'});');
    return schemaCheck({file,line:2});
  };
  try {
    for (const field of ["literal(true,","literal(false,","literal(42,","literal('a',","enum(choices,","string("])
      assert.equal(check(field),true,field);
    assert.equal(check('enum(["a","b"],'),true);
    assert.equal(check("literal(readFromApp(),"),undefined);
    assert.equal(check("enum([],"),undefined);
    assert.equal(check("literal(true,",'error:()=>false?({message:"Choisir"}):"autre"'),undefined);
    assert.equal(schemaCheck({file,line:1}),undefined);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

test("Les contrôles ciblés restent distincts des tests du projet et des autorisations",async()=>{
  const trial=correction();
  const checks=[{kind:"listCheck",status:"passed"},{kind:"reactPage",status:"unknown"}];
  const trials=await compareCorrection(trial,"24",undefined,async after=>JSON.stringify({node:"24.1.0",...(after ?
    {passed:["eslint","build"],checks,missingTests:true} : {passed:[],step:"eslint",matched:true,reason:"lint"})}));
  assert.deepEqual(trial.description.checks,checks);
  assert.equal(trial.description.status,"compiled-untested");
  assert.equal(trials.at(-1)?.status,"incomplete");
  const review={kind:"catalog" as const,offers:[],blocker:reason,correction:trial.description,trials};
  const html=renderToStaticMarkup(createElement(UpdateTrials,{review}));
  assert.match(html,/DOM simulé — non confirmé/);
  assert.match(html,/données fictives — réussi/);
  assert.equal(assessmentResultIsSafe({review,targetId:"x",name:"test",warnings:[],message:"",stage:"completed",assessment:{changes:["x"]}}),false);
  await assert.rejects(compareCorrection(correction(),"24",undefined,async()=>JSON.stringify({
    node:"24.1.0",passed:["build"],checks:[{kind:"raw text",status:"passed"}]})));
});

test("Une erreur différente, des tests seuls ou une compilation en échec ne valident rien",async()=>{
  const fixed = correction();
  await compareCorrection(fixed,"24",undefined,async after=>{
    assert.equal(after,false);
    return JSON.stringify({node:"24.1.0",passed:[],step:"build",reason:"exit"});
  });
  assert.equal(fixed.description.status,"unconfirmed");
  for (const outcome of [{passed:["test"]},{passed:[],step:"build",reason:"exit"},{passed:["build"],node:"24.2.0"}]) {
    const trial = correction();
    await compareCorrection(trial,"24",undefined,async after=>JSON.stringify({node:"24.1.0",...(after ? outcome :
      {passed:[],step:"build",matched:true,reason:"exit"})}));
    assert.notEqual(trial.description.status,"compiled");
  }
});
