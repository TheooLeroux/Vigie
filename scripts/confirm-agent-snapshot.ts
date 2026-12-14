import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hostingInstallation } from "../src/lib/hosting-discovery";
import { withHostingCredentials } from "../src/lib/hosting-connections";
import { sealConnectorSecret } from "../src/lib/connector-secrets";
import { postgresPool } from "../src/lib/storage";
import { readUpdateSource, updateStorage } from "../src/lib/updates/storage";
import { agentDirectory, confirmedAgentOperation, cpanelAgentFiles, openAgentPayload } from "../src/lib/updates/wordpress-agent";

const previous="fe27b008b3e4fea7ce147bfc98f3f2894d7b926647daae6f450dc69920694b6e";
const current="cad89b9b164371aad36615531a95fd6db0ca9eaf55ed3c7bbf761411ffe40a6a";
const installation="71df70d3-d20f-4904-b3c2-d11a9d25ac61";
const project="abdacd4b-5854-4329-aa96-d46db4a89e26";
async function confirm() {
  const id="wordpress:"+installation;
  const site=await hostingInstallation(installation);
  const source=await readUpdateSource(id);
  const agent=source?.settings.localAgent;
  if (!source || !agent?.ready || agent.environment!=="production" || site.kind!=="wordpress" ||
      site.missingSince || site.ignored || site.project?.id!==project || site.project.lifecycle!=="active" ||
      !site.domains.includes("francofil.fr") || agent.fileHashes?.["agent.php"]!==previous) throw Error();
  await withHostingCredentials(site.connectionId,async connection=>{
    const root=site.documentRoot;
    if (agent.directory!==agentDirectory(root,connection.username)) throw Error();
    const files=cpanelAgentFiles(connection,agent.directory);
    const raw=await files.read("backup-readiness.json");
    if (!raw) throw Error();
    const proof=z.object({root:z.literal(root),current:z.literal(current),previous:z.literal(previous),verified:z.literal(true),
      config:z.string().regex(/^[a-f0-9]{64}$/),time:z.number().int()}).parse(openAgentPayload(JSON.parse(raw),agent.secret));
    if (Math.abs(Date.now()-proof.time*1000)>3600000) throw Error();
    const check=await confirmedAgentOperation(files,agent,root,randomUUID(),"inspect");
    if (check.php!==site.inventory?.php?.version || !check.php || !check.plan) throw Error();
    agent.fileHashes={...agent.fileHashes,"agent.php":current,"config.json":proof.config};
    agent.bundleVersion="wordpress-official-v11";
    agent.lastVerifiedAt=new Date().toISOString();
    const sealed=sealConnectorSecret(JSON.stringify(source.settings),"vigie:updates:source:"+id);
    const saved=await (await updateStorage()).prepare("UPDATE update_sources SET secret_cipher=?,revision=revision+1 WHERE target_id=? AND project_id=? AND revision=?")
      .run(sealed,id,project,source.revision);
    if (saved.changes!==1) throw Error();
    console.log("Agent privé vérifié, inspection signée et version enregistrée.");
  });
}
confirm().catch(()=>{console.error("Qualification de l’agent à reconfirmer. Installation suspendue.");process.exitCode=1;})
  .finally(()=>postgresPool().end());
