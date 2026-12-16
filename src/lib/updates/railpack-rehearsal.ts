import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, cp } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import type { Trial } from "./isolated-review";
import { runCommand } from "./process";
import { trialDatabase, type RailwayRecipe } from "./railway-rehearsal";
import { railpackFrontend } from "./railpack-caddy";
import { comparePlan, comparisonTools, prepareRailpack, railwayRecipe } from "./trial-host";
import { publicLock } from "./public-lock";
import { exactLock } from "./trial-decision";

export type ImageInput={manifest:string;lock:string;changes:string[]};
type Compile=(source:string,work:string,input:ImageInput)=>Promise<{server:string;archive:Buffer}>;
const buildkit="moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
// Only loopback is configured for BuildKit RUN steps. Registry access by
// the daemon (image metadata) does not give the build processes a route.
const isolatedBuilder=`FROM ${buildkit}
RUN mkdir -p /opt/cni/bin && ln -s /usr/bin/buildkit-cni-loopback /opt/cni/bin/loopback && printf '%s' '{"cniVersion":"1.0.0","name":"isolated","type":"loopback"}' > /etc/buildkit/cni.json`;
const offline="sh -ec 'test \"$(ls /sys/class/net)\" = lo'";
const graph=z.looseObject({
  deploy:z.looseObject({variables:z.record(z.string(),z.string()).optional()}),
  steps:z.array(z.looseObject({
  name:z.string(), commands:z.array(z.looseObject({cmd:z.string().optional(),src:z.string().optional()})),
  caches:z.array(z.string()).optional(),variables:z.record(z.string(),z.string()).optional()
})) });

// Only accept the generated pnpm plan from prepareRailpack. Never execute
// repository-provided Railpack configuration, Dockerfiles or hooks online.
export function isolatedPlans(raw:unknown,manifest:unknown,recipe:RailwayRecipe) {
  if(railwayRecipe(manifest,[comparePlan(raw,manifest)])!==recipe) throw Error();
  const plan=graph.parse(raw);
  const install=plan.steps.find(s=>s.name==="install"), build=plan.steps.find(s=>s.name==="build");
  if(!build || !install || !install.caches?.includes("pnpm-install") ||
    install.commands.flatMap(c=>c.src?[c.src]:[]).join()!=="package.json,pnpm-lock.yaml" ||
    install.commands.flatMap(c=>c.cmd?[c.cmd]:[]).join()!=="mkdir -p /app/node_modules/.cache,pnpm add -g node-gyp,pnpm install --frozen-lockfile --prefer-offline")
    throw Error();
  // Resolve the global tool before copying package.json so it can be
  // reused offline even though the warmup never sees application scripts.
  const commands=install.commands;
  const last=commands.at(-1)!;
  install.commands=[...commands.filter(c=>!c.src && c!==last),...commands.filter(c=>c.src),last];
  const warm=structuredClone(plan);
  warm.steps.find(s=>s.name==="install")!.commands.at(-1)!.cmd+=" --ignore-scripts";
  warm.steps.find(s=>s.name==="build")!.commands=[{cmd:"true"}];
  install.commands.splice(-1,0,{cmd:offline});
  last.cmd+=" --offline";
  build.commands.unshift({cmd:offline});
  build.caches=[...new Set([...(build.caches??[]),"pnpm-install"])];
  build.variables={...build.variables,npm_config_offline:"true"};
  return {warm,plan};
}

const hash=(raw:string)=>createHash("sha256").update(raw).digest("hex");
const receipt=z.object({node:z.string().regex(/^\d+\.\d+\.\d+$/),manifest:z.string(),lock:z.string(),assets:z.number().int().min(0).max(64),server:z.string().optional()});
export function verifyReceipt(raw:string,input:ImageInput,recipe:RailwayRecipe,server?:string) {
  const result=receipt.parse(JSON.parse(raw));
  if(server && result.server!==server) throw Error();
  if(result.manifest!==hash(input.manifest) || result.lock!==hash(input.lock) || (recipe==="static" && !result.assets))
    throw Error();
  return result;
}

