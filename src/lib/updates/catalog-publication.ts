import { createHash } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../api-error";
import { automaticControlFresh } from "../automatic-control-state";
import { requireProject,list } from "../db";
import { readProjectObservationBatch } from "../project-observation-batch";
import type { Project } from "../types";
import { packageAdvisories } from "./advisories";
import { currentAssessmentEvidence } from "./assessment";
import { catalogBrowserProof, matchesCatalogProof, protectedSource, type CatalogPreview } from "./catalog-preview";
import { matchesBaseline, remainingCount } from "./catalog-reduction";
import { vercelUpdateRequest } from "./providers";
import { receiptVersions } from "./receipt-versions";
import { activeUpdateStages } from "./types";

export const approvalSchema=z.object({
  projectId:z.uuid(),requestId:z.uuid(),assessment:z.uuid(),targetId:z.string().min(1).max(300),
  deployment:z.string().regex(/^dpl_[\w-]+$/),lockDigest:z.string().regex(/^[a-f0-9]{64}$/),
  confirmed:z.literal(true)
}).strict();
export type CatalogApproval=z.infer<typeof approvalSchema>;
export const reductionDigest=(data:NonNullable<CatalogPreview["reduction"]>)=>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function approvedPlan(report:CatalogPreview|undefined, approval:CatalogApproval, commit:string, production:string){
  const tested=report?.plan, proof=report?.reduction;
  if (!approval.confirmed || !tested || !report.manifest || !proof || tested.lockDigest!==approval.lockDigest ||
    report.deployment!==approval.deployment || proof.initial!==report.initial || remainingCount(proof)!==report.findings ||
    report.findings>=report.initial || proof.baselineLock===tested.lockDigest ||
    !report.trials?.some(t=>t.scope==="Compilation" && t.status==="passed") ||
    report.trials.some(t=>t.status==="blocked" && t.scope!=="Rendu React" && t.scope!=="Accueil Next.js")) return;
  const catalog={assessment:approval.assessment,deployment:approval.deployment,manifest:report.manifest,reduction:proof};
  const plan={...tested,catalog};
  if (matchesCatalogProof(plan,report,commit,production)) return plan;
}

function stop():never {
  throw new ApiError("Le bilan, les alertes ou la prévisualisation ont changé. Relancez les contrôles avant publication.",409);
}

// Used both before requesting the build and immediately before switching domains.
// The request contains identifiers only. No versions or exceptions come from the client.
export async function prepareCatalogPublication(approval:CatalogApproval){
  const {projectId,assessment,targetId}=approval;
  const project=await requireProject(projectId,"live");
  const projects=await list<Project>("projects","live");
  const observation=(await readProjectObservationBatch([project],projects)).get(projectId);
  const state=observation?.updates;
  const target=state?.targets.find(t=>t.id===targetId);
  if (!observation || !state || !target || target.projectId!==projectId || project.lifecycle!=="active" ||
    target.provider!=="vercel" || target.mode!=="git" || target.root || target.sharedLock || target.sourceBlock ||
    target.vercelArchive || observation.detail.routing?.held?.includes("vercel:"+target.remoteId) ||
    state.assessment?.id!==assessment || state.assessment.stage!=="completed" ||
    state.runs.some(run=>activeUpdateStages.includes(run.stage) && run.targets.some(t=>t.id===targetId))) stop();
  const item=currentAssessmentEvidence(observation.detail,state).find(i=>i.targetId===targetId);
  const lock=item?.catalogSelection?.lock;
  const report=lock?.partial?.preview;
  const control=state.automaticControls?.find(c=>c.targetId===targetId);
  const coverage=control?.securityCoverage;
  const inventory=coverage?.lockVersions??coverage?.inventory;
  if (!item?.preflightOnly || !report || report.originalDigest!==lock?.digest || lock.manager!=="npm" ||
    !control || control.identity!==state.assessment.assessmentSources?.[targetId] || !automaticControlFresh(control) ||
    coverage?.source!=="vercel" || coverage.deploymentId!==item.previousDeploymentId || !inventory?.length) stop();
  const deployments=JSON.parse(control.identity)[5];
  const [[production,commit,request,digest]]=deployments;
  const plan=approvedPlan(report,approval,commit,production);
  if (target.browserValidation && !catalogBrowserProof(report))
    throw new ApiError("Relancez le test navigateur isolé sur le verrou et le manifeste de cette prévisualisation.",409);
  if (!plan || !request || item.previousDeploymentId!==production || plan.catalog.reduction.baselineLock!==digest ||
    (coverage.reproducedLock?.digest??coverage.vercelBuild?.lockDigest)!==digest) stop();
  const {publishedDependencyReceipt}=await import("./preview-service");
  const before=receiptVersions(await publishedDependencyReceipt(target,request),deployments,commit);
  if (!before || !Object.entries(before).every(([name,v])=>inventory.some(p=>p.name===name && p.version===v))) stop();
  const api=(path:string)=>vercelUpdateRequest(target,path);
  const [p,d,candidate,scan]=await Promise.all([api("/v9/projects/"+target.remoteId),api("/v13/deployments/"+production),
    api("/v13/deployments/"+approval.deployment),packageAdvisories(inventory)]);
  if (protectedSource(p,d,target.remoteId,production,commit,plan.node) || d.meta?.vigieRequest!==request ||
    d.meta?.vigieDependencyMode!=="npm" || candidate.id!==approval.deployment || candidate.projectId!==target.remoteId ||
    candidate.target!=null && candidate.target!=="preview" || candidate.readyState!=="READY" ||
    candidate.gitSource?.sha!==commit || candidate.meta?.vigieBaseline!==production ||
    candidate.meta?.vigieDependencyMode!=="catalog-preview" || candidate.meta?.vigieCatalogDigest!==plan.lockDigest ||
    !matchesBaseline(plan.catalog.reduction,control,inventory,scan)) stop();
  return {target,plan};
}
