import { createHash } from "node:crypto";
import { z } from "zod";
import { hostingStorage, readCatalogReports } from "../hosting-storage";
import { installedDeployment, installedDigest, installedVersion, matchesInstalledDeployment, type InstalledDeployment } from "../vercel-installed-packages";
import { publicationFindings } from "./railway-publication-security";
import { mergeComponentFindings, securityCheck } from "./security";

const proofSchema = installedDeployment.extend({
  lockDigest: installedDigest, entries: z.number().int().positive(),
  versions: z.array(z.object({
    name: z.string().regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i).max(214), version: installedVersion,
  }).strict()).min(1).max(5000),
}).strict();
type Proof = z.infer<typeof proofSchema>;
const key = (scope: InstalledDeployment, digest: string) =>
  "vercel:reproduced-lock:v1:" + scope.projectId + ":" + scope.deploymentId + ":" + digest;

// Exact file bytes are required. The preview's physical node_modules tree
// is never accepted as a manifest of the original production deployment.
export function verifyReproducedLock(expected: InstalledDeployment, lockDigest: string, raw: Buffer) {
  if (raw.length > 6_000_000 || createHash("sha256").update(raw).digest("hex") !== lockDigest)
    throw new Error("Empreinte du verrou de production différente.");
  const lock = JSON.parse(raw.toString("utf8"));
  if (![2,3].includes(lock.lockfileVersion) || !lock.packages?.[""]) throw new Error("Verrou npm incomplet.");
  const records = new Map<string, {name:string; version:string}>();
  const entries = Object.keys(lock.packages).filter(Boolean);
  for (const path of entries) {
    const item = lock.packages[path];
    if (!path.startsWith("node_modules/") || !item || item.link || !item.version) throw new Error("Paquet non résolu.");
    const name = item.name ?? path.split("node_modules/").at(-1);
    records.set(name + "@" + item.version, { name, version: item.version });
  }
  return proofSchema.parse({ ...expected, lockDigest, entries: entries.length, versions: [...records.values()] });
}

export async function saveReproducedLock(expected: InstalledDeployment, digest: string, raw: Buffer) {
  const proof = verifyReproducedLock(expected, digest, raw);
  const db = await hostingStorage();
  await db.prepare("INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?) ON CONFLICT(cache_key) DO NOTHING")
    .run(key(expected, digest), JSON.stringify(proof), "9999-12-31T23:59:59Z");
  return proof.versions.length;
}

export async function observeReproducedLock(expected: InstalledDeployment, digest: string, root: string,
  read = async (id: string) => (await readCatalogReports<Proof>([id])).get(id), query = publicationFindings) {
  const parsed = proofSchema.safeParse(await read(key(expected, digest)));
  if (!parsed.success || !matchesInstalledDeployment(parsed.data, expected) || parsed.data.lockDigest !== digest) return;
  const { entries, versions } = parsed.data;
  if (entries < versions.length || new Set(versions.map(p => p.name + "@" + p.version)).size !== versions.length) return;
  const inventory = versions.map(item => ({ ...item, origin: "Verrou npm de production vérifié par SHA-256" }));
  const warnings = ["Le verrou reproduit correspond à la production. Les installations physiques du build d’origine ne sont pas attestées."];
  const checks = [];
  try {
    const findings = await query(inventory, "npm", root);
    checks.push(securityCheck("OSV", "before", "Verrou npm de production reproduit",
      mergeComponentFindings(findings.map(f => ({ ...f, scope: root, usage: "unknown" as const })))));
  } catch { warnings.push("Vérification des avis du verrou indisponible."); }
  return { coverage: "partial" as const, checks, updates: [], warnings, securityCoverage: {
    scope: "dependencies" as const, source: "vercel" as const, deploymentId: expected.deploymentId,
    inventory, packages: inventory.length, reproducedLock: { digest, entries }, limitations: warnings,
  } };
}
