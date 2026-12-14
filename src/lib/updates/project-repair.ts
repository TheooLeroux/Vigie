import { log } from "../db";
import { hostingStorage } from "../hosting-storage";
import { transaction } from "../storage";
import { queueWatchAlert } from "../watch-alerts";
import type { UpdateTarget } from "./types";
import type { LocalAgentSettings } from "./wordpress-agent";

export const repairReasons = {
  backup: "Mise à jour bloquée. La sauvegarde WordPress dépasse le délai de l’agent. Adaptez la sauvegarde de ce site avant de relancer.",
  archive: "Mise à jour bloquée. Le script vercel-build utilise git archive HEAD. Adaptez-le pour construire les fichiers candidats fournis sans dépôt Git.",
} as const;

export function backupRevision(agent: LocalAgentSettings | undefined) {
  const hash = agent?.fileHashes?.["agent.php"];
  return hash && /^[a-f0-9]{64}$/.test(hash) ? agent!.bundleVersion + ":" + hash : undefined;
}

function repairKey(target: UpdateTarget, revision: string) {
  return ["updates:repair", target.projectId, target.id, revision].join(":");
}

export async function recordProjectRepair(target: UpdateTarget, revision: string, reason: keyof typeof repairReasons) {
  const key = repairKey(target, revision);
  const message = repairReasons[reason];
  const db = await hostingStorage();
  await transaction(async () => {
    const saved = await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
      .run(key, reason, "9999-12-31T00:00:00.000Z");
    if (saved.changes) {
      await log("live", "updates.source.failed", message, target.projectId, undefined, target.id);
      await queueWatchAlert(target.provider === "o2switch" ? "wordpress" : target.provider, key, target.projectId);
    }
  });
  return message;
}

export async function readProjectRepairs(entries: {target: UpdateTarget; revision: string}[]) {
  const keys = new Map(entries.map(({target, revision}) => [repairKey(target, revision), target.id]));
  const reasons = new Map<string, string>();
  if (!keys.size) return reasons;
  const query = "SELECT cache_key,data FROM wordpress_catalog WHERE cache_key IN (" + [...keys].map(() => "?").join(",") + ")";
  const rows = await (await hostingStorage()).prepare(query).all(...keys.keys()) as {cache_key: string; data: string}[];
  for (const row of rows) {
    if (row.data === "archive" || row.data === "backup") reasons.set(keys.get(row.cache_key)!, repairReasons[row.data]);
  }
  return reasons;
}
