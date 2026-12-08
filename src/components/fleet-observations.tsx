import type { AvailabilityState, FleetProjectAvailability } from "@/lib/fleet-availability";
import { useMemo } from "react";
import { summarizeWatchProjects, type SecurityWatch } from "@/lib/security-watch";
import { deploymentObservationLifetime, observationIsFresh } from "@/lib/observation-freshness";
import { formatDate } from "./ui";

const stateLabels: Record<AvailabilityState, string> = {
  available: "Accessible", unavailable: "Réponse en échec", protected: "Accès filtré ou protégé",
  "rate-limited": "Requêtes limitées", redirect: "Redirection à vérifier", unknown: "Sans réponse confirmée",
};

export function ProjectAvailability({ checkedAt, project }: { checkedAt: string; project: FleetProjectAvailability }) {
  const recent = observationIsFresh(checkedAt, deploymentObservationLifetime);
  return <section className="panel project-section">
    <strong>Disponibilité depuis GitHub Actions</strong>
    <p>{recent ? "Relevé" : "Dernier relevé périmé"} du {formatDate(checkedAt)}</p>
    {!project.targets.length && <p>Aucune URL publique éligible.</p>}
    {project.targets.length > 0 && <ul>{project.targets.map(target => (
      <li key={target.url}>{target.url} · {stateLabels[target.state]}{target.status && ` · HTTP ${target.status}`}
        {target.redirect === "followed" && " · redirection suivie"}
        {target.htmlTitle !== undefined && (target.htmlTitle ? " · titre HTML trouvé" : " · titre HTML absent")}</li>
    ))}</ul>}
  </section>;
}

export function FleetObservations({ watch, now }: { watch: SecurityWatch; now: number }) {
  const summary = useMemo(() => summarizeWatchProjects(watch, now), [watch, now]);
  if (!summary) return <p className="fleet-note">État des projets indisponible.</p>;

  const { total, affected, clear, current, unknown } = summary;
  const states = [
    { key: "affected", label: "Avec une faille active", count: affected },
    ...(clear === null ? [] : [{ key: "clear", label: "Aucune faille relevée", count: clear }]),
    { key: "unknown", label: clear === null ? "Statut à confirmer" : "Contrôle incomplet", count: unknown },
  ];
  return <section className="fleet-bar" aria-label="État des projets">
    <div className="fleet-total">
      <span><strong>{total}</strong> {total === 1 ? "projet" : "projets"}</span>
      <div className="fleet-meter" aria-hidden="true">
        {states.filter(state => state.count > 0).map(state =>
          <span key={state.key} className={`fleet-${state.key}`} style={{ flexGrow: state.count }} />)}
      </div>
    </div>
    <ul className="fleet-states">
      {states.filter(state => state.key !== "unknown" || state.count > 0).map(state =>
        <li key={state.key} className={`fleet-${state.key}`}>
          <span className="fleet-label">{state.label}</span><strong>{state.count}</strong>
          {state.key === "affected" && affected > 0 && current !== null && <small>dont {current} à jour</small>}
        </li>)}
    </ul>
  </section>;
}
