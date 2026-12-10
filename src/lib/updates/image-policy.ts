import { ApiError } from "../http";
import { severityOrder } from "../vulnerability-references";
import type { SecurityFinding, UpdateCheck, UpdateResult } from "./types";

// Image adapters are explicit profiles, not arbitrary database/image upgrades.
export function tailscaleImage(image: string | null | undefined) {
  return !!image && /^(?:(?:docker\.io|index\.docker\.io)\/)?tailscale\/tailscale(?::(?:stable|latest|v?\d+\.\d+\.\d+))?(?:@sha256:[a-f0-9]{64})?$/.test(image);
}
export const tailscaleChannel = "docker.io/tailscale/tailscale:stable";
export const imageUpToDateMessage = "À jour au mieux. Aucune image stable vérifiée n’améliore la situation.";
export function uniqueImageFindings(findings: SecurityFinding[]) {
  const unique = new Map<string, SecurityFinding>();
  for (const finding of findings) {
    const key = JSON.stringify([finding.packageManager, finding.package, finding.version, finding.kind, [...finding.aliases, finding.id].map(id => id.toUpperCase()).sort()]);
    const previous = unique.get(key);
    if (!previous || severityOrder.indexOf(finding.severity) < severityOrder.indexOf(previous.severity)) unique.set(key, finding);
  }
  return [...unique.values()];
}
function imageBlockers(findings: SecurityFinding[], before: SecurityFinding[]) {
  const available = uniqueImageFindings(before).sort((a, b) => severityOrder.indexOf(b.severity) - severityOrder.indexOf(a.severity));
  const ranked = [...findings].sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity));
  return ranked.filter(finding => {
    if (finding.kind === "supply-chain" || finding.id === "EOL-OS") return true;
    const references = new Set([finding.id, ...finding.aliases].map(id => id.toUpperCase()));
    const match = available.findIndex(previous => previous.kind === finding.kind && previous.packageManager === finding.packageManager &&
      previous.package === finding.package && severityOrder.indexOf(previous.severity) <= severityOrder.indexOf(finding.severity) &&
      [previous.id, ...previous.aliases].some(id => references.has(id.toUpperCase())));
    if (match < 0) return true;
    available.splice(match, 1);
    return false;
  });
}
export function retainedImageFindings(findings: SecurityFinding[], before: SecurityFinding[]) {
  return imageBlockers(uniqueImageFindings(findings), before).length === 0;
}
export function imageImprovesSecurity(check: UpdateCheck, before: SecurityFinding[]) {
  return check.status !== "blocked" && (!check.findings.length || !retainedImageFindings(before, check.findings));
}
export function imageSecurityCheck(phase: "before" | "candidate" | "after", image: string, findings: SecurityFinding[], before: SecurityFinding[] = []): UpdateCheck {
  const unique = uniqueImageFindings(findings);
  const blockers = phase === "before" ? [] : imageBlockers(unique, before);
  return { tool: "Trivy", phase, scope: image, checkedAt: new Date().toISOString(), findings: unique, status: blockers.length ? "blocked" : unique.length ? "warning" : "passed",
    message: blockers.length ? `Image écartée. ${blockers.length} signalement(s) nouveau(x), aggravé(s) ou lié(s) à un composant non admissible.`
      : unique.length ? `${unique.length} signalement(s)${phase === "before" ? " dans l’image actuelle" : " déjà présents dans l’image active, sans aggravation détectée"}.`
      : "Aucune vulnérabilité connue signalée dans l’image analysée.", ...(blockers.length ? { blockers } : {}) };
}
export function verifiedImageNoChange(result: UpdateResult) {
  const image = result.imageUpdate;
  return !!image?.noChange && result.stage === "completed" && !!result.previousDeploymentId && !result.commit && !result.deploymentId && !result.backup &&
    !image.verified && image.previous === image.candidate && tailscaleImage(image.previous) && image.previous.endsWith(`@${image.digest}`) &&
    !!result.checks?.some(check => check.tool === "Trivy" && check.phase === "before" && check.scope === image.previous && check.findings.length === image.remainingFindings) &&
    result.checks.some(check => check.tool === "Validation" && check.phase === "before" && check.status === "passed") &&
    !result.checks.some(check =>
      check.tool === "Trivy" && check.phase === "after" ||
      check.status === "blocked" && (check.tool !== "Trivy" || check.phase !== "candidate"));
}
// The generic zero-finding guard has one narrowly bound exception: a completed
// image replacement with a fresh scan and runtime proof for that exact digest.
export function verifiedImageResiduals(result: UpdateResult, check: UpdateCheck) {
  const image = result.imageUpdate;
  if (!image?.networkChecks?.length || image.networkChecks.some(proof => proof.status !== 200 || !proof.serviceId || !proof.deploymentId || !(Date.parse(proof.checkedAt) >= Date.parse(check.checkedAt)))) return false;
  if (!image?.verified || !tailscaleImage(image.candidate) || !image.candidate.endsWith(`@${image.digest}`) || image.remainingFindings !== check.findings.length || result.stage !== "completed" || result.deploymentId !== image.verified.deploymentId || image.verified.digest !== image.digest || check.tool !== "Trivy" || check.phase !== "after" || check.scope !== image.candidate || check.status === "blocked") return false;
  const baseline = result.checks?.find(entry => entry.tool === "Trivy" && entry.phase === "before" && entry.scope === image.previous);
  return !!baseline && imageImprovesSecurity(check, baseline.findings) && retainedImageFindings(check.findings, baseline.findings);
}
export function requireImageTarget(target: { provider: string; mode: string; image?: string }) {
  if (target.provider !== "railway" || target.mode !== "image" || !tailscaleImage(target.image)) throw new ApiError("Cette image ne dispose pas d’un adaptateur de maintenance qualifié.", 422);
}
