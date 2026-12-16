import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { intersects, satisfies } from "semver";
import { z } from "zod";
import type { Trial } from "./isolated-review";
import { runCommand } from "./process";
import { vercelUpdateRequest } from "./providers";
import { railpackFrontend } from "./railpack-caddy";
import type { UpdateTarget } from "./types";

type Settings={nodeVersion?:string;buildCommand?:string;installCommand?:string;rootDirectory?:string};
export function vercelProfile(settings:Settings[], root:string, command:string, node:string, engine?:string):Trial {
  const scope="Configuration Vercel";
  const values=(key:keyof Settings)=>new Set(settings.map(s=>s[key]).filter(Boolean));
  const versions=values("nodeVersion");
  if (versions.size!==1 || !versions.has(node.split(".")[0]+".x") ||
      engine && !intersects(node,engine))
    return {scope,status:"blocked",message:"La branche Node du projet, le déploiement et le moteur demandé ne concordent pas. La compilation locale seule ne suffit pas."};
  const builds=values("buildCommand"), installs=values("installCommand");
  const prefix=root ? "npm ci --prefix "+root.split("/").map(()=>"..").join("/") : "npm ci";
  if (builds.size>1 || installs.size>1 || [...builds].some(c=>c!=="npm run "+command) ||
      [...installs].some(c=>c!==prefix) || [...values("rootDirectory")].some(r=>r!==root))
    return {scope,status:"incomplete",message:"Les commandes personnalisées ou leur racine demandent un essai dédié."};
  return {scope,status:"passed",message:"Déploiement et révision confirmés. Node "+[...versions][0]+
    ", commande "+command+(root?" et verrou de la racine du dépôt":"")+". Le reçu de construction Vercel reste obligatoire."};
}

export async function inspectHost(target:UpdateTarget, deployment:string, commit:string, config:Settings,
  node:string, engine?:string):Promise<Trial> {
  const [project,base]=await Promise.all([vercelUpdateRequest(target,"/v9/projects/"+target.remoteId),
    vercelUpdateRequest(target,"/v13/deployments/"+deployment)]);
  if (project.id!==target.remoteId || project.targets?.production?.id!==deployment || base.id!==deployment ||
      base.projectId!==target.remoteId || base.readyState!=="READY" || base.target!=="production" ||
      base.gitSource?.sha!==commit || !base.projectSettings) throw new Error("Production modifiée");
  return vercelProfile([project,base.projectSettings,config],target.root,
    target.sharedLock?"vercel-build":target.sourceBlock?.includes("build:vercel")?"build:vercel":"build",node,engine);
}

const commands=z.object({build:z.object({builder:z.literal("NIXPACKS"),buildCommand:z.enum([
  "pnpm install && pnpm build","NODE_ENV=development pnpm install && pnpm build && cd build && pnpm install --prod",
])}),deploy:z.object({startCommand:z.string().regex(/^(?:npx serve dist -s -l \$(?:PORT|\{PORT\})|cd build && node ace migration:run --force && node bin\/server\.js)$/)})});
const scope="Plan Railpack";
export function railwayRecipe(manifest:unknown,plans:Trial[]) {
  const expected=commands.safeParse(manifest);
  if (!expected.success || !plans.some(t=>t.scope===scope && t.status==="passed")) return;
  const {build,deploy}=expected.data;
  if (build.buildCommand==="pnpm install && pnpm build" && deploy.startCommand.startsWith("npx serve ")) return "static" as const;
  if (build.buildCommand.startsWith("NODE_ENV=development ") && deploy.startCommand.startsWith("cd build && ")) return "adonis" as const;
}
export function comparePlan(raw:unknown,manifest:unknown):Trial {
  const expected=commands.parse(manifest);
  const plan=z.object({steps:z.array(z.object({name:z.string(),commands:z.array(z.unknown())})),
    deploy:z.object({startCommand:z.string()})}).parse(raw);
  const command = expected.build.buildCommand;
  const build = plan.steps.find(s=>s.name==="build");
  const commandsFound = build?.commands.flatMap(c=>{
    if (typeof c==="string") return [c];
    const parsed=z.object({cmd:z.string()}).safeParse(c);
    return parsed.success ? [parsed.data.cmd] : [];
  }) ?? [];
  const matches = commandsFound.length===1 && [command,"sh -c '"+command+"'","sh -c \""+command+"\""].includes(commandsFound[0]);
  const start = plan.deploy.startCommand===expected.deploy.startCommand;
  if (!matches || !start) {
    const missing=[!matches && "construction",!start && "démarrage"].filter(Boolean).join(" et ");
    return {scope,status:"blocked",message:"Différence entre le plan Railpack et Nixpacks pour la commande de "+missing+"."};
  }
  return {scope,status:"passed",message:"Plan généré avec les commandes de construction et de démarrage attendues. Le démarrage de l’image fait l’objet d’un contrôle distinct."};
}
export const comparisonTools={node:"24.24.0",pnpm:"10.34.10"} as const;
// Plan generation deliberately uses a sanitized directory. Carry over
// only a validated Node selector, never the contents of tool config files.
export async function projectNode(source:string) {
  const hints=[];
  for(const name of [".nvmrc",".node-version",".tool-versions"]) {
    const raw=await readFile(join(source,name),"utf8").catch(error=>{
      if(error.code==="ENOENT") return undefined;
      throw error;
    });
    if(raw===undefined) continue;
    const value=name===".tool-versions"?raw.match(/^[ \t]*node(?:js)?[ \t]+([^\r\n]*)/m)?.[1]:raw;
    if(value===undefined) continue;
    const match=/^v?((?:20|22|24|26)(?:\.(?:0|[1-9]\d{0,2})){0,2})$/.exec(value.trim());
    hints.push({name,version:match?.[1]});
  }
  const versions=new Set(hints.map(h=>h.version));
  return {files:hints.map(h=>h.name),version:versions.size===1?hints[0].version:undefined};
}

