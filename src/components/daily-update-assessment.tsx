import { assessmentHasNoTarget, currentAssessmentEvidence, noAssessmentTargetMessage } from "@/lib/updates/assessment";
import { activeUpdateStages, type UpdateCheck, type UpdateState } from "@/lib/updates/types";
import type { ProjectDetail } from "@/lib/types";
import { formatDate } from "./ui";
import { FindingDetails, RemainingNpmFindings } from "./project-updates";

function AssessmentChecks({ checks }: { checks: UpdateCheck[] }) {
  const latest = new Map<string, UpdateCheck>();
  for (const check of checks) latest.set(`${check.tool}:${check.phase}`, check);
  return <details>
    <summary>Critères contrôlés et résultats</summary>
    {[...latest.values()].map(check => {
      const findings = check.blockers || check.findings;
      return <div key={`${check.tool}:${check.phase}`}>
        <p><strong>{check.tool} · {check.phase === "before" ? "État actuel" : "Proposition"} · {check.status === "blocked" ? "Bloquant" : check.status === "warning" ? "Avec réserves" : "Vérifié"}</strong></p>
        <p>{check.scope} · {check.message}</p>
        {findings.slice(0, 8).map((finding, index) => <FindingDetails key={`${finding.id}:${index}`} finding={finding} />)}
        {findings.length > 8 && <p>{findings.length - 8} autre(s) signalement(s) dans le rapport.</p>}
      </div>;
    })}
  </details>;
}

export function DailyUpdateAssessment({ detail, state }: { detail: ProjectDetail; state?: UpdateState | null }) {
  const run = state?.assessment;
  if (!run) return <small>Bilan quotidien des versions stables : premier résultat attendu.</small>;
  const active = activeUpdateStages.includes(run.stage);
  const noTarget = assessmentHasNoTarget(run);
  const current = currentAssessmentEvidence(detail, state);
  const verified = new Set(current.filter(r => r.stage === "completed" && r.assessment).map(r => r.targetId));
  const preliminary = new Set(current.filter(r => r.preflightOnly).map(r => r.targetId));
  const proposals = run.results.filter(result => verified.has(result.targetId) && result.assessment!.changes.length > 0).length;
  const stale = run.results.some(result => result.stage === "completed" && !verified.has(result.targetId) && !preliminary.has(result.targetId));
  const status = active ? "En cours" : noTarget ? "Aucun service admissible" : stale ? "À actualiser" : run.stage === "failed" && !verified.size ? "Bilan bloqué" : run.stage !== "completed" || run.excludedTargets?.length ? "Bilan partiel" : preliminary.size ? "Contrôles préalables" : proposals ? `${proposals} bloc(s) avec proposition validée` : "Aucune meilleure version validée";
  return <details className="updates-details daily-assessment" open={active}>
    <summary>{run.assessmentOrigin === "maintenance" ? "Bilan après maintenance" : run.assessmentOrigin === "manual" ? "Bilan à la demande" : "Bilan quotidien"} · {status} · {formatDate(run.updatedAt)}</summary>
    <p>Recherche de versions stables et contrôles avant maintenance. Aucune installation ni publication automatique.</p>
    {active && <p role="status">{run.message}</p>}
    {!run.results.length && !active && <p>{noTarget ? noAssessmentTargetMessage : run.stage === "failed" ? run.message : "Aucun bloc n’a pu être validé dans ce bilan."}</p>}
    {run.results.map(result => <section className="updates-target" key={result.targetId}>
      <strong>Bloc : {result.name}</strong>
      {preliminary.has(result.targetId) && result.review && <>
        <p>Installation suspendue · {result.review.blocker}</p>
        {result.review.decision && <details open>
          <summary>Essais hors ligne · {result.review.decision.selected.length} changement(s) retenu(s) sur {result.review.decision.attempts} essai(s)</summary>
          {result.review.decision.limited && <p>Recherche limitée au temps et au nombre d’essais disponibles. D’autres combinaisons restent à tester.</p>}
          <ul>{result.review.decision.selected.map(item=><li key={item}>{item}</li>)}</ul>
          {!!result.review.decision.deferred.length && <details>
            <summary>Versions écartées ou à confirmer ({result.review.decision.deferred.length})</summary>
            <ul>{result.review.decision.deferred.map(({change,reason})=><li key={change}>{change} — {reason}</li>)}</ul>
          </details>}
        </details>}
          {!!result.review.trials?.length && <ul>
            {result.review.trials.map(({ scope, status, message }, i) => <li key={i}>
              <strong>{scope} · {status === "passed" ? "Vérifié" : status === "blocked" ? "Bloqué" : "À confirmer"}</strong> — {message}
            </li>)}
          </ul>}
        {!!result.review.offers.length && !result.catalogSelection && <details>
          <summary>Éléments examinés ({result.review.offers.length})</summary>
          <ul>{result.review.offers.map((item, index) => <li key={index}>{item}</li>)}</ul>
        </details>}
      </>}
      <p>{activeUpdateStages.includes(result.stage) ? "Vérification en cours." : result.stage === "completed" && !verified.has(result.targetId) && !preliminary.has(result.targetId) ? "Ce bilan ne confirme plus l’état actuel du bloc : date, déploiement ou sources à actualiser." : result.message}</p>
      {!activeUpdateStages.includes(result.stage) && <RemainingNpmFindings result={result} proposal={run.assessmentOrigin !== "maintenance" || !verified.has(result.targetId)} />}
      {verified.has(result.targetId) && <>
        {!!result.assessment!.changes.length && <ul>{result.assessment!.changes.map(change => <li key={change}>{change}</li>)}</ul>}
        {result.assessment!.limitation && <p>{result.assessment!.limitation}</p>}
        {!!result.manualUpdates?.length && <p>{result.manualUpdates.length} composant(s) restent à traiter manuellement.</p>}
      </>}
      {result.warnings.length > 0 && <details><summary>Réserves et contrôles complémentaires</summary>{result.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</details>}
      {!!result.checks?.length && <AssessmentChecks checks={result.checks} />}
    </section>)}
    {!!run.excludedTargets?.length && <details><summary>Blocs à qualifier ou à traiter séparément · {run.excludedTargets.length}</summary>{run.excludedTargets.map(target => <p key={target.targetId}><strong>{target.name} :</strong> {target.reason}</p>)}</details>}
  </details>;
}
