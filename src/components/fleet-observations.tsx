import type { AvailabilityState, FleetAvailability, FleetProjectAvailability } from "@/lib/fleet-availability";
import type { FleetProjectVersions } from "@/lib/fleet-versions";
import type { SecurityWatch } from "@/lib/security-watch";
import { Activity, ChevronDown, Layers, ShieldCheck } from "lucide-react";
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

export function FleetObservations({ coverage, health, versions }: { coverage: SecurityWatch["coverage"]; health?: FleetAvailability; versions?: FleetProjectVersions[] }) {
  const projects = health?.projects ?? [];
  const unavailable = projects.filter(project => !project.targets.some(target => target.primary) || project.targets.some(target => target.state !== "available"));
  const incomplete = versions?.filter(project => !project.expected || project.observed < project.expected) ?? [];
  const stale = health && !observationIsFresh(health.checkedAt, deploymentObservationLifetime);
  const withVersions = versions?.filter(project => project.observed > 0).length ?? 0;
  return <details className="fleet-overview">
    <summary>
      <span className="fleet-metric">
        <span className="fleet-label"><ShieldCheck size={15} />Projets contrôlés</span>
        <strong>{coverage?.projects ? `${coverage.fullyCovered} / ${coverage.projects}` : coverage ? "Aucun projet" : "Indisponible"}</strong>
      </span>
      {health && <span className="fleet-metric">
        <span className="fleet-label"><Activity size={15} />Disponibilité</span>
        <strong className={unavailable.length || stale ? "fleet-attention" : undefined}>{stale ? "Relevé périmé" : unavailable.length ? `${unavailable.length} à vérifier` : projects.length ? "Aucun écart" : "Aucun projet"}</strong>
      </span>}
      {!!versions?.length && <span className="fleet-metric">
        <span className="fleet-label"><Layers size={15} />Versions observées</span>
        <strong>{withVersions} / {versions.length}</strong>
      </span>}
      <span className="fleet-toggle"><span>Détails</span><ChevronDown size={15} aria-hidden="true" /></span>
    </summary>
    <div className="fleet-report">
      <p>{coverage?.projects ? `${coverage.fullyCovered} sur ${coverage.projects} projets actifs ont un contrôle récent couvrant tous leurs services suivis.` : coverage ? "Aucun projet actif au dernier relevé." : "Les contrôles du parc sont indisponibles."}</p>
      {health && <p>Disponibilité de {projects.length} projets sur {projects.reduce((sum, project) => sum + project.targets.length, 0)} URL.
        {" "}{stale ? "Dernier relevé périmé du " : "Relevé du "}<time dateTime={health.checkedAt}>{formatDate(health.checkedAt)}</time>.</p>}
      {!!versions?.length && <p>{withVersions} sur {versions.length} projets ont au moins une version exacte observée.</p>}
      {!!unavailable.length && <details>
        <summary>Disponibilité à vérifier ({unavailable.length})</summary>
        <ul>{unavailable.map(project => <li key={project.id}>
          <a href={`/?project=${encodeURIComponent(project.id)}`}>{project.name}</a> · {project.targets.filter(target => target.state !== "available").map(target => stateLabels[target.state]).join(" / ") || "URL principale à qualifier"}
        </li>)}</ul>
      </details>}
      {!!incomplete.length && <details>
        <summary>Inventaires de versions à compléter ({incomplete.length})</summary>
        <ul>{incomplete.map(project => <li key={project.id}>
          <a href={`/?project=${encodeURIComponent(project.id)}`}>{project.name}</a> · {project.expected ? project.missing.join(", ") : "Source à qualifier"}
        </li>)}</ul>
      </details>}
    </div>
  </details>;
}
