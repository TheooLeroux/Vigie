import type { ProjectObservationDetail } from "@/lib/types";
import { automaticControlFresh, controlMatches } from "@/lib/automatic-control-state";
import type { UpdateState } from "@/lib/updates/types";
import { productionVersions } from "@/lib/production-observation";
import { formatDate } from "./ui";

export function ProjectVersions({ detail, updates }: { detail: ProjectObservationDetail; updates?: UpdateState | null }) {
  const services = productionVersions(detail);
  const reports = new Map(updates?.automaticControls?.map(report => [report.targetId, report]));
  const inventories = new Map((updates?.targets || []).flatMap(target => {
    const report = reports.get(target.id);
    if (!report?.securityCoverage?.inventory?.length || !automaticControlFresh(report) || !controlMatches(report, target, detail)) return [];
    const id = target.provider === "o2switch" ? `o2switch:${target.remoteId}` : target.id;
    return [[id, { checkedAt: report.checkedAt, components: report.securityCoverage.inventory }] as const];
  }));
  if (!services.length) return null;
  return <details className="panel project-section">
    <summary>Versions relevées</summary>
    <div className="project-hosting-list">{services.map(service => {
      const inventory = inventories.get(service.id);
      return <section key={service.id} className="project-hosting-item">
      <div>
        <strong>{service.name}</strong> · {service.provider}
        {service.at && <small> · Relevé du {formatDate(service.at)}</small>}
      </div>
      {service.components.length ? <ul>
        {service.components.map(component => <li key={JSON.stringify(component)}>
          {component.name} <strong>{component.version ?? "Version non confirmée"}</strong> · {component.source}
        </li>)}
      </ul> : <p>Aucune version d’exécution confirmée.</p>}
      {inventory && <details><summary>{inventory.components.length} dépendance(s) identifiée(s)</summary>
        {inventory.checkedAt && <small>Analysées le {formatDate(inventory.checkedAt)}</small>}
        <ul>{inventory.components.map(component => <li key={JSON.stringify(component)}>{component.name} <strong>{component.version}</strong> · {component.origin}</li>)}</ul>
      </details>}
    </section>;
    })}</div>
  </details>;
}