// BuildKit can include source text, private paths and registry URLs.
// Return only fixed labels, even for an unrecognized failure.
export function buildIssue(raw:string) {
  // BuildKit prefixes every line, including wrapped Adonis exceptions.
  const log=raw.replace(/\x1b\[[0-9;]*m/g,"").replace(/^(?:#\d+\s+)?\d+\.\d+\s?/gm,"");
  // Dependency listings precede the actual command, and can mention
  // perfectly healthy tools. Restrict diagnostics to the Ace invocation.
  const at=log.search(/>\s*node ace(?:\.js)? build\b|^#\d+ node ace --help$/m);
  const output=at<0?log:log.slice(at);
  const compact=output.replace(/\s+/g," ");
  const phase=[
    [/process "pnpm exec tsc --noEmit/,"vérification TypeScript sans génération"],
    [/process "node ace --help/,"chargement des commandes Ace"],
    [/process "sh -ec cd build && pnpm install --prod|> sh -ec cd build && pnpm install --prod:$/m,"installation de production"],
    [/process "[^"\n]*pnpm (?:run )?build|> .*pnpm install && pnpm build:/,"commande de construction"],
    [/process "[^"\n]*pnpm install|> .*pnpm install --frozen-lockfile/,"installation du verrou"],
    [/process "[^"\n]*node-gyp/,"préparation de node-gyp"],
    [/test .*\/sys\/class\/net.*did not complete/,"contrôle de la boucle locale"],
    [/failed to (?:dial|bootstrap)|booting buildkit.*error|failed to initialize|failed to start daemon/i,"lancement du constructeur"],
    [/failed to (?:resolve|fetch) (?:source metadata|reference|manifest|image)|load metadata|error getting credentials/,"lecture de l’image de base"],
    [/exporting to|failed to export/,"export de l’image"]
  ] as const;
  const cases=[
    [/mise\s+ERROR\s+(?:Failed to install (?:core:)?node|(?:unable|failed) to resolve [^\n]{0,100}node)/i,"mise ne peut pas obtenir la version de Node demandée hors ligne."],
    [/mise\s+ERROR/i,"Échec du gestionnaire de versions mise."],
    [/ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_NO_OFFLINE_TARBALL/,"Paquet absent du cache hors ligne."],
    [/ERR_PNPM_[A-Z_]*LOCKFILE/,"Verrou non accepté par pnpm."],
    [/ENETUNREACH|EAI_AGAIN|ENOTFOUND|network is unreachable/,"Accès réseau indisponible."],
    [/ERR_PNPM_UNSUPPORTED_ENGINE/,"Moteur Node incompatible."],
    [/ERR_PNPM_PEER_DEP_ISSUES/,"Conflit de dépendances."],
    [/Failed to load native binding|Cannot load native binding|Native binding not found|ERR_DLOPEN_FAILED/i,"Chargement du module natif impossible."],
    [/ERR_WORKER_OUT_OF_MEMORY|exit code: 137|out of memory|SIGKILL/i,"Limite mémoire à vérifier."],
    [/E_(?:INVALID|MISSING)_ENV|EnvValidationException|Invalid environment variables|Missing environment variable/i,"Configuration applicative requise."],
    [/ECONNREFUSED|connection refused/i,"Connexion refusée pendant la construction."],
    [/Cannot find (?:package|module) ['"]?(?:@adonisjs\/assembler|typescript|ts-node-maintained)|development dependency and therefore/i,"Outil de compilation Adonis absent."],
    [/TS\d{4}|typescript errors|TSError/i,"Erreur de compilation TypeScript."],
    [/ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/,"Chargement du TypeScript impossible."],
    [/ERR_REQUIRE_ESM|ERR_REQUIRE_CYCLE_MODULE|Cannot use import statement|does not provide an export/i,"Modules ESM incompatibles."],
    [/SyntaxError|Unexpected token/i,"Syntaxe du module invalide."],
    [/ReferenceError/i,"Référence JavaScript inconnue."],
    [/TypeError|Cannot read properties of/i,"Erreur de type JavaScript."],
    [/RangeError|Maximum call stack/i,"Limite JavaScript dépassée."],
    [/E_COMMAND_NOT_FOUND|is not a registered command|unknown command/i,"Commande Adonis inconnue."],
    [/E_MISSING_APP_KEY|E_INVALID_APP_KEY/i,"Clé applicative de test absente ou invalide."],
    [/EADDRINUSE/,"Port occupé pendant la construction."],
    [/no space left on device/,"Espace disque insuffisant."],
    [/is not running/,"Arrêt du processus avant la réponse HTTP."],
    [/permission denied|operation not permitted|EACCES/i,"Opération refusée dans le conteneur."],
    [/ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)|MODULE_NOT_FOUND/,"Module non résolu."],
    [/command not found|exit code: 127/,"Commande indisponible."],
    [/not found|ENOENT|no such file/i,"Fichier ou ressource absent."],
    [/ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/,"Remplacement des dépendances refusé sans terminal."],
    [/ERR_PNPM_UNEXPECTED_STORE/,"Répertoire du cache pnpm différent."],
    [/ERR_PNPM_IGNORED_BUILDS/,"Compilation d’une dépendance non autorisée par pnpm."],
    [/EACCES|EBUSY|ENOTEMPTY|EROFS/,"Répertoire inaccessible ou montage occupé."],
    [/ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_PACKAGE_IMPORT_NOT_DEFINED/,"Import de module non exporté."],
    [/ignore-ts-errors|typescript compilation|cannot complete the build/i,"Compilation Adonis interrompue."],
    [/ERR_UNSUPPORTED_DIR_IMPORT|directory import/i,"Import de répertoire interdit."],
    [/ERR_INVALID_PACKAGE_CONFIG|ERR_INVALID_MODULE_SPECIFIER|ERR_INVALID_PACKAGE_TARGET/i,"Configuration des imports invalide."],
    [/E_RUNTIME_EXCEPTION|RuntimeException/i,"Exception au lancement d’Adonis."],
    [/(?:Unable to|Cannot|Failed to) resolve (?:module|import|package)/i,"Résolution d’un import impossible."],
    [/E_MISSING_CONFIG|E_INVALID_CONFIG|Invalid config|configuration file/i,"Configuration du projet non reconnue."],
    [/not defined|must be defined|required environment/i,"Valeur obligatoire non définie."],
    [/ERR_PNPM_|ELIFECYCLE/,"Échec d’une étape pnpm."],
    [/timeout|deadline exceeded/i,"Délai dépassé."],
    [/cni failed|failed to set up network|failed to setup network|CNI plugin/i,"Initialisation du réseau isolé impossible."],
    [/failed to solve/i,"Échec du constructeur BuildKit."],
  ] as const;
  const step=phase.find(([test])=>test.test(log))?.[1];
  const milestones=[
    [/build completed/i,"compilation terminée"],
    [/copying meta files/i,"copie des fichiers annexes"],
    [/compiling typescript source|rewrited ace file/i,"compilateur TypeScript lancé"],
    [/cleaning up output directory/i,"préparation du dossier de sortie"],
    [/node ace(?:\.js)? build/,"commande Ace demandée"],
  ] as const;
  const building=step==="commande de construction" || step==="chargement des commandes Ace";
  const last=building && milestones.find(([test])=>test.test(compact))?.[1];
  const reason=cases.find(([test])=>test.test(output) || test.test(compact))?.[1]??"";
  // Only known tool names, never a path, exception body, or environment value.
  const markers=[
    [/ts-node-maintained/,"ts-node"],[/@swc\/core/,"SWC"],[/@adonisjs\/assembler/,"Assembler"],
    [/adonisrc\.ts/,"adonisrc"],[/start\/env\.ts/,"start/env"],[/\.env\.example/,"modèle .env"],
    [/tsconfig\.json/,"tsconfig"],[/node:internal\/modules\/esm/,"chargeur ESM"],
    [/\bassertionerror\b/i,"assertion"],[/\b(?:segmentation fault|SIGSEGV)\b/i,"SIGSEGV"],
    [/\b(?:aborted|SIGABRT)\b/i,"arrêt brutal"],[/\b(?:killed|SIGKILL)\b/i,"processus tué"],
    [/\b(?:thread|pthread_create)\b/i,"thread"],[/\b(?:Failed to spawn|spawnSync|spawn )/i,"sous-processus"],
    [/\b(?:heap|memory allocation)\b/i,"mémoire"],[/\b(?:EAGAIN|os error 11)\b/,"ressources indisponibles"],
  ] as const;
  // Translate only allowlisted signal categories from the error header.
  // Never echo identifiers, strings or a sequence of words from project code.
  const header=output.split("\n").slice(1).join("\n").split(/ELIFECYCLE|\n\s*(?:at |⁃ |#\d+ ERROR)/)[0].trim();
  const signals=[
    [/\b(?:error|exception|fatal|panic|failed)\b/i,"exception"],
    [/\b(?:unknown|unrecognized|unexpected|invalid)\b/i,"valeur non reconnue"],
    [/\b(?:missing|required|undefined|must)\b/i,"valeur attendue"],
    [/\b(?:cannot|unable|could not|does not)\b/i,"opération impossible"],
    [/\b(?:loader|load|import|module|resolve|package)\b/i,"chargement"],
    [/\b(?:command|flag|option|options|argument)\b/i,"options"],
    [/\b(?:configuration|config|configure|configured|settings)\b/i,"configuration"],
    [/\b(?:environment|env|variable|variables)\b/i,"environnement"],
    [/\b(?:file|path|directory|folder|exists)\b/i,"fichier"],
    [/\b(?:database|postgres|postgresql|pg)\b/i,"base"],
    [/\b(?:node|version|supported|requires)\b/i,"version"],
    [/\b(?:permission|access|denied)\b/i,"accès"],
    [/\b(?:syntax|parser|parse|token|json)\b/i,"analyse"],
    [/\b(?:typescript|transpile|compile|compiler|compilation)\b/i,"compilation"],
    [/\b(?:git|repository|commit)\b/i,"Git"],
    [/\b(?:build|production|development)\b/i,"mode de construction"],
    [/\b(?:disk|space|resources|limits?)\b/i,"ressources"],
  ] as const;
  const hints=at>=0 && reason==="Échec d’une étape pnpm."?
    signals.filter(([re])=>re.test(header)).map(([,label])=>label).slice(0,6):[];
  const seen=building?markers.filter(([re])=>re.test(output)).map(([,label])=>label).slice(0,5):[];
  return (step?"Étape en échec · "+step+". ":"")+reason+(last?" Dernier repère Adonis · "+last+".":"")+
    (seen.length?" Indices · "+seen.join(", ")+".":"")+
    (hints.length?" Contexte · "+hints.join(", ")+".":"");
}

// A failed default build remains visible. Compare an explicit alternative
// on a new graph, with the same source, lock, runtime and startup command.
export function adonisComparison(plan:ReturnType<typeof isolatedPlans>["plan"]) {
  const alternative=structuredClone(plan);
  const install=alternative.steps.find(s=>s.name==="install")!;
  const build=alternative.steps.find(s=>s.name==="build")!;
  // Railpack installs from manifests before the source is available.
  // Leave application hooks to the explicit install in the build command.
  install.commands.at(-1)!.cmd+=" --ignore-scripts";
  const env=trialEnvironment("adonis");
  build.variables={...build.variables,...env,NODE_ENV:"development",HUSKY:"0"};
  build.commands=[{cmd:offline},{cmd:"pnpm install"},{cmd:"pnpm build"},{cmd:"sh -ec 'cd build && pnpm install --prod'"}];
  return alternative;
}

// Replay the successful simulation's dependency layout. Do not mount
// node_modules/.cache inside the project during this comparison.
export function alignedAdonis(plan:ReturnType<typeof isolatedPlans>["plan"]) {
  const other=adonisComparison(plan);
  const build=other.steps.find(s=>s.name==="build")!;
  build.caches=["pnpm-install"];
  build.commands=[{cmd:offline},{cmd:"pnpm run build"},{cmd:"sh -ec 'cd build && pnpm install --prod --frozen-lockfile --offline'"}];
  return other;
}

// Pin the already-installed version for both the build and its entrypoint.
// This is a separate comparison, never a rewrite of the project's selector.
export function pinNode(plan:ReturnType<typeof isolatedPlans>["plan"]) {
  const other=structuredClone(plan);
  const build=other.steps.find(s=>s.name==="build")!;
  const pin={MISE_NODE_VERSION:comparisonTools.node};
  build.variables={...build.variables,...pin};
  other.deploy.variables={...other.deploy.variables,...pin};
  return other;
}

// Use the simulator's Node distribution for the build steps only. Warm
// this graph with the sanitized manifest before disconnecting BuildKit.
// The deployment graph, entrypoint and production image are unchanged.
export function nodeBuilder(plan:ReturnType<typeof isolatedPlans>["plan"]) {
  const other=structuredClone(plan);
  const install=other.steps.find(s=>s.name==="install")!;
  const {node,pnpm}=comparisonTools;
  install.inputs=[{image:"node:"+node+"-bookworm"}];
  install.variables={CI:"true",NODE_ENV:"development",HOME:"/tmp",HUSKY:"0",
    npm_config_manage_package_manager_versions:"false",npm_config_store_dir:"/opt/pnpm/store"};
  // This layer is independent of the manifest. BuildKit must reuse it
  // offline, just like the normal plan's node-gyp installation.
  install.commands=[
    // The deploy step also copies this directory from the build image.
    {cmd:"mkdir -p /root/.cache"},
    {cmd:"npm install --global pnpm@"+pnpm+" --ignore-scripts --no-audit --no-fund"},
    ...install.commands.filter(c=>c.src || c.cmd===offline),
    {cmd:"pnpm install --frozen-lockfile --ignore-scripts --prod=false"+
      (install.commands.some(c=>c.cmd===offline)?" --offline":"")},
  ];
  return other;
}

// A failed build can precede tsc entirely. Check types and the CLI
// separately, then repeat the original build without ignoring errors.
export function checkAce(plan:ReturnType<typeof nodeBuilder>) {
  const other=structuredClone(plan);
  const build=other.steps.find(s=>s.name==="build")!;
  build.commands.splice(1,0,{cmd:"pnpm exec tsc --noEmit"},{cmd:"node ace --help"});
  return other;
}

// Treat the archive as opaque bytes on the host. Extract only inside
// the disposable offline build, never in the worker or in a shared cache.
export function packageAdonis(plan:ReturnType<typeof isolatedPlans>["plan"]) {
  const other=alignedAdonis(plan);
  const build=other.steps.find(s=>s.name==="build")!;
  build.variables={npm_config_offline:"true"};
  build.commands=[{cmd:offline},{cmd:"sh -ec 'mkdir build && tar -xzf compiled.tgz -C build && rm compiled.tgz'"},
    {cmd:"sh -ec 'cd build && pnpm install --prod --frozen-lockfile --offline'"}];
  return other;
}

function trialEnvironment(recipe:RailwayRecipe) {
  const fixture=createRequire(import.meta.url)("../../../scripts/railway-rehearsal.cjs");
  const env:Record<string,string>={};
  fixture.configure(env,recipe);
  delete env.PATH;
  if(recipe==="adonis") {
    fixture.selectDatabase(env,"trial");
    env.NODE_ENV="production";
  }
  return env;
}

type Docker=(args:string[],timeout?:number,input?:string)=>Promise<string>;
export async function runFinalImage(image:string,recipe:RailwayRecipe,input:ImageInput,docker:Docker,server?:string) {
  const env=trialEnvironment(recipe);
  const probe=await readFile(join(process.cwd(),"scripts/railpack-probe.cjs"),"utf8");
  async function start(db?:string) {
    const name="vigie-start-"+randomUUID();
    const args=["run","--detach","--name",name,"--network="+(db?"container:"+db:"none"),"--read-only",
      "--cap-drop=ALL","--security-opt=no-new-privileges","--memory=1g","--cpus=2","--pids-limit=192",
      "--tmpfs","/tmp:rw,noexec,nosuid,size=192m","-e","npm_config_cache=/tmp/npm",
      ...Object.entries(env).flatMap(([k,v])=>["-e",k+"="+v]),image];
    try {
      await docker(args);
      const raw=await docker(["exec",name,"node","-e",probe,recipe],45000);
      return verifyReceipt(raw,input,recipe,server);
    } finally { await docker(["rm","--force",name]); }
  }
  if(recipe==="static") {
    const {node,assets}=await start();
    return "Node "+node+" · HTTP 200, page et "+assets+" fichier"+(assets>1?"s":"")+" JS/CSS identiques à la compilation.";
  }
  return trialDatabase(async db=>{
    const ledger=async()=>{
      const rows=(await docker(["exec",db,"psql","-XqAtw","-h","127.0.0.1","-U","trial","-d","trial",
        "-c","SELECT to_jsonb(m)::text FROM public.adonis_schema m ORDER BY 1"])).trim();
      if(!rows) throw Error();
      return {count:rows.split("\n").length,digest:hash(rows)};
    };
    const first=await start(db), before=await ledger();
    const second=await start(db), after=await ledger();
    if(first.node!==second.node || before.digest!==after.digest) throw Error();
    return "Node "+first.node+" · deux démarrages HTTP 200, "+after.count+" migration(s) enregistrée(s), registre inchangé sur PostgreSQL 17 temporaire.";
  });
}

// Use one disposable BuildKit store per service. The online worker never
// receives application code. Only its caches survive the change of worker.
export async function rehearseImages(work:string,source:string,manifest:unknown,recipe:RailwayRecipe,variants:ImageInput[],compileSource?:Compile):Promise<Trial[]> {
  const first=await buildImages(work,source,manifest,recipe,variants,false);
  if(recipe!=="adonis" || !first.some(t=>t.status!=="passed")) return first;
  const dir=join(work,"aligned-railpack");
  try {
    await mkdir(dir);
    const [base]=variants;
    const plans=await prepareRailpack(dir,manifest,base.manifest,base.lock,true);
    if(railwayRecipe(manifest,plans)!=="adonis") throw Error();
    return [...first,...await buildImages(dir,source,manifest,recipe,variants,true,compileSource)];
  } catch {
    return [...first,{scope:"Image Railpack · outils de la simulation",status:"incomplete",message:"Plan alternatif non confirmé."}];
  }
}

async function buildImages(work:string,source:string,manifest:unknown,recipe:RailwayRecipe,variants:ImageInput[],aligned:boolean,compileSource?:Compile):Promise<Trial[]> {
  const builder="vigie-rp-"+randomUUID(),worker="localhost/"+builder+":local";
  const config=join(work,"docker");
  const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:work,DOCKER_CONFIG:config,BUILDX_GIT_INFO:"false",NODE_ENV:"production"};
  if(process.platform==="win32") Object.assign(env,{ProgramData:process.env.ProgramData,ProgramFiles:process.env.ProgramFiles,
    ProgramW6432:process.env.ProgramW6432,SystemRoot:process.env.SystemRoot,USERPROFILE:work,TEMP:work,TMP:work});
  let reason="";
  const docker:Docker=(args,timeout=60000,input)=>runCommand("docker",args,{timeout,env,input,
    failureDiagnostic: (lines,stdout)=>{
      reason=buildIssue(stdout.slice(-8192)+"\n"+lines.reverse().join("\n"));
      return undefined;
    }});
  const trials:Trial[]=[];
  let stage="Préparation du plan",created=false;
  const fail=(scope:string)=>({scope,status:"incomplete" as const,message:stage+" à confirmer. "+(reason?reason+" ":"")+"Aucune publication."});
  async function create(online:boolean) {
    await docker(["buildx","create","--name",builder,"--driver","docker-container","--driver-opt","image="+(online?buildkit:worker),
      "--buildkitd-flags=--oci-worker-net="+(online?"auto":"cni")]);
    created=true;
  }
  const build=["buildx","build","--builder",builder,"--platform=linux/amd64","--progress=plain",
    "--build-arg","BUILDKIT_SYNTAX="+railpackFrontend,"--build-arg","cache-key="+builder];
  try {
    await mkdir(config);
    const raw=JSON.parse(await readFile(join(work,"plan","railpack-plan.json"),"utf8"));
    const {plan,warm}=isolatedPlans(raw,manifest,recipe);
    const tools=raw.steps.find((s:{name:string})=>s.name==="packages:mise")?.assets?.["generated-mise-toml"];
    const version=/^\s*pnpm = "(\d+\.\d+\.\d+)"$/m.exec(tools)?.[1];
    const node=/^\s*node = "(\d+\.\d+\.\d+)"$/m.exec(tools)?.[1];
    if(!node || aligned && (version!==comparisonTools.pnpm || node!==comparisonTools.node)) throw Error();
    const planFile=join(work,"isolated.json"), warmFile=join(work,"warm.json");
    await writeFile(planFile,JSON.stringify(plan));
    await writeFile(warmFile,JSON.stringify(warm));
    const nodeWarmFile=join(work,"node-warm.json");
    if(aligned) await writeFile(nodeWarmFile,JSON.stringify(nodeBuilder(warm)));
    stage="Préparation du constructeur isolé";
    await docker(["build","-t",worker,"-"],180000,isolatedBuilder+"\n");
    await create(true);
    const ready=[];
    for (const [i,input] of variants.entries()) {
      const scope="Image Railpack · "+(i?"lot de "+input.changes.length+" changements":"sources déployées")+(version?" · pnpm "+version:"")+(aligned?" · versions imposées":"");
      reason="";
      stage="Préparation des dépendances publiques";
      try {
        if(!publicLock(input.lock) || !exactLock(input.lock,input.changes)) throw Error();
        const dir=join(work,"registry-"+i);
        await mkdir(dir);
        const {dependencies,devDependencies,optionalDependencies}=JSON.parse(input.manifest);
        await writeFile(join(dir,"package.json"),JSON.stringify({name:"trial",dependencies,devDependencies,optionalDependencies}));
        await writeFile(join(dir,"pnpm-lock.yaml"),input.lock);
        await docker([...build,"--output=type=cacheonly","-f",warmFile,dir],480000);
        let nodeReady=false;
        if(aligned) {
          try {
            await docker([...build,"--output=type=cacheonly","-f",nodeWarmFile,dir],480000);
            nodeReady=true;
          } catch { trials.push(fail(scope+" · préparation Node Bookworm")); }
        }
        ready.push({input,scope,i,nodeReady});
      } catch { trials.push(fail(scope)); }
    }
    if(!ready.length) return trials;
    reason="";
    stage="Isolation du constructeur";
    await docker(["buildx","rm","--keep-state",builder]);
    created=false;
    await create(false);
    for(const {input,scope:original,i,nodeReady} of ready) {
      let scope=original,server:string|undefined,variant="";
      const image=builder+":"+i, dir=join(work,"image-"+i);
      reason="";
      stage="Préparation des sources filtrées";
      try {
        await cp(source,dir,{recursive:true,filter:f=>!/(?:^|[\\/])(?:\.env[^\\/]*|\.npmrc|\.yarnrc.*|\.netrc|\.git|node_modules|\.dockerignore|railpack\.json)$/i.test(f)});
        await writeFile(join(dir,"package.json"),input.manifest);
        await writeFile(join(dir,"pnpm-lock.yaml"),input.lock);
        stage="Construction de l’image hors réseau";
        const compile=(file:string)=>docker([...build,"--load","--tag",image,"-f",file,dir],600000);
        try { await compile(planFile); }
        catch(error) {
          if(recipe!=="adonis") throw error;
          trials.push(fail(scope));
          scope=original+(aligned?" · compilation directe":" · variante Adonis");
          reason="";
          stage=aligned?"Compilation directe du projet":"Construction avec paramètres fictifs et scripts différés";
          const file=join(work,"adonis-"+i+".json");
          const comparison=aligned?alignedAdonis(plan):adonisComparison(plan);
          const attempts=[{graph:comparison,label:""}];
          if(aligned) attempts.push({graph:pinNode(comparison),label:"Compilation native avec Node fixé dans mise"});
          if(nodeReady) {
            const bookworm=nodeBuilder(pinNode(comparison));
            attempts.push({graph:bookworm,label:"Compilation native sur Node Bookworm"});
            if(/^node ace(?:\.js)? build\b/.test(JSON.parse(input.manifest).scripts?.build))
              attempts.push({graph:checkAce(bookworm),label:"Compilation native après contrôle de TypeScript et Ace"});
          }
          let compiledNatively=false;
          for(const attempt of attempts) {
            variant=attempt.label;
            if(variant) {
              scope=original+" · "+variant;
              stage=variant;
              reason="";
            }
            await writeFile(file,JSON.stringify(attempt.graph));
            try {
              await compile(file);
              compiledNatively=true;
              break;
            } catch(error) {
              if(attempt===attempts.at(-1) && (!aligned || !compileSource)) throw error;
              trials.push(fail(scope));
            }
          }
          if(!compiledNatively && aligned && compileSource) {
            scope=original+" · assemblage après compilation Node";
            reason="";
            stage="Nouvelle compilation sur la base de test";
            const bundle=await compileSource(source,work,input);
            server=bundle.server;
            const compiled=join(work,"compiled-"+i);
            await mkdir(compiled);
            await writeFile(join(compiled,"package.json"),input.manifest);
            await writeFile(join(compiled,"pnpm-lock.yaml"),input.lock);
            await writeFile(join(compiled,"compiled.tgz"),bundle.archive);
            await writeFile(file,JSON.stringify(packageAdonis(plan)));
            stage="Assemblage Railpack des fichiers compilés";
            await docker([...build,"--load","--tag",image,"-f",file,compiled],600000);
          }
        }
        stage="Lecture de l’empreinte de l’image";
        const id=(await docker(["image","inspect","--format={{.Id}}",image])).trim();
        if(!/^sha256:[a-f0-9]{64}$/.test(id)) throw Error();
        stage="Démarrage et vérification de l’image "+id.slice(7,19);
        const message=await runFinalImage(id,recipe,input,docker,server);
        if(!message.startsWith("Node "+node+" ")) throw Error();
        const note=server?"Compilation Node séparée, serveur vérifié dans l’image Railpack. ":scope===original ? (aligned?"Variante avec versions imposées. ":"") :
          variant?variant+" avec paramètres fictifs. ":
          aligned?"Variante avec compilation directe et paramètres fictifs. ":"Variante avec scripts différés et paramètres fictifs. ";
        trials.push({scope,status:"passed",message:note+message+" Manifeste et verrou confirmés. Image locale "+id.slice(7,19)+", sans bascule Railway."});
      } catch { trials.push(fail(scope)); }
      finally { await docker(["image","rm",image]).catch(()=>{}); }
    }
  } catch { trials.push(fail("Image Railpack")); }
  finally {
    if(created) await docker(["buildx","rm","--force",builder],180000).catch(()=>{trials.push({...fail("Image Railpack"),message:"Nettoyage du constructeur à confirmer."});});
    await docker(["image","rm",worker]).catch(()=>{});
  }
  return trials;
}
