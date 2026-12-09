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
    const coverage = report?.securityCoverage;
    if (!report || (!coverage?.inventory?.length && !coverage?.staticSite && !coverage?.astroSite) || !automaticControlFresh(report) || !controlMatches(report, target, detail)) return [];
    const id = target.provider === "o2switch" ? `o2switch:${target.remoteId}` : target.id;
    return [[id, { checkedAt: report.checkedAt, components: coverage.inventory ?? [], staticSite: coverage.staticSite, astro: coverage.astroSite }] as const];
  }));
  if (!services.length) return null;
  return <details className="panel project-section">
    <summary>Versions relevées</summary>
    <div className="project-hosting-list">{services.map(service => {
      const inventory = inventories.get(service.id);
      const staticOutput = inventory?.staticSite || inventory?.astro;
      return <section key={service.id} className="project-hosting-item">
      <div>
        <strong>{service.name}</strong> · {service.provider}
        {service.at && <small> · Relevé du {formatDate(service.at)}</small>}
      </div>
      {inventory?.astro && <div>
        <p>{inventory.astro.host} · {inventory.astro.pages === 1 ? "1 page vérifiée" : inventory.astro.pages + " pages vérifiées"} · {inventory.astro.languages.join(", ")}</p>
        <ul>{inventory.astro.components.map(pkg => <li key={pkg.name + "@" + pkg.version}>
          {pkg.name === "astro" ? "Astro" : pkg.name === "tailwindcss" ? "Tailwind CSS" : pkg.name} <strong>{pkg.version}</strong> · {pkg.origin} · {pkg.advisories} avis de sécurité sur l’outil de construction
        </li>)}</ul>
        <p>Feuilles de style locales · {inventory.astro.stylesheets}. Fichiers JavaScript locaux · {inventory.astro.scripts}.</p>
        <p>Aucune fonction serveur Vercel sur ce déploiement.</p>
        {inventory.astro.resources.map(resource => <p key={resource}>{resource}</p>)}
      </div>}
      {inventory?.staticSite && <div>
        <p>Langages servis · {inventory.staticSite.languages.join(", ")}</p>
        <p>Aucune fonction serveur Vercel sur ce déploiement.</p>
        <p>{inventory.staticSite.packageStatus}</p>
        {inventory.staticSite.resourceWarnings.map(warning => <p key={warning}>{warning}</p>)}
      </div>}
      {service.components.length && !staticOutput ? <ul>
        {service.components.map(component => <li key={JSON.stringify(component)}>
          {component.name} <strong>{component.version ?? "Version non confirmée"}</strong> · {component.source}
        </li>)}
      </ul> : !staticOutput && <p>Aucune version d’exécution confirmée.</p>}
      {inventory && inventory.components.length > 0 && <details><summary>{inventory.components.length} dépendance(s) identifiée(s)</summary>
        {inventory.checkedAt && <small>Analysées le {formatDate(inventory.checkedAt)}</small>}
        <ul>{inventory.components.map(component => <li key={JSON.stringify(component)}>{component.name} <strong>{component.version}</strong> · {component.origin}</li>)}</ul>
      </details>}
    </section>;
    })}</div>
  </details>;
}
