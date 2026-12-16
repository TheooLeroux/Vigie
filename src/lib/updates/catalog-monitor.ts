import type { AutomaticControl } from "../automatic-control-state";
import { automaticControlFresh } from "../automatic-control-state";
import { readAutomaticControl } from "../automatic-control-storage";
import { postgresPool } from "../storage";
import { packageAdvisories } from "./advisories";
import { readCatalogLock } from "./catalog-lock";
import { catalogBrowserProof,previewMatches,previewOverrides,protectedSource, type CatalogPreview } from "./catalog-preview";
import { advisoryRows,qualifyReduction,remainingCount,type Reduction } from "./catalog-reduction";
import { reviewedCatalogLock, reviewedKey } from "./catalog-transfer";
import { vercelUpdateRequest } from "./providers";
import { readUpdateRun } from "./storage";
import { environmentFingerprint, fingerprint } from "./test-environment";
import type { UpdateTarget,CatalogPin } from "./types";
import { selectionFingerprint, type CatalogReference } from "./catalog-reference";
import { readCatalogReports } from "../hosting-storage";
import { reviewIsCurrent } from "./assessment";

type Verification = NonNullable<CatalogPreview["verification"]>;
type Inspection=Verification & {environment?:string;alerts?:string[];updatedReduction?:Reduction};
const result=(state:Verification["state"],message:string,controlAt?:string)=>({
  state,message,checkedAt:new Date().toISOString(),controlAt
});
const changed=(message:string)=>result("changed",message);

// A fresh control of the deployed application cannot vouch for a package
// that only exists in the candidate. Query both inventories in one scan.
export async function inspectReview(target:UpdateTarget, report:CatalogPreview, control:AutomaticControl,
  api=(path:string)=>vercelUpdateRequest(target,path), load=reviewedCatalogLock, audit=packageAdvisories,
  allowWithdrawals=false):Promise<Inspection>{
  const {plan,deployment,reduction}=report;
  const coverage=control.securityCoverage;
  const inventory=coverage?.lockVersions??coverage?.inventory;
  if (!automaticControlFresh(control) || !control.checkedAt || !coverage || !inventory?.length ||
    !control.checks.some(c=>c.tool==="OSV" && c.phase==="before")) throw Error("Contrôle indisponible.");
  const deployments=JSON.parse(control.identity)[5];
  const [production,commit,request,digest]=deployments[0];
  if (!plan || !deployment || !reduction || report.status!=="ready" || report.homepage?.http!==200 ||
    target.id!==control.targetId || deployments.length!==1 || !request || plan.productionId!==production ||
    plan.commit!==commit || digest!==reduction.baselineLock || coverage?.deploymentId!==production ||
    (coverage.reproducedLock?.digest??coverage.vercelBuild?.lockDigest)!==digest)
    return changed("Production, verrou ou accueil modifié.");
  const [p,d,candidate,raw]=await Promise.all([api("/v9/projects/"+target.remoteId),api("/v13/deployments/"+production),
    api("/v13/deployments/"+deployment),load(deployment,plan.lockDigest)]);
  const environment=environmentFingerprint(p, report.environment ? undefined :
    Math.min(Date.parse(report.checkedAt),report.browser?.checkedAt??Infinity));
  if (!environment || report.environment && report.environment!==environment ||
    protectedSource(p,d,target.remoteId,production,commit,plan.node) || d.meta?.vigieRequest!==request ||
    d.meta?.vigieDependencyMode!=="npm" || candidate?.readyState!=="READY" || !candidate.meta?.vigieRequest ||
    !previewMatches(candidate,deployment,target.remoteId,plan,candidate.meta.vigieRequest))
    return changed("Source, environnement ou prévisualisation modifiés. Nouvel essai requis.");
  if (!raw) return changed("Verrou du candidat indisponible.");
  const lock=readCatalogLock(raw,"npm",plan.versions);
  if (!("hash" in lock) || lock.hash!==plan.lockDigest) return changed("Le verrou du candidat a changé.");
  const scan=await audit([...inventory,...lock.packages]);
  const next=qualifyReduction(control,digest,lock.packages,scan);
  const alerts=advisoryRows(inventory,scan).map(a=>fingerprint(a));
  // Only the collector may revise counts for withdrawn advisories. A
  // publication already requested stays bound to its approved counts.
  const subset=allowWithdrawals && report.monitoredAlerts && alerts.every(a=>report.monitoredAlerts!.includes(a)) &&
    next?.remaining.every(a=>reduction.remaining.some(b=>fingerprint(a)===fingerprint(b)));
  if (!next || fingerprint(next)!==fingerprint(reduction) && !subset)
    return changed("Les alertes de la production ou du candidat ont changé. Nouveau bilan requis.");
  return {...result("verified","Production et candidat revérifiés sans nouvelle alerte.",control.checkedAt),
    environment,alerts,updatedReduction:next};
}

