import { z } from "zod";
import { ApiError } from "../http";
import type { AutomaticControl } from "../automatic-control-state";
import { finishAssessment } from "./assessment";
import { proposeObservedNpm, receiptVersions } from "./observed-npm-proposal";
import { hostedDependencyPreflight, publishedDependencyReceipt } from "./preview-service";
import { runCommand } from "./process";
import { activeNpmReleaseSource } from "./npm-release-source";
import { railwayPnpmPreflight } from "./railway-pnpm";
import { CompatibilitySelectionError } from "./versions";
import type { UpdateTarget, UpdateResult } from "./types";

function preliminary(result: UpdateResult, message: string) {
  result.preflightOnly = true;
  result.stage = "completed";
  result.message = message;
}

// Vercel validates builds on the provider. A daily check must never submit a
// production build or advertise a catalog suggestion as a tested candidate.
export async function assessHosted(target: UpdateTarget, result: UpdateResult, identity?: string, control?: AutomaticControl,
  readers = { preflight: hostedDependencyPreflight, receipt: publishedDependencyReceipt, propose: proposeObservedNpm }) {
  const { scope, manager } = await readers.preflight(target, true);
  const deployments = identity && JSON.parse(identity)[5];
  if (!Array.isArray(deployments) || deployments.length !== 1 || deployments[0][0] !== scope.productionId ||
      (target.vercelArchive?.tree ?? deployments[0][1]) !== scope.commit)
    throw new ApiError("La production Vercel a changé depuis le début du bilan.", 409);
  result.previousDeploymentId = scope.productionId;
  const request = deployments[0][2];
  const node = control?.identity === identity && !control?.error && !control?.coverage && control?.securityCoverage?.vercelBuild?.node;
  const receipt = manager === "npm" && node && typeof request === "string" ? await readers.receipt(target, request) : undefined;
  const versions = receiptVersions(receipt, deployments, scope.commit);
  if (versions && node) {
    const report = await readers.propose(versions, node, scope.productionId, ":memory:").catch(error => {
      if (error instanceof CompatibilitySelectionError && error.message.includes("Aucune version admissible pour @types/node.") &&
          versions["@types/node"] && versions["@types/node"].split(".")[0] !== node.split(".")[0]) return;
      throw error;
    });
    if (!report) return preliminary(result, "Le reçu indique des types Node d’une autre version majeure. Le verrou et l’intégrité du paquet doivent être vérifiés pendant le build.");
    const changes = Object.entries(report.proposed).filter(([name, v]) => versions[name] !== v);
    result.warnings.push(...report.warnings, ...changes.map(([name, v]) => `${name} · ${versions[name]} → ${v} (à tester)`));
    return preliminary(result, `Vercel · ${Object.keys(versions).length} dépendances directes examinées, ${changes.length} changement(s) à tester. Aucune compilation lancée.`);
  }
  preliminary(result, `Source et configuration Vercel vérifiées. La sélection des versions ${manager} et les tests restent à effectuer lors de la mise à jour.`);
}

const npmReport = z.object({
  target: z.string(), source: z.literal("reçu du déploiement actif"),
  deployments: z.array(z.tuple([z.string(), z.string()])).length(1),
  status: z.enum(["aucun gain validé", "amélioration partielle validée", "amélioration validée"]),
  lockHash: z.string().regex(/^[a-f0-9]{64}$/), publication: z.never().optional(),
  lockChanges: z.array(z.unknown()), remaining: z.array(z.unknown()), limited: z.boolean(),
});

export async function assessRailwayRelease(target: UpdateTarget, result: UpdateResult,
  readers = { release: activeNpmReleaseSource, pnpm: railwayPnpmPreflight, execute: runCommand }) {
  const release = await readers.release(target.id);
  if (!release || release.deploymentId !== target.npmDeploymentId || release.projectId !== target.projectId ||
      release.connectionId !== target.connectionId || release.repository !== target.repository || release.root !== target.root)
    throw new ApiError("Le reçu de production Railway ne correspond plus au service.", 409);
  if (release.lockName === "pnpm-lock.yaml") {
    const checked = await readers.pnpm(target);
    if (checked.deploymentId !== release.deploymentId) throw new ApiError("La production Railway a changé pendant le bilan.", 409);
    result.previousDeploymentId = checked.deploymentId;
    return preliminary(result, "Reçu pnpm et configuration Railway vérifiés. Le candidat reste à construire et à tester.");
  }
  const output = await readers.execute(process.execPath, ["--import", "tsx", "scripts/propose-node.ts", "--target", target.id],
    { cwd: process.cwd(), timeout: 45 * 60_000, env: { ...process.env, VIGIE_UPDATES_ENABLED: "0" } });
  const parsed = npmReport.safeParse(JSON.parse(output));
  if (!parsed.success || parsed.data.target !== target.id || parsed.data.deployments[0][0] !== target.npmDeploymentId ||
      parsed.data.deployments[0][1] !== release.commit)
    throw new ApiError("Bilan npm non confirmé pour le déploiement Railway actif.", 409);
  const current = await readers.release(target.id);
  if (!current || current.deploymentId !== release.deploymentId || current.commit !== release.commit ||
      current.files.lock !== release.files.lock || current.files.manifest !== release.files.manifest)
    throw new ApiError("La production Railway a changé pendant le bilan.", 409);
  const report = parsed.data;
  result.previousDeploymentId = target.npmDeploymentId;
  if (report.limited) result.warnings.push("La recherche a atteint sa limite de temps ou de tentatives.");
  if (report.remaining.length || report.status !== "amélioration validée") {
    return preliminary(result, `Railway · ${report.status}. ${report.remaining.length} alerte(s) résiduelle(s). Aucune publication.`);
  }
  result.checks = [{ tool: "Validation", phase: "candidate", status: "passed", findings: [],
    scope: target.root || "racine", checkedAt: new Date().toISOString(),
    message: `Candidat npm testé en isolation sur le reçu de production. Empreinte du verrou ${report.lockHash}.` }];
  finishAssessment(result, [`Verrou npm · ${report.lockChanges.length} modification(s) validée(s).`]);
}
