import { neonMonitorInterval, type NeonReport } from "@/lib/neon-monitor";
import { severityLabels } from "@/lib/security-watch";
import { databaseAdvisories, extensionInventoryKey, type DatabaseReading } from "@/lib/database-monitor";
import { formatDate } from "./ui";

const statusLabels = {
  ok: "Vérifié", not_configured: "Accès à configurer", access_denied: "Accès refusé",
  unavailable: "Indisponible", error: "Contrôle en erreur",
};

function sourceLabel(reading: DatabaseReading<unknown>) {
  const last = reading.lastSuccess;
  return statusLabels[reading.status] + (last ? ` · dernier succès le ${formatDate(last.at)}` : "");
}

export function ProjectNeon({ report, title = "Neon" }: { report: NeonReport | null; title?: string }) {
  const inventory = report?.sql.lastSuccess?.value;
  const engine = report?.postgres.lastSuccess?.value;
  const extensions = report?.extensions.lastSuccess?.value;
  const engineApplies = !!inventory && inventory.version === engine?.version;
  const extensionsApply = !!inventory && extensionInventoryKey(inventory.extensions) === extensions?.inventory;
  const advisories = databaseAdvisories([...(engineApplies ? engine.items : []), ...(extensionsApply ? extensions.items : [])]);
  const stale = report && Date.now() - Date.parse(report.checkedAt) > 2 * neonMonitorInterval;
  const complete = report && !stale && report.sql.status === "ok" && !!inventory?.build &&
    report.postgres.status === "ok" && engineApplies && report.extensions.status === "ok" &&
    extensionsApply && !extensions.uncovered.length;
  return <section className="panel project-section" aria-label="Neon" data-service="neon">
    <div className="panel-heading"><h3>{title}</h3></div>
    {!report ? <p>Premier relevé GitHub Actions en attente.</p> : <>
      <p>{inventory ? <strong>PostgreSQL {inventory.version}</strong> : <strong>Version PostgreSQL à confirmer</strong>}
        {inventory && (inventory.build ? ` · Build Neon ${inventory.build}` : " · Build Neon à confirmer")}</p>
      <p>{report.sql.status === "ok" && inventory
        ? `${stale ? "SQL accessible au dernier contrôle" : "SQL accessible"} · ${inventory.elapsedMs} ms`
        : `SQL · ${sourceLabel(report.sql)}`}</p>
      <small>Dernier contrôle le {formatDate(report.checkedAt)}{stale && " · Relevé périmé"}</small>
      {inventory && <details className="health-details">
        <summary>{inventory.extensions.length} extensions installées</summary>
        <ul>{inventory.extensions.map(extension => <li key={extension.name}>{extension.name} {extension.version}</li>)}</ul>
      </details>}
      <details className="health-details">
        <summary>{advisories.length ? `${advisories.length} avis du moteur et des extensions` : complete ? "Aucun avis applicable trouvé" : "Avis du moteur et des extensions"}</summary>
        {extensionsApply && !!extensions.uncovered.length && <p>Sources à compléter pour {extensions.uncovered.join(", ")}.</p>}
        {report.postgres.status !== "ok" && <p>Catalogue PostgreSQL · {sourceLabel(report.postgres)}</p>}
        {report.extensions.status !== "ok" && <p>Catalogues d’extensions · {sourceLabel(report.extensions)}</p>}
        {advisories.length > 0 && <ul>{advisories.map(item => <li key={item.id}>
          <strong>{item.component}</strong> · <a href={item.url} title={item.title} target="_blank" rel="noreferrer">{item.id}</a> · {severityLabels[item.severity]}
          {item.fixedIn.length > 0 && ` · Corrigé en ${item.fixedIn.join(", ")}`}
        </li>)}</ul>}
      </details>
      {!complete && <p><small>Vérification partielle.</small></p>}
    </>}
  </section>;
}
