import { databaseAdvisories } from "@/lib/database-monitor";
import { railwayPostgresMonitorInterval, railwayPostgresTarget, type RailwayPostgresReport } from "@/lib/railway-postgres-monitor";
import { severityLabels } from "@/lib/security-watch";
import { formatDate } from "./ui";

export function ProjectRailwayPostgres({ report, title = railwayPostgresTarget.name + " · Railway" }: { report: RailwayPostgresReport | null; title?: string }) {
  const image = report?.image.lastSuccess?.value;
  const catalog = report?.advisories.lastSuccess?.value;
  const applies = !!image && image.digest === catalog?.digest;
  const advisories = applies ? databaseAdvisories(catalog.items) : [];
  const stale = report && Date.now() - Date.parse(report.checkedAt) > 2 * railwayPostgresMonitorInterval;
  const complete = report && !stale && report.image.status === "ok" && report.advisories.status === "ok" && applies;
  return <section className="panel project-section" aria-label="PostgreSQL Railway" data-service="railway-postgres">
    <div className="panel-heading"><h3>{title}</h3></div>
    {!report ? <p>Premier relevé GitHub Actions en attente.</p> : <>
      <p>{image ? <><strong>PostgreSQL {image.version}</strong> · Build {image.build}</> : <strong>Version PostgreSQL à confirmer</strong>}</p>
      {image && <p>{report.image.status === "ok" && !stale ? "Image du déploiement actif vérifiée" : "Image du dernier déploiement vérifié"}</p>}
      <small>Dernier contrôle le {formatDate(report.checkedAt)}{stale && " · Relevé périmé"}</small>
      <details className="health-details">
        <summary>{advisories.length ? `${advisories.length} avis PostgreSQL` : complete ? "Aucun avis PostgreSQL applicable trouvé" : "Avis PostgreSQL"}</summary>
        {report.advisories.status !== "ok" && <p>Catalogue PostgreSQL à vérifier.</p>}
        {advisories.length > 0 && <ul>{advisories.map(item => <li key={item.id}>
          <a href={item.url} target="_blank" rel="noreferrer" title={item.title}>{item.id}</a> · {severityLabels[item.severity]}
          {item.fixedIn.length > 0 && ` · Corrigé en ${item.fixedIn.join(", ")}`}
        </li>)}</ul>}
      </details>
      {!complete && <p><small>Vérification partielle.</small></p>}
    </>}
  </section>;
}
