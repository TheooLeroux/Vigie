import { z } from "zod";
import { ApiError } from "../http";
import { automaticControlFresh, type AutomaticControl } from "../automatic-control-state";
import { finishAssessment } from "./assessment";
import { proposeObservedNpm, receiptVersions } from "./observed-npm-proposal";
import { hostedDependencyPreflight, publishedDependencyReceipt } from "./preview-service";
import { runCommand } from "./process";
import { activeNpmReleaseSource } from "./npm-release-source";
import { railwayPnpmPreflight } from "./railway-pnpm";
import { CompatibilitySelectionError } from "./versions";
import { changedVersions, inspectCatalog, type CatalogContext } from "./catalog-plan";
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
  const { scope, manager, catalogNode } = await readers.preflight(target, true);
  const deployments = identity && JSON.parse(identity)[5];
  if (!Array.isArray(deployments) || deployments.length !== 1 || deployments[0][0] !== scope.productionId ||
      (target.vercelArchive?.tree ?? deployments[0][1]) !== scope.commit)
    throw new ApiError("La production Vercel a changé depuis le début du bilan.", 409);
  result.previousDeploymentId = scope.productionId;
  const request = deployments[0][2];
  const evidence = control && control.targetId === target.id && control.identity === identity &&
    automaticControlFresh(control) ? control.securityCoverage : undefined;
  const coverage = !control?.coverage ? evidence : undefined;
  const build = coverage?.source === "vercel" && coverage.deploymentId === scope.productionId &&
    coverage.vercelBuild?.manager === manager ? coverage.vercelBuild : undefined;
  const [, , , digest] = deployments[0];
  // An exact copy of the published lock can support a simulation. It never
  // certifies the physical installation and cannot supply a missing digest.
  const copy = evidence?.reproducedLock;
  const reproduced = control?.coverage === "partial" && manager === "npm" && catalogNode &&
    evidence?.source === "vercel" && evidence.deploymentId === scope.productionId &&
    copy && copy.digest === digest && copy.entries >= (evidence.packages ?? 0) &&
    evidence.inventory?.length && evidence.inventory.length === evidence.packages ? evidence.inventory : undefined;
  const receipt = (build || reproduced) && typeof request === "string" ? await readers.receipt(target, request) : undefined;
  // Only the verified build log of this deployment may supply an absent digest.
  const recorded = receipt?.manager === manager && (
    build && (!build.lockDigest || build.lockDigest === receipt.lockDigest) ||
    reproduced && receipt.nodeVersion === catalogNode?.split(".")[0] + ".x"
  ) ? receiptVersions(receipt, [[scope.productionId, deployments[0][1], request, digest ?? build?.lockDigest]], scope.commit) : undefined;
  const pairs = new Set((reproduced ?? coverage?.inventory)?.map(p => p.name + "@" + p.version));
  const git = !build && deployments[0].length === 2 && !target.vercelArchive &&
    control?.sourceQualification?.commit === scope.commit && !control.sourceQualification.sharedLock;
  const versions = git ? coverage?.directVersions : recorded &&
    Object.entries(recorded).every(([name, version]) => pairs.has(name + "@" + version)) ? recorded : undefined;
  const node = build?.node ?? (git || reproduced ? catalogNode : undefined);
  if (versions && reproduced) result.warnings.push("Simulation fondée sur le reçu et la copie exacte du verrou de production. Installation initiale non attestée.");
  if (versions && node) return assessCatalog(result, versions, node, scope.productionId, !build || manager === "pnpm", readers.propose, {},
    workerCatalog({ manager, inventory: reproduced ?? coverage?.lockVersions ?? coverage?.inventory,
      trial: async (chosen,lock,pins,runtime) => {
        if (manager==="npm" && control) {
          const {monitoredTrials}=await import("./catalog-monitor");
          const verified=await monitoredTrials(target,control,scope.commit,runtime,chosen,lock.hash,pins).catch(()=>undefined);
          if (verified) return verified;
        }
        const { runCatalogTrial } = await import("./catalog-trial");
        return runCatalogTrial(target,scope.commit,scope.productionId,typeof request==="string"?request:undefined,
            {manager,versions:chosen,lock,pins,node:runtime},versions);
      } }));
  preliminary(result, `Source et configuration Vercel vérifiées. La sélection des versions ${manager} et les tests restent à effectuer lors de la mise à jour.`);
}

