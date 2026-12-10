import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { backupStores } from "../src/lib/backup-store";
import { hasVerifiedBackup, runBackup, type BackupComponent } from "../src/lib/backups";
import { postgresPool } from "../src/lib/storage";
import { supabaseTargets } from "../src/lib/supabase-monitor";
import { vercelConnectionRequest } from "../src/lib/updates/providers";
import { runCommand } from "../src/lib/updates/process";
import { assertPlatformBackupLink } from "./check-platform-backup-link";
import { platformBackupInventory } from "./platform-backup-inventory";
import { hostedFiles, MissingAccess, postgresComponent, readProductionVariable, supabaseCliStorageKey, supabaseSqlExport, type Variable } from "./vercel-component-data";
import { blobObjects, planSupabaseObjects } from "./vercel-component-objects";
import { filesOnlyProjects } from "./vercel-backup-scope";
import { publicHomepage, publishedInterface } from "./vercel-public-interface";

async function main() {
  const mode = process.argv[2];
  if (!["check","capture"].includes(mode) || mode === "capture" && !backupStores().remote) throw new Error("Mode ou stockage indisponible.");
  const report: string[] = [];
  let failed = 0;
  let capturedTarget = false;
  for (const { row, blocked, outOfScope } of await platformBackupInventory()) {
    if (row.provider !== "vercel" || !row.projectId || blocked || outOfScope) continue;
    if (process.env.VIGIE_BACKUP_ONLY_PROJECT && row.remoteId !== process.env.VIGIE_BACKUP_ONLY_PROJECT) continue;
    const target = { provider:"vercel" as const, projectId:row.projectId, remoteId:row.remoteId, connectionId:row.connectionId };
    if (mode === "capture" && process.env.VIGIE_BACKUP_ONLY_PROJECT) capturedTarget = await hasVerifiedBackup(target);
    const label = process.env.GITHUB_ACTIONS ? row.projectId : row.remote.name;
    const record = (part: string, reason: string) => {
      console.log(label, part, reason); report.push("| " + label + " | " + part + " | " + reason + " |");
    };
    try {
      const api = (path: string) => vercelConnectionRequest(row.connectionId,path);
      const projectPath = "/v9/projects/" + row.remoteId;
      const project = await api(projectPath), id = project.targets?.production?.id;
      if (project.id !== row.remoteId || !/^dpl_[\w-]+$/.test(id)) throw new Error("Production inconnue.");
      const d = await api("/v13/deployments/"+id);
      if (d.id !== id || d.projectId !== row.remoteId || d.target !== "production" || d.readyState !== "READY" || !Array.isArray(d.env)) throw new Error("Production non confirmée.");
      const varsPath = "/v10/projects/"+row.remoteId+"/env";
      const variables = async (): Promise<Variable[]> => {
        const env = await api(varsPath);
        if (!Array.isArray(env.envs) || env.pagination?.next != null) throw new MissingAccess("Inventaire de configuration incomplet.");
        return env.envs.map((v: Variable) => ({ id:v.id,key:v.key,type:v.type,target:v.target,gitBranch:v.gitBranch,createdAt:v.createdAt,updatedAt:v.updatedAt }))
          .sort((a: Variable,b: Variable) => a.id.localeCompare(b.id));
      };
      const vars = await variables();
      const hosts=row.remote.domains.filter(h=>h.verified && h.environment==="production" && !h.redirect);
      const host=(hosts.find(h=>!h.name.endsWith(".vercel.app")) ?? hosts[0])?.name;
      const attestHost=async () => {
        if (!host || !/^[a-z0-9.-]+$/.test(host)) throw new MissingAccess("Domaine non confirmé.");
        const alias=await api("/v4/aliases/"+host);
        if (alias.projectId!==row.remoteId || alias.deploymentId!==id) throw new Error("Domaine modifié.");
      };
      const value = (key: string) => readProductionVariable(api,row.remoteId,key,vars,d);
      const recheck = async () => {
        await assertPlatformBackupLink(target);
        if ((await api(projectPath)).targets?.production?.id !== id || !isDeepStrictEqual(vars,await variables())) throw new Error("Production ou configuration modifiée.");
      };
      type Collect = (root: string) => Promise<object>;
      const component = async (part: BackupComponent, prepare: () => Promise<Collect | {partial:boolean; collect:Collect}>) => {
        try {
          const prepared = await prepare();
          const collect = typeof prepared === "function" ? prepared : prepared.collect;
          if (typeof prepared !== "function" && prepared.partial) part = "objects-partial";
          const source = { ...target,component:part };
          const pack = async (folder: string, zip: string) => {
            await recheck();
            const root = join(folder,"component"); await mkdir(root,{mode:0o700});
            const details = await collect(root);
            await runCommand(process.platform === "win32" ? "python" : "python3",["scripts/pack-backup-component.py",root,zip],{
              input:JSON.stringify({ version:1,component:part,deployment:id,project:row.remoteId,capturedAt:new Date().toISOString(),details }),timeout:600_000 });
            await recheck();
          };
          if (mode === "capture") {
            await recheck();
            const saved = await runBackup(source,pack);
            if (!saved && !await hasVerifiedBackup(source)) throw new Error("Créneau occupé.");
            capturedTarget = true;
            record(part,saved ? "ZIP publié et relu dans R2" : "Copie du créneau vérifiée");
          } else {
            const folder = await mkdtemp(join(process.env.VIGIE_BACKUP_SCRATCH_DIRECTORY || tmpdir(),"component-"));
            try { await pack(folder,join(folder,"backup.zip")); } finally { await rm(folder,{recursive:true,force:true}); }
            record(part,"ZIP vérifié");
          }
        } catch (e) {
          if (e instanceof MissingAccess) record(part,e.message);
          else { failed++; record(part,"Échec technique"); if (!process.env.GITHUB_ACTIONS) console.error(e instanceof Error ? e.message : "Erreur"); }
        }
      };
      let listing: unknown;
      try { listing = await api("/v6/deployments/"+id+"/files"); }
      catch (e) { if (!(e instanceof Error && e.message.includes("(404)"))) throw e; }
      if (listing && (d.prebuilt || d.projectSettings?.framework || d.lambdas?.some((g: any) => g.output?.some((f: any) => f.type !== "file")))) {
        await component(d.prebuilt ? "prebuilt":"sources",async () => async root => ({
          ...await hostedFiles(api,id,listing,root,!!d.prebuilt),
          deploymentSettings:d.projectSettings, requiredRuntimeVariables:d.env.filter((k: string) => !/^(?:VERCEL|TURBO_|NX_DAEMON$|NEXT_DEPLOYMENT_ID$)/.test(k)),
          restore:d.prebuilt ? "Depuis site/ utiliser vercel deploy --prebuilt dans un projet de restauration." : "Déployer site/ avec les paramètres indiqués et fournir les variables via un coffre.",
        }));
      }
      if (!listing && !await hasVerifiedBackup(target)) {
        await component("public-ui",async () => {
          await attestHost();
          const origin=new URL("https://"+host), home=await publicHomepage(origin);
          return async root => {
            const details=await publishedInterface(root,origin,api,id,d.projectSettings?.framework,home);
            await attestHost();
            return details;
          };
        });
      }
      if (filesOnlyProjects().has(row.remoteId)) continue;
      const targetDb = supabaseTargets.find(t=>t.projectIds.includes(target.projectId));
      const cli = process.env.VIGIE_BACKUP_SUPABASE_CLI;
      if (d.env.includes("DATABASE_URL") || targetDb) {
        await component("postgres",async () => {
          if (cli && targetDb) return root => supabaseSqlExport(cli,root,targetDb);
          const password = targetDb && process.env[targetDb.passwordKey];
          // A separately provisioned credential is only valid for this catalogued project.
          const url = password ? undefined : await value("DATABASE_URL");
          return root => postgresComponent(root,url,targetDb ? {target:targetDb,password:password || undefined}:undefined);
        });
      }
      if (targetDb && d.env.includes("SUPABASE_SERVICE_ROLE_KEY")) await component("objects",async () => {
        if (cli) {
          const key = await supabaseCliStorageKey(cli,targetDb.ref);
          return planSupabaseObjects(targetDb.ref,key);
        }
        const key = process.env[targetDb.passwordKey.replace(/_PASSWORD$/,"_STORAGE_KEY")] || await value("SUPABASE_SERVICE_ROLE_KEY");
        const urlKey = ["SUPABASE_URL","NEXT_PUBLIC_SUPABASE_URL"].find(k=>d.env.includes(k));
        if (!urlKey || new URL(await value(urlKey)).origin !== "https://"+targetDb.ref+".supabase.co") throw new MissingAccess("Projet Storage à confirmer.");
        return planSupabaseObjects(targetDb.ref,key);
      });
      if (d.env.includes("BLOB_READ_WRITE_TOKEN")) await component("objects",async () => {
        const inventory = await api("/v1/storage/stores");
        const stores = inventory.stores.filter((s: any) => s.type === "blob" && s.projectsMetadata?.some((p: any) => p.projectId === row.remoteId && p.environments?.includes("production")));
        if (inventory.pagination?.next != null || stores.length !== 1 || !["public","private"].includes(stores[0].access)) throw new MissingAccess("Stockage Blob à confirmer.");
        const {id:storeId,access}=stores[0];
        const token = await value("BLOB_READ_WRITE_TOKEN");
        return root => blobObjects(root,{id:storeId,access},token);
      });
    } catch (e) {
      if (!(e instanceof MissingAccess)) failed++;
      record("inventaire",e instanceof MissingAccess ? e.message : "Échec de lecture");
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,["## Composants conservés séparément","","| Projet | Composant | État |","| --- | --- | --- |",...report,""].join("\n"));
  if (failed || (mode === "capture" && process.env.VIGIE_BACKUP_ONLY_PROJECT && !capturedTarget)) process.exitCode = 1;
}
main().catch(()=>{console.error("Échec du collecteur de composants.");process.exitCode=1;}).finally(()=>postgresPool().end());
