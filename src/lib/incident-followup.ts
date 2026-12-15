import type { AutomaticControlSchedule } from "./automatic-control-state";
import type { Evidence } from "./incident-history";
import type { Activity } from "./types";
import { assessmentInterval } from "./updates/assessment";

type Incident = NonNullable<Activity["incident"]>;
type Result = Evidence["results"][number];

// Only a small, fixed diagnostic vocabulary crosses the API boundary.
function currentBlock(result: Result) {
  const reason = result.reason || "";
  if (/NIXPACKS|RAILPACK/i.test(reason)) return "Transition du constructeur Railway à valider.";
  if (/git archive HEAD|GIT_METADATA/.test(reason)) return "Le script de construction dépend des métadonnées Git.";
  if (/TS2769|ESLint|TypeScript/.test(reason)) return "Le code du projet échoue au contrôle statique.";
  if (/Node \d+|ERR_PNPM_UNSUPPORTED_ENGINE/.test(reason)) return "Versions de Node à harmoniser.";
  if (/reçu de validation|build:vercel/.test(reason)) return "Commande de construction Vercel à vérifier.";
  if (/verrou|aucun parent|aucune version stable|dépendance|contrainte de pair/i.test(reason)) return "Contraintes de dépendances à vérifier.";
  if (/WordPress/i.test(reason)) return "Contrôle WordPress à vérifier.";
  return result.blocked ? "Un prérequis reste bloquant." : "Le contrôle du service a échoué.";
}

// Compare only the services in failure, independently of the scope of any
// later run. A partial check never closes an installation or a publication.
export function latestAssessment(history: Evidence[], failed: Evidence | undefined, targetId: string | undefined,
  eventAt: string, now: number, controls: Map<string, AutomaticControlSchedule>): Incident["followUp"] {
  const scope = failed ? failed.targets.filter(id => {
    const results = failed.results.filter(r => r.id === id);
    return results.length !== 1 || results[0].stage !== "completed" || results[0].blocked;
  }) : targetId ? [targetId] : [];
  if (!scope.length || scope.some(id => !id) || new Set(scope).size !== scope.length) return { status: "unknown" };
  const evidence = scope.map(id => {
    // A newer attempt with no usable result invalidates the previous observation.
    const run = history.findLast(r => r.purpose === "assessment" && r.targets.includes(id) &&
      (r === failed || r.createdAt > (failed?.updatedAt || eventAt)));
    if (!run) return;
    const at = Date.parse(run.updatedAt);
    const age = now - at;
    const results = run.results.filter(result => result.id === id);
    const control = controls.get(id);
    const changed = control && run.sources?.[id] && control.identity !== run.sources[id] &&
      Date.parse(control.attemptedAt) >= at;
    const superseded = history.some(r => r.purpose !== "assessment" && r.createdAt > run.createdAt && r.targets.includes(id));
    if (!(age >= 0 && age < assessmentInterval) || changed || superseded ||
        run.targets.filter(t => t === id).length !== 1 || results.length !== 1) return;
    return { result: results[0], at: run.updatedAt };
  });
  const blocked = evidence.find(e => e && (e.result.blocked || e.result.stage === "failed"));
  if (blocked) return { status: "blocked", at: blocked.at, note: currentBlock(blocked.result) };
  const valid = evidence.filter((e): e is NonNullable<typeof e> => !!e && e.result.stage === "completed");
  if (!valid.length) return { status: "unknown" };
  const at = valid.map(e => e.at).sort().at(-1);
  if (valid.length !== scope.length || valid.some(e => e.result.restricted || e.result.preliminary || !e.result.assessed))
    return { status: "partial", at };
  return { status: "checked", at, note: valid.some(e => e.result.limited)
    ? "Bilan terminé avec réserves. La publication reste à confirmer." : undefined };
}

export function investigationArea(origin: string): Incident["area"] {
  if (["Exécuteur de bilan", "Collecte Vigie"].includes(origin)) return "Vigie";
  if (["Image candidate", "Sources du site", "Code du projet", "Dépendances", "Environnement Node", "Configuration"].includes(origin)) return "Projet";
  if (["Agent WordPress", "Disponibilité WordPress", "Sonde Railway", "Publication Vercel", "Surveillance"].includes(origin)) return "Hébergement";
  if (["Accès externe", "Service externe"].includes(origin)) return "Service tiers";
  return "À préciser";
}
