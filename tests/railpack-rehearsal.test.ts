import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {UpdateTrials} from "../src/components/update-trials";
import {adonisComparison,alignedAdonis,pinNode,nodeBuilder,checkAce,packageAdonis,buildIssue,isolatedPlans,runFinalImage,verifyReceipt} from "../src/lib/updates/railpack-rehearsal";

const buildCommand="pnpm install && pnpm build",startCommand="npx serve dist -s -l $PORT";
const manifest={build:{builder:"NIXPACKS",buildCommand},deploy:{startCommand}};
const raw={steps:[{name:"install",caches:["pnpm-install"],commands:[
  {cmd:"mkdir -p /app/node_modules/.cache"},{src:"package.json"},{src:"pnpm-lock.yaml"},
  {cmd:"pnpm add -g node-gyp"},{cmd:"pnpm install --frozen-lockfile --prefer-offline"}
]},{name:"build",commands:[{cmd:buildCommand}]}],deploy:{startCommand}};

test("Railpack prépare les paquets sans script et conserve les commandes du déploiement hors réseau",()=>{
  const {warm,plan}=isolatedPlans(raw,manifest,"static");
  assert.deepEqual(warm.steps[1].commands,[{cmd:"true"}]);
  assert.match(warm.steps[0].commands.at(-1)!.cmd!,/--ignore-scripts/);
  const install=plan.steps[0].commands;
  assert.equal(install[1].cmd,"pnpm add -g node-gyp");
  assert.match(install.at(-1)!.cmd!,/--offline$/);
  for(const step of plan.steps) assert.ok(step.commands.some(c=>c.cmd?.includes("/sys/class/net")));
  assert.deepEqual(plan.steps[1].commands.at(-1),{cmd:buildCommand});
  assert.deepEqual(plan.deploy,raw.deploy);
  assert.throws(()=>isolatedPlans(raw,manifest,"adonis"));
  assert.throws(()=>isolatedPlans({...raw,deploy:{startCommand:"node another.js"}},manifest,"static"));
  for(const i of [0,1]) {
    const changed=structuredClone(raw);
    changed.steps[i].commands.push({cmd:"node extra.js"});
    assert.throws(()=>isolatedPlans(changed,manifest,"static"));
  }
});

const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const input={manifest:"pkg",lock:"lock",changes:[]};
const proof={node:"24.23.0",manifest:digest(input.manifest),lock:digest(input.lock),assets:2};

test("Une page sans ressources ou une image construite avec un autre verrou ne valide pas le lot",()=>{
  for(const diff of [{assets:0},{manifest:digest("wrong")},{lock:digest("wrong")},{node:"log"}])
    assert.throws(()=>verifyReceipt(JSON.stringify({...proof,...diff}),input,"static"));
});

test("Le serveur Railpack utilise sa commande par défaut, sans montage, port ni réseau et est détruit sur erreur",async()=>{
  for (const fail of [true,false]) {
    const calls:string[][]=[];
    const result=runFinalImage("image","static",input,async args=>{
      calls.push(args);
      if(fail && args[0]==="exec") throw Error("offline");
      return JSON.stringify(proof);
    });
    if(fail) await assert.rejects(result);
    else assert.match(await result,/2 fichiers/);
    const start=calls[0];
    assert.equal(start.at(-1),"image");
    assert.ok(start.includes("--read-only") && start.includes("--network=none"));
    assert.ok(!start.some(a=>/^(?:--mount|--volume|--entrypoint|--publish|-p$|-v$)/.test(a)));
    assert.deepEqual(calls.at(-1),["rm","--force",start[start.indexOf("--name")+1]]);
  }
});

test("La fiche distingue une image de référence réussie d’un lot incomplet",()=>{
  const html=renderToStaticMarkup(createElement(UpdateTrials,{review:{kind:"catalog",blocker:"Nixpacks",offers:[],trials:[
    {scope:"Image Railpack · sources déployées",status:"passed",message:"Démarrage vérifié"},
    {scope:"Image Railpack · lot de 16 changements",status:"incomplete",message:"Échec"}
  ]}}));
  assert.match(html,/images démarrées en isolation/);
  assert.match(html,/sources déployées/);
  assert.doesNotMatch(html.split("</section>")[0],/lot de 16/);
  assert.match(html,/lot de 16/);
});

