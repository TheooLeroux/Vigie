import { recoveryEvidence } from "./postgres-rehearsal";
import { database } from "../storage";
import { railwayPostgresTarget, secondaryPostgresId } from "../railway-postgres-monitor";
import type { Trial } from "./isolated-review";
import type { UpdateTarget } from "./types";

export type RecoveryArchive = { id: string; created_at: string; sha256: string; bytes: number | string; source_name?: string };
export function recoverySource(t: Pick<UpdateTarget,"projectId"|"remoteId"|"mode"|"environmentId"|"provider">) {
  if (t.mode === "wordpress" && t.provider === "o2switch") return "o2switch:" + t.remoteId;
  if (t.mode === "image" && t.provider === "railway" && t.projectId === railwayPostgresTarget.projectId &&
      t.remoteId === secondaryPostgresId && t.environmentId === railwayPostgresTarget.environmentId)
    return "railway:" + railwayPostgresTarget.railwayProjectId + ":postgres";
  // The primary Bilan export captures only the service linked to the backend.
  if (t.mode === "image" && t.provider === "railway" && t.projectId === railwayPostgresTarget.projectId &&
      t.remoteId === railwayPostgresTarget.serviceId && t.environmentId === railwayPostgresTarget.environmentId)
    return "project:" + t.projectId;
}

export async function latestRecoveryArchive(project: string, source: string, now = Date.now()) {
  const row = await database().prepare("SELECT id,created_at,sha256,bytes,source_name FROM project_backups WHERE project_id=? AND source_id=? AND state='ready' ORDER BY created_at DESC LIMIT 1")
    .get(project,source) as RecoveryArchive | undefined;
  if (!row || !/^[a-f0-9]{64}$/.test(row.sha256) || !(Number(row.bytes)>0)) return;
  const age = now - Date.parse(row.created_at);
  if (age >= 0 && age < 8 * 86400_000) return row;
}

export function recoveryKey(source: string, archive: RecoveryArchive) {
  return "updates:restore:1:" + source + ":" + archive.sha256;
}

export async function recoveryReview(target: UpdateTarget, image?: string, deployment?: string): Promise<Trial[]> {
  const source = recoverySource(target);
  const scope = "Sauvegarde et récupération";
  if (!source) return [{scope,status:"blocked",message:"Aucun export Vigie rattaché à ce service. La copie d’une autre base du projet ne le couvre pas."}];
  try {
    const row = await latestRecoveryArchive(target.projectId,source);
    if (!row) return [{scope,status:"blocked",message:"Aucune copie de moins de huit jours avec empreinte retrouvée pour ce service."}];
    const size = Number(row.bytes) < 1048576 ? Number(row.bytes).toLocaleString("fr-FR")+" octets" : Math.ceil(Number(row.bytes)/1048576)+" Mio";
    const label = "Copie externe du " + row.created_at.slice(0,10) + " · " + size + ". ";
    const receipt = await database().prepare("SELECT data FROM wordpress_catalog WHERE cache_key=? AND expires_at>?")
      .get(recoveryKey(source,row),new Date().toISOString()) as {data:string}|undefined;
    const evidence = receipt && JSON.parse(receipt.data);
    const verified = !!evidence && evidence.projectId === target.projectId && evidence.remoteId === target.remoteId &&
      evidence.sha256 === row.sha256 && evidence.archiveId === row.id;
    if (target.mode === "wordpress") {
      const files = verified && evidence.kind === "wordpress";
      return [{scope:"Archive externe",status:files?"passed":"incomplete",message:label+(files ?
        "Fichiers et export SQL relus et contrôlés. " + (evidence.maria === "11.4" ? "Restauration MariaDB 11.4 et présence des tables WordPress vérifiées en isolation." : "Restauration de la base à confirmer.") : "Intégrité à reconfirmer dans le stockage.")},
        {scope:"Sauvegarde avant installation",status:"blocked",message:"L’agent a dépassé son délai. La copie externe ne remplace pas le point de retour attendu par l’agent."}];
    }
    const proof=recoveryEvidence.safeParse(evidence);
    if (!verified || !proof.success || evidence.kind!==(target.remoteId===secondaryPostgresId?"secondary":"postgres") ||
        !deployment || evidence.deploymentId!==deployment || !image?.endsWith("@"+evidence.imageDigest))
      return [{scope,status:"incomplete",message:label+"Restauration et redémarrage à vérifier sur l’export de cette image."}];
    const {major,readable,populated}=proof.data.verified;
    const total=readable.reduce((a,b)=>a+b,0), filled=populated.reduce((a,b)=>a+b,0);
    const summary=total ? total+" tables vérifiées, dont "+filled+" avec données." : "Aucune table de données dans les exports ni après restauration.";
    return [{scope,status:"passed",message:label+"PostgreSQL "+major+" · "+readable.length+" base(s) restaurée(s). "+
      summary+" Comptages inchangés après redémarrage en isolation. Bascule du volume Railway non testée."}];
  } catch { return [{scope,status:"incomplete",message:"Preuve de récupération indisponible. Installation suspendue."}]; }
}