export function workerCatalog(context: CatalogContext) {
  return process.env.VIGIE_ISOLATED_REVIEWS === "1" && process.env.VIGIE_UPDATE_EXPECT_PURPOSE === "assessment" ? context : undefined;
}

export async function assessCatalog(result: UpdateResult, versions: Record<string, string>, node: string, deploymentId: string,
  simulated: boolean, propose = proposeObservedNpm, limits: Record<string, string> = {}, context?: CatalogContext, inspect = inspectCatalog) {
    let floors = versions;
    const solve = (constraints: Record<string,string>) => propose(floors, node, deploymentId, ":memory:", fetch, [], undefined, constraints);
    let report = await solve(limits).catch(error => {
      if (error instanceof CompatibilitySelectionError && error.message.includes("Aucune version admissible pour @types/node.") &&
          versions["@types/node"] && versions["@types/node"].split(".")[0] !== node.split(".")[0]) return;
      throw error;
    });
    if (!report && context && Number(versions["@types/node"].split(".")[0]) > Number(node.split(".")[0]) && !limits["@types/node"]) {
      // Only a simulation can look below the installed types. Always compare
      // and display the result against the real production inventory.
      const major = node.split(".")[0];
      floors = {...versions,"@types/node":major+".0.0"};
      limits = {...limits,"@types/node":"^"+major};
      report = await solve(limits).catch(()=>undefined);
    }
    if (!report) return preliminary(result, `Types Node ${versions["@types/node"]} et Node ${node} de versions majeures différentes. Vérification du verrou et du paquet requise avant de retenir une combinaison.`);
    if (context) {
      const plans = [report];
      const {report: lock, versions: resolved} = await inspect({...context, before:versions, proposed:report.proposed, node, limits,
        replan: async constraints => {
          const next = await solve(constraints);
          plans.push(next);
          return next.proposed;
        }});
      const selected = plans.find(plan=>plan.proposed===resolved);
      const changes = resolved ? changedVersions(versions,resolved) : [];
      result.catalogSelection = { examined:Object.keys(versions).length, node, simulated:true, changes,
        residual:(selected ?? report).proposedAlerts.length, lock };
      if (selected) result.warnings.push(...selected.warnings);
      const summary = lock.status==="blocked" ? "Conflit de dépendances. Aucune combinaison retenue." :
        lock.partial ? `Alternative à valider. ${changes.length} changement(s) direct(s), ${lock.partial.pins.length} règle(s) indirecte(s). ${lock.findings} signalement(s) OSV restant(s), aucun nouveau.` :
        lock.status==="regression" ? `Combinaison écartée. ${lock.added} nouveau(x) signalement(s) OSV dans le verrou simulé.` :
        lock.status==="incomplete" ? "Contrôle incomplet. Aucune combinaison retenue." :
        `Verrou reconstitué pour ${lock.packages} versions. ${lock.findings} signalement(s) OSV.`+
          (lock.status==="review" ? " Examen manuel requis." : " Tests du projet encore nécessaires.");
      return preliminary(result,`Simulation ${context.manager} sous Node ${node}. ${summary} Aucune autorisation de publication.`);
    }
    const changes = Object.entries(report.proposed).filter(([name, v]) => versions[name] !== v);
    const selection = result.catalogSelection = { examined: Object.keys(versions).length, node,
      simulated, residual: report.proposedAlerts.length,
      changes: changes.map(([name, v]) => `${name} · ${versions[name]} → ${v}`) };
    result.warnings.push(...report.warnings, ...selection.changes.map(change => change + " (à tester)"));
    result.warnings.push(...report.proposedAlerts.map(a => `${a.name} ${a.version} · ${a.id} · alerte résiduelle`));
    return preliminary(result, `Vercel · ${selection.simulated ? "Simulation" : "Catalogue"} Node ${node} · ${selection.examined} dépendances directes examinées, ${changes.length} changement(s) à tester. ${selection.residual} alerte(s) résiduelle(s) sur les dépendances directes. Aucune compilation lancée.`);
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