test("Railpack distingue la variante Adonis et isole les variables fictives",()=>{
  const deployed=structuredClone(raw);
  deployed.deploy.startCommand="cd build && node ace migration:run --force && node bin/server.js";
  const command="NODE_ENV=development pnpm install && pnpm build && cd build && pnpm install --prod";
  deployed.steps[1].commands[0].cmd=command;
  const {plan,warm}=isolatedPlans(deployed,{build:{builder:"NIXPACKS",buildCommand:command},deploy:deployed.deploy},"adonis");
  const other=adonisComparison(plan);
  assert.deepEqual(other.deploy,deployed.deploy);
  assert.deepEqual(other.steps[1].commands.slice(1).map(c=>c.cmd),["pnpm install","pnpm build","sh -ec 'cd build && pnpm install --prod'"]);
  assert.match(other.steps[0].commands.at(-1)!.cmd!,/ignore-scripts/);
  assert.doesNotMatch(plan.steps[0].commands.at(-1)!.cmd!,/ignore-scripts/);
  assert.equal(other.steps[1].variables?.NODE_ENV,"development");
  assert.doesNotMatch(JSON.stringify([plan,warm]),/APP_KEY|DATABASE_URL/);
  assert.equal(other.steps[1].variables?.DB_HOST,"127.0.0.1");
  const direct=alignedAdonis(plan);
  assert.deepEqual(direct.deploy,deployed.deploy);
  assert.deepEqual(direct.steps[1].caches,["pnpm-install"]);
  assert.equal(direct.steps[1].commands[1].cmd,"pnpm run build");
  assert.match(direct.steps[1].commands.at(-1)!.cmd!,/--prod --frozen-lockfile --offline/);
  assert.match(direct.steps[0].commands.at(-1)!.cmd!,/--ignore-scripts/);
  const pinned=pinNode(direct);
  assert.equal(pinned.steps[1].variables?.MISE_NODE_VERSION,"24.24.0");
  assert.equal(pinned.deploy.variables?.MISE_NODE_VERSION,"24.24.0");
  assert.deepEqual(pinned.steps[1].commands,direct.steps[1].commands);
  assert.equal(pinned.deploy.startCommand,deployed.deploy.startCommand);
  assert.doesNotMatch(JSON.stringify([direct,plan,warm]),/MISE_NODE_VERSION/);
  const fresh=nodeBuilder(direct);
  assert.deepEqual(fresh.deploy,direct.deploy);
  assert.deepEqual(fresh.steps[1],direct.steps[1]);
  assert.deepEqual(fresh.steps[0].inputs,[{image:"node:24.24.0-bookworm"}]);
  const [cache,...offline]=fresh.steps[0].commands;
  assert.equal(cache.cmd,"mkdir -p /root/.cache");
  assert.match(offline[0].cmd!,/pnpm@10.34.10 --ignore-scripts/);
  assert.deepEqual(offline.slice(1,3).map(c=>c.src),["package.json","pnpm-lock.yaml"]);
  assert.match(offline[3].cmd!,/sys\/class\/net/);
  assert.match(offline[4].cmd!,/--frozen-lockfile --ignore-scripts --prod=false --offline/);
  const online=nodeBuilder(warm);
  assert.deepEqual(online.steps[1].commands,[{cmd:"true"}]);
  assert.deepEqual(online.steps[0].commands.slice(0,4),[cache,...offline.slice(0,3)]);
  assert.equal(online.steps[0].commands[4].cmd+" --offline",offline[4].cmd);
  assert.doesNotMatch(JSON.stringify(online),/APP_KEY|DATABASE_URL|pnpm run build/);
  assert.notDeepEqual(fresh.steps[0],direct.steps[0]);
  const checked=checkAce(fresh);
  assert.deepEqual(checked.steps[1].commands.map(c=>c.cmd),[
    direct.steps[1].commands[0].cmd,"pnpm exec tsc --noEmit","node ace --help","pnpm run build",direct.steps[1].commands[2].cmd
  ]);
  assert.deepEqual(checked.deploy,fresh.deploy);
  assert.match(buildIssue('process "node ace --help" did not complete successfully'),/chargement des commandes Ace/);
  assert.match(buildIssue('process "pnpm exec tsc --noEmit" did not complete successfully'),/TypeScript sans génération/);
  const packaged=packageAdonis(plan);
  assert.deepEqual(packaged.deploy,deployed.deploy);
  assert.match(packaged.steps[1].commands[0].cmd!,/sys\/class\/net/);
  assert.match(packaged.steps[1].commands[1].cmd!,/tar -xzf compiled/);
  assert.doesNotMatch(JSON.stringify(packaged),/APP_KEY|DATABASE_URL|pnpm run build/);
  assert.throws(()=>verifyReceipt(JSON.stringify(proof),input,"adonis","abc"));
  assert.throws(()=>verifyReceipt(JSON.stringify({...proof,server:"wrong"}),input,"adonis","abc"));
  assert.equal(verifyReceipt(JSON.stringify({...proof,server:"abc"}),input,"adonis","abc").server,"abc");
});

