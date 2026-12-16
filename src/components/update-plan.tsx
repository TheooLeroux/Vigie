import type { ProjectObservationDetail } from "@/lib/types";
import { productionTargetHeld } from "@/lib/production-observation";
import { projectHealth } from "@/lib/project-health";
import { currentAssessmentEvidence,reviewIsCurrent } from "@/lib/updates/assessment";
import { projectUpdateActions, updateGroups } from "@/lib/updates/project-actions";
import type { UpdateState, UpdateTarget } from "@/lib/updates/types";
import { formatDate } from "./ui";
import { UpdateTrials } from "./update-trials";
import { CatalogResolution, resolutionLabels } from "./catalog-resolution";

import type { CatalogPreview } from "@/lib/updates/catalog-preview";
import { catalogBrowserProof,matchesSelection } from "@/lib/updates/catalog-preview";

export function UpdatePlan({ state, detail, selected, disabled, onToggle, onPartial }: {
  state: UpdateState;
  detail?: ProjectObservationDetail;
  selected: string[];
  disabled: boolean;
  onToggle: (ids: string[], checked: boolean) => void;
  onPartial?: (target:UpdateTarget, report:CatalogPreview)=>void;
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
    {state.partialPublicationEnabled && run?.stage==="completed" && onPartial && active.map(target=>{
      const result=evidence.find(i=>i.targetId===target.id && i.preflightOnly);
      const selection=result?.catalogSelection;
      const preview=selection?.lock?.partial?.preview;
      const reduction=preview?.reduction;
      if (!reduction || !preview.plan || !preview.deployment || !preview.manifest ||
        !selection || preview.status!=="ready" || preview.homepage?.http!==200 || !matchesSelection(preview,selection.lock?.digest) ||
        preview.initial!==reduction.initial || preview.findings===undefined || preview.findings>=preview.initial ||
        target.sourceBlock || state.blockedTargetIds?.includes(target.id)) return null;
      const control=state.automaticControls?.find(c=>c.targetId===target.id);
      if (!reviewIsCurrent(preview,control) || control?.identity!==run.assessmentSources?.[target.id])
        return <p className="maintenance-warning" key={"partial-"+target.id}>{target.name} · {
          preview.verification && preview.verification.state!=="verified" ? preview.verification.message :
          "Publication suspendue en attendant la vérification des deux inventaires."}</p>;
      const changes=selection.changes.filter(change=>!preview.held.includes(change.split(" · ")[0]));
      return <section className="updates-target" key={"partial-"+target.id}>
        <strong>Mise à jour partielle · {target.name}</strong>
        <p>Production et candidat contrôlés le {formatDate(preview.verification!.checkedAt)}.
          {preview.browser && catalogBrowserProof(preview) && " Test navigateur du "+formatDate(new Date(preview.browser.checkedAt).toISOString())+" toujours valide."}</p>
        <p>{preview.initial} → {preview.findings} alertes OSV sur le verrou testé. Aucun nouvel avis détecté.</p>
        <ul>{changes.map(change=><li key={change}>{change}</li>)}</ul>
        {!!preview.held.length && <p>Versions maintenues · {preview.held.join(", ")}</p>}
        {Object.entries(preview.plan.overrides).map(([parent,children])=>
          <p key={parent}>Sous {parent} · {Object.entries(children).map(([name,v])=>name+" "+v).join(", ")}</p>)}
        {!!reduction.remaining.length && <>
          <strong>Avis existants qui resteront à traiter</strong>
          <ul>{reduction.remaining.map(a=><li key={a.name+a.version+a.id}>{a.name}@{a.version} · {a.id} · {{
            moderate:"modérée",low:"faible",high:"élevée",critical:"critique"
          }[a.severity]??a.severity}{a.usage==="unknown" && " · usage non confirmé"}</li>)}</ul>
        </>}
        {preview.url && /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(preview.url) &&
          <a href={preview.url} target="_blank" rel="noopener noreferrer">Vérifier la prévisualisation protégée</a>}
        <p>L’accueil répond. Vérifiez les parcours métier avant de confirmer. Cette action concerne uniquement {target.name}.</p>
        {target.browserValidation && !catalogBrowserProof(preview)
          ? <p className="maintenance-warning">Test navigateur à renouveler sur cette prévisualisation.</p>
          : <button type="button" className="button secondary" disabled={disabled}
              onClick={()=>onPartial(target,preview)}>Valider et publier cette mise à jour partielle</button>}
      </section>;
    })}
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
