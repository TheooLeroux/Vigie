import type { UpdateRun } from "./types";
import { fingerprint } from "./test-environment";
import { previewOverrides, type CatalogPreview } from "./catalog-preview";

export type CatalogReference={key:string;selection:string;tested?:string;testedAt:string};

export function selectionFingerprint(run:UpdateRun,targetId:string,tested?:CatalogPreview){
  const source=run.assessmentSources?.[targetId];
  const item=run.results.find(r=>r.targetId===targetId);
  const c=item?.catalogSelection,lock=c?.lock;
  if (!source || !item?.preflightOnly || !item.previousDeploymentId || !c?.simulated || !lock?.partial ||
      !lock.manual || lock.manager!=="npm" || lock.status!=="review" || lock.added!==0 || !lock.digest) return;
  const overrides=tested?.plan?.overrides??previewOverrides(lock.partial.pins);
  const rules=Object.entries(overrides).flatMap(([parent,children])=>
    Object.entries(children).map(([name,value])=>JSON.stringify([parent,name,value]))).sort();
  return fingerprint([run.projectId,targetId,source,item.previousDeploymentId,c.node,c.examined,
    c.changes.filter(line=>!tested?.held.includes(line.split(" · ")[0])).sort(),tested?.plan?.lockDigest??lock.digest,rules]);
}
