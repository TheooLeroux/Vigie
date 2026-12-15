import type { ProjectObservationDetail } from "@/lib/types";
import { productionTargetHeld } from "@/lib/production-observation";
import { projectHealth } from "@/lib/project-health";
import { currentAssessmentEvidence } from "@/lib/updates/assessment";
import { projectUpdateActions, updateGroups } from "@/lib/updates/project-actions";
import type { UpdateState, UpdateTarget } from "@/lib/updates/types";
import { formatDate } from "./ui";
import { UpdateTrials } from "./update-trials";
import { CatalogResolution, resolutionLabels } from "./catalog-resolution";

export function UpdatePlan({ state, detail, selected, disabled, onToggle }: {
  state: UpdateState;
  detail?: ProjectObservationDetail;
  selected: string[];
  disabled: boolean;
  onToggle: (ids: string[], checked: boolean) => void;
}) {
  const { reasons, hosted } = projectUpdateActions(state);
  const groups = updateGroups(state);
  const evidence = detail ? currentAssessmentEvidence(detail, state) : [];
  const notices = detail ? projectHealth(detail, state).maintenanceNotices || [] : [];
  const active = state.targets.filter(t => !detail || !productionTargetHeld(detail, t.provider, t.remoteId));
  const held = state.targets.length - active.length;
  const blocked = active.filter(t => reasons.has(t.id));
  const run = state.assessment;
  const ready = groups.flat();
  function describe(target: UpdateTarget) {
    const current = evidence.find(r => r.targetId === target.id);
    const proposal = current?.stage === "completed" ? current.assessment : null;
    const previous = run?.results.find(r => r.targetId === target.id);
    const preview = hosted.find(p => target.provider === "vercel" && p.remoteId === target.remoteId && p.connectionId === target.connectionId);
    const route = preview ? "Dépendances sur Vercel" : target.mode === "wordpress" ? "Extensions et thèmes WordPress" :
      target.mode === "image" ? "Image Railway" : target.browserValidation ? "Publication avec test navigateur" :
      target.capability?.label || target.provider;
    const status = current?.stage === "failed" ? "Bilan en échec" :
      current?.catalogSelection?.lock ? resolutionLabels[current.catalogSelection.lock.status] :
      current?.catalogSelection ? current.catalogSelection.changes.length ? "Versions à tester" : "Catalogue examiné" :
      current?.preflightOnly ? "Contrôles préalables uniquement" :
      proposal ? proposal.changes.length ? "Proposition validée" : "Aucun changement validé" :
      previous ? "Bilan à actualiser" : "Bilan à effectuer";
    return <div key={target.id} className="update-plan-service">
      <strong>{target.name}</strong><small>{route}</small>
      <span>{status}</span>
      {target.nodePin && <p>Node {target.nodePin.active} conservé pour ce déploiement. Le réglage du projet reste à {target.nodePin.configured}.</p>}
      {current?.stage === "failed" && <p className="maintenance-warning">{current.message}</p>}
      {current?.preflightOnly && <p>{current.message}</p>}
      <CatalogResolution selection={current?.catalogSelection} />
      {!current?.catalogSelection?.lock && !!current?.catalogSelection?.changes.length && <details>
        <summary>Voir les versions avant tests</summary>
        <ul>{current.catalogSelection.changes.map(change => <li key={change}>{change}</li>)}</ul>
      </details>}
      {!!proposal?.changes.length && <details>
        <summary>{proposal.changes.length} changement(s) proposé(s)</summary>
        <ul>{proposal.changes.map(change => <li key={change}>{change}</li>)}</ul>
      </details>}
    </div>;
  }
  return <div className="update-plan">
    {!!notices.length && <section className="maintenance-notices" aria-label="Interventions à prévoir">
      <h3>Interventions à prévoir</h3>
      {notices.map(notice => <div key={notice.targetId + ":" + notice.title}>
        <strong>{notice.title}</strong> · {active.find(t => t.id === notice.targetId)?.name}
        {notice.components.length > 3 ? <details>
          <summary>{notice.components.length} composants concernés</summary>
          <ul>{notice.components.map(value => <li key={value}>{value}</li>)}</ul>
        </details> : !!notice.components.length && <p>{notice.components.join(" · ")}</p>}
        <p>{notice.action}</p>
      </div>)}
    </section>}
    <div className="update-plan-caption">
      <strong>{ready.length === 1 ? "1 service éligible" : ready.length + " services éligibles"} sur {active.length}</strong>
      {run && <small>Dernier bilan · {formatDate(run.updatedAt)}</small>}
    </div>
    {!!held && <p className="updates-note">{held === 1 ? "Une ancienne destination exclue" : held + " anciennes destinations exclues"} de la maintenance.</p>}
    {!!ready.length && <fieldset disabled={disabled}>
      <legend>Services à mettre à jour en production</legend>
      {groups.map(group => <div key={group[0].id} className="update-plan-group">
        <input type="checkbox" checked={group.every(t => selected.includes(t.id))}
          aria-label={"Sélectionner " + group.map(t => t.name).join(", ")}
          onChange={event => onToggle(group.map(t => t.id), event.target.checked)} />
        <div>{group.map(describe)}
          {group.length > 1 && <small>Dépôt partagé · Ces services sont traités ensemble.</small>}
        </div>
      </div>)}
    </fieldset>}
    {blocked.map(t => {
      const result = evidence.find(r => r.targetId === t.id && r.stage === "completed" && r.preflightOnly && r.review);
      return <div key={t.id} className="update-plan-block">
      <strong>{t.name}</strong> · {state.failedInspectionIds?.includes(t.id) ? "Inspection en échec" :
        t.capability?.status === "manual" ? "Intervention manuelle" : "Installation indisponible"}
      {!notices.some(n => n.targetId === t.id && n.action === reasons.get(t.id)) && <p>{reasons.get(t.id)}</p>}
      {result?.review && <>
        <p><strong>Bilan sans installation</strong></p>
        <UpdateTrials review={result.review} />
        <p>{result.message}</p>
        <CatalogResolution selection={result.catalogSelection} />
        {!result.catalogSelection?.lock && !!result.review.offers.length && <details>
          <summary>Détail du contrôle ({result.review.offers.length})</summary>
          <ul>{result.review.offers.map((offer, i) => <li key={i}>{offer}</li>)}</ul>
        </details>}
      </>}
    </div>;
    })}
    {active.some(t => t.mode === "wordpress") && <p className="updates-note">Le cœur WordPress conserve sa version. Les composants privés ou sans offre compatible restent à traiter séparément.</p>}
  </div>;
}
