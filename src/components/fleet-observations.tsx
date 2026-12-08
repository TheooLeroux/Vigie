import type { AvailabilityState, FleetAvailability, FleetProjectAvailability } from "@/lib/fleet-availability";
import type { FleetProjectVersions } from "@/lib/fleet-versions";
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

export function FleetObservations({ health, versions }: { health?: FleetAvailability; versions?: FleetProjectVersions[] }) {
  const projects = health?.projects ?? [];
  const unavailable = projects.filter(project => !project.targets.some(target => target.primary) || project.targets.some(target => target.state !== "available"));
  const incomplete = versions?.filter(project => !project.expected || project.observed < project.expected) ?? [];
  if (!health && !versions?.length) return null;
  return <section className="panel watch-panel" aria-label="Disponibilité et versions du parc">
    <header>
      <h2>Disponibilité et versions du parc</h2>
      {health && <p>{projects.length} projets et {projects.reduce((sum, project) => sum + project.targets.length, 0)} URL suivis · {unavailable.length} projets à vérifier.
        {" "}{observationIsFresh(health.checkedAt, deploymentObservationLifetime) ? "Relevé du " : "Dernier relevé périmé du "}{formatDate(health.checkedAt)}.</p>}
      {!!versions?.length && <p>{versions.filter(project => project.observed > 0).length}/{versions.length} projets ont au moins une version exacte observée.</p>}
      {!!unavailable.length && <details>
        <summary>Disponibilité à vérifier</summary>
        <ul>{unavailable.map(project => <li key={project.id}>
          <a href={`/?project=${encodeURIComponent(project.id)}`}>{project.name}</a> · {project.targets.filter(target => target.state !== "available").map(target => stateLabels[target.state]).join(" / ") || "URL principale à qualifier"}
        </li>)}</ul>
      </details>}
      {!!incomplete.length && <details>
        <summary>Inventaires de versions à compléter</summary>
        <ul>{incomplete.map(project => <li key={project.id}>
          <a href={`/?project=${encodeURIComponent(project.id)}`}>{project.name}</a> · {project.expected ? project.missing.join(", ") : "Source à qualifier"}
        </li>)}</ul>
      </details>}
    </header>
  </section>;
}
