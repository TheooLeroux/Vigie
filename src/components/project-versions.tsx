import type { ProjectObservationDetail } from "@/lib/types";
import { productionVersions } from "@/lib/production-observation";
import { formatDate } from "./ui";

export function ProjectVersions({ detail }: { detail: ProjectObservationDetail }) {
  const services = productionVersions(detail);
  if (!services.length) return null;
  return <details className="panel project-section">
    <summary>Versions relevées</summary>
    <div className="project-hosting-list">{services.map(service => <section key={service.id} className="project-hosting-item">
      <div>
        <strong>{service.name}</strong> · {service.provider}
        {service.at && <small> · Relevé du {formatDate(service.at)}</small>}
      </div>
      {service.components.length ? <ul>
        {service.components.map(component => <li key={JSON.stringify(component)}>
          {component.name} <strong>{component.version ?? "Version non confirmée"}</strong> · {component.source}
        </li>)}
      </ul> : <p>Aucune version confirmée.</p>}
    </section>)}</div>
  </details>;
}