export async function prepareRailpack(work:string, manifest:unknown, pkg:string, lock:string,aligned=false,source?:string):Promise<Trial[]> {
  const trials:Trial[]=[];
  try {
    const expected=commands.parse(manifest);
    if (expected.deploy.startCommand.includes("migration:run")) trials.push({scope:"Démarrage Railway",status:"blocked",
      message:"Migration forcée au démarrage. Un essai sur base vide ne valide pas les données existantes. Validation humaine nécessaire avant bascule."});
    const dir=join(work,"railpack"),out=join(work,"plan");
    await mkdir(dir); await mkdir(out);
    const parsed=JSON.parse(pkg);
    const hint=!aligned && source && expected.deploy.startCommand.includes("migration:run")?await projectNode(source):undefined;
    const requested=hint?.version;
    if(hint?.files.length) trials.push({scope:"Sélection de Node",status:requested?"passed":"incomplete",
      message:hint.files.join(", ")+(requested?" · Node "+requested+" demandé dès la préparation du plan.":" · version non reconnue ou indications divergentes. Aucun choix automatique.")});
    await writeFile(join(dir,"package.json"),JSON.stringify({name:"trial",scripts:{build:"true"},dependencies:parsed.dependencies,
      devDependencies:parsed.devDependencies,engines:parsed.engines,packageManager:parsed.packageManager}));
    await writeFile(join(dir,"pnpm-lock.yaml"),lock);
    await writeFile(join(dir,"railpack.json"),JSON.stringify({steps:{build:{commands:[expected.build.buildCommand]}},deploy:expected.deploy,
      ...(aligned?{packages:comparisonTools}:requested?{packages:{node:requested}}:{})}));
    // Generate the build graph only. No project scripts, application files, credentials or runtime access.
    await runCommand("docker",["run","--rm","--platform=linux/amd64","--entrypoint=/railpack","--user",process.getuid!()+":"+process.getgid!(),
      "--cap-drop=ALL","--security-opt=no-new-privileges","--memory=512m","--cpus=1","--pids-limit=128","--env=HOME=/tmp",
      "--volume",dir+":/source:ro","--volume",out+":/plan",railpackFrontend,"prepare","--plan-out","/plan/railpack-plan.json","/source"],{timeout:90000});
    const raw=JSON.parse(await readFile(join(out,"railpack-plan.json"),"utf8"));
    if(requested) {
      const tools=raw.steps.find((s:{name:string})=>s.name==="packages:mise")?.assets?.["generated-mise-toml"];
      const node=/^\s*node = "(\d+\.\d+\.\d+)"$/m.exec(tools)?.[1];
      if(!node || !satisfies(node,requested) || parsed.engines?.node && !satisfies(node,parsed.engines.node)) throw Error();
    }
    trials.push(comparePlan(raw,manifest));
  } catch {
    trials.push({scope,status:"incomplete",message:"Les commandes ou la génération du plan Railpack restent à confirmer."});
  }
  return trials;
}