test("Le diagnostic BuildKit ne publie jamais les journaux applicatifs",()=>{
  const reason=buildIssue('process "pnpm build" did not complete · private data · E_INVALID_ENV');
  assert.match(reason,/construction.*Configuration applicative/);
  assert.doesNotMatch(reason,/private/);
  assert.equal(buildIssue("private"),"");
  assert.match(buildIssue('process "sh -ec cd build && pnpm install --prod" did not complete'),/production/);
});


test("Railpack distingue la cause du retour pnpm et indique la progression sans recopier la sortie",()=>{
  for(const [cause,label] of [
    ["#13 2.934 Cannot find package\n#13 2.935 '@adonisjs/assembler'",/Outil de compilation/],
    ["#13 2.934 Failed to load native binding · private",/module natif/],
    ["#13 2.934 \x1b[31mSyntaxError\x1b[0m: private",/Syntaxe/],
    ["#13 2.934 compiling typescript source (tsc)\n#13 2.950 private.ts(2,15): error TS6133",/TypeScript.*compilateur TypeScript lancé/],
    ["#13 2.934 connect ECONNREFUSED 127.0.0.1:5432",/Connexion refusée/],
  ] as const) {
    const reason=buildIssue('#13 1.233 > node ace build\n'+cause+'\n#13 3.412 ELIFECYCLE\nprocess "pnpm run build" did not complete');
    assert.match(reason,label);
    assert.match(reason,/Dernier repère Adonis/);
    assert.doesNotMatch(reason,/private|127\.0\.0\.1|ELIFECYCLE|Échec d’une étape pnpm/);
  }
});


test("Les paquets installés avant Ace ne sont pas interprétés comme des erreurs de chargement",()=>{
  const reason=buildIssue('#16 1.000 + @swc/core 1.0\n#16 1.100 + @adonisjs/assembler\n#19 2.200 > node ace build\n#19 2.300 unknown option secret\n#19 2.310 ELIFECYCLE\nprocess "pnpm run build" did not complete');
  assert.match(reason,/valeur non reconnue, options/);
  assert.doesNotMatch(reason,/secret|SWC|Assembler/);
});


test("Les erreurs de sélection de Node précèdent le lancement effectif d’Ace",()=>{
  const reason=buildIssue('> node ace build\nmise ERROR Failed to install core:node@22: client error (Connect): dns error\nmise ERROR Version: 2026.10.14\nELIFECYCLE\nprocess "pnpm run build" did not complete');
  assert.match(reason,/mise.*version de Node/);
  assert.doesNotMatch(reason,/base|pnpm|import|appelée/);
  assert.match(buildIssue("mise ERROR Unable to resolve node version"),/version de Node/);
  assert.doesNotMatch(buildIssue("failed to resolve reference"),/import/);
});