export async function monitoredTrials(target:UpdateTarget,control:AutomaticControl,commit:string,node:string,
  versions:Record<string,string>,lockDigest:string,pins:CatalogPin[]){
  const now=new Date().toISOString(), key="vigie:catalog-current:"+target.id;
  const ref=(await readCatalogReports<CatalogReference>([key],now)).get(key);
  if (!ref?.key.startsWith("vigie:catalog-preview:")) return;
  const report=(await readCatalogReports<CatalogPreview>([ref.key],now)).get(ref.key);
  const plan=report?.plan;
  if (!report?.trials?.length || !plan || plan.commit!==commit || plan.node!==node || plan.lockDigest!==lockDigest ||
    !reviewIsCurrent(report,control) || target.browserValidation && !catalogBrowserProof(report) ||
    fingerprint(plan.versions)!==fingerprint(versions) || fingerprint(plan.overrides)!==fingerprint(previewOverrides(pins))) return;
  if ((await inspectReview(target,report,control)).state==="verified") return report.trials;
}

export async function refreshCatalogReviews(projectIds?:readonly string[],onlyKey?:string){
  const db=postgresPool();
  const {rows}=await db.query(`SELECT cache_key,data FROM wordpress_catalog
    WHERE cache_key LIKE 'vigie:catalog-preview:%' AND expires_at>$1
    AND ($2::text IS NULL OR cache_key=$2) ORDER BY expires_at DESC`,[new Date().toISOString(),onlyKey??null]);
  const counts={verified:0,changed:0,unavailable:0};
  for (const row of rows) {
    try {
      const report=JSON.parse(row.data) as CatalogPreview;
      if (!report.reduction || !report.plan || !report.deployment || report.status!=="ready" || report.homepage?.http!==200) continue;
      const [,,id,remote]=row.cache_key.split(":");
      const run=await readUpdateRun(id);
      const target=run?.targets.find(t=>t.provider==="vercel" && t.remoteId===remote);
      if (!target || !run || run.purpose!=="assessment" || projectIds && !projectIds.includes(run.projectId)) continue;
      const selection=selectionFingerprint(run,target.id);
      if (!selection || report.originalDigest!==run.results.find(r=>r.targetId===target.id)?.catalogSelection?.lock?.digest) continue;
      const control=await readAutomaticControl(target.id);
      if (!onlyKey && control?.checkedAt && control.checkedAt===report.verification?.controlAt &&
        report.verification.state==="verified" && automaticControlFresh(control)) continue;
      let verification:Inspection;
      try {
        verification=!control || !automaticControlFresh(control) ? result("unavailable","Collecte de sécurité à actualiser.") :
          control.identity!==run.assessmentSources?.[target.id] ? changed("La production a changé.") :
          await inspectReview(target,report,control,undefined,undefined,undefined,true);
      } catch {
        verification=result("unavailable","Vérification incomplète. Nouvelle tentative à la prochaine collecte.");
      }
      const {environment,alerts,updatedReduction,...status}=verification;
      if (environment) report.environment=environment;
      if (alerts && updatedReduction) {
        report.monitoredAlerts=alerts;
        report.reduction=updatedReduction;
        report.initial=updatedReduction.initial;
        report.findings=remainingCount(updatedReduction);
      }
      report.verification=status;
      // Retention is renewed with the collector. No expiry extension on
      // failures and no renewal of the browser timestamp or delivery token.
      const client=await db.connect();
      try {
        await client.query("BEGIN");
        const valid=status.state==="verified";
        const now=new Date().toISOString();
        const until=new Date(Date.now()+7*86400000).toISOString();
        const updated=await client.query(`UPDATE wordpress_catalog SET data=$1,expires_at=CASE WHEN $2 THEN $3 ELSE expires_at END
          WHERE cache_key=$4 AND data=$5 AND expires_at>$6`,[JSON.stringify(report),valid,until,row.cache_key,row.data,now]);
        if (!updated.rowCount) { await client.query("ROLLBACK"); continue; }
        if (valid) {
          const retained=await client.query("UPDATE wordpress_catalog SET expires_at=$1 WHERE cache_key=$2 AND expires_at>$3",
            [until,reviewedKey(report.deployment,report.plan.lockDigest),now]);
          if (retained.rowCount!==1) throw Error();
          await client.query(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES($1,$2,$3)
            ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
            WHERE wordpress_catalog.data::jsonb->>'testedAt' <= excluded.data::jsonb->>'testedAt'`,
            ["vigie:catalog-current:"+target.id,JSON.stringify({key:row.cache_key,selection,
              tested:selectionFingerprint(run,target.id,report),testedAt:report.checkedAt}),until]);
        }
        await client.query("COMMIT");
        counts[status.state]++;
      } catch(e) { await client.query("ROLLBACK"); throw e; }
      finally { client.release(); }
    } catch { counts.unavailable++; }
  }
  return counts;
}
