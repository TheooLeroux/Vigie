import { databaseAdvisories } from "@/lib/database-monitor";
import { extensionInventoryKey, supabaseMonitorInterval, type SupabaseReading, type SupabaseReport } from "@/lib/supabase-monitor";
import { severityLabels } from "@/lib/security-watch";
import { formatDate } from "./ui";

const stateLabels = {
  ok: "Vérifié", not_configured: "Accès à configurer", access_denied: "Accès refusé",
  unavailable: "Source indisponible", error: "Contrôle en erreur",
};

function sourceLabel(reading: SupabaseReading<unknown>) {
  return `${stateLabels[reading.status]}${reading.status !== "ok" && reading.lastSuccess ? ` · dernier succès le ${formatDate(reading.lastSuccess.at)}` : ""}`;
}

export function ProjectSupabase({ report, title = "Supabase" }: { report: SupabaseReport | null; title?: string }) {
  const inventory = report?.sql.lastSuccess?.value;
  const build = report?.build.lastSuccess?.value;
  const diagnostics = report?.advisors.lastSuccess?.value;
  const engine = report?.postgres.lastSuccess?.value;
  const extensions = report?.extensions.lastSuccess?.value;
  const engineApplies = !!inventory && inventory.version === engine?.version;
  const extensionsApply = !!inventory && extensionInventoryKey(inventory.extensions) === extensions?.inventory;
  const items = [...(engineApplies ? engine.items : []), ...(extensionsApply ? extensions.items : [])];
  const advisories = databaseAdvisories(items);
  const engineCount = advisories.filter(item => item.component === "PostgreSQL").length;
  const stale = report && Date.now() - Date.parse(report.checkedAt) > 2 * supabaseMonitorInterval;
  const complete = report && !stale && report.sql.status === "ok" && report.build.status === "ok" &&
    report.advisors.status === "ok" && !diagnostics?.partial &&
    report.postgres.status === "ok" && report.extensions.status === "ok" && !extensions?.uncovered.length;
  return <section className="panel project-section" aria-label="Supabase" data-service="supabase">
    <div className="panel-heading"><h3>{title}</h3></div>
    {!report ? <p>Premier relevé GitHub Actions en attente.</p> : <>
      <dl className="project-report-facts">
        <div><dt>Moteur</dt><dd>{inventory ? `PostgreSQL ${inventory.version}` : "Version PostgreSQL à confirmer"}
          {build && <small>Build Supabase {build.version}</small>}</dd></div>
        <div><dt>Connexion</dt><dd>{report.sql.status === "ok" && inventory ? `SQL accessible · ${inventory.elapsedMs} ms` : `SQL · ${sourceLabel(report.sql)}`}
          {build && <small>{build.status === "ACTIVE_HEALTHY" ? "Projet actif selon Supabase" : `État Supabase ${build.status}`}</small>}</dd></div>
        <div><dt>Dernier contrôle</dt><dd><time dateTime={report.checkedAt}>{formatDate(report.checkedAt)}</time>
          {stale && <small>Relevé périmé</small>}</dd></div>
      </dl>
      {(report.build.status !== "ok" || report.advisors.status !== "ok") && <p>API Supabase · Build {sourceLabel(report.build).toLowerCase()} · Diagnostics {sourceLabel(report.advisors).toLowerCase()}</p>}
      {inventory && <details className="health-details">
        <summary>{inventory.extensions.length} extensions installées</summary>
        <ul>{inventory.extensions.map(extension => <li key={extension.name}>{extension.name} {extension.version}</li>)}</ul>
      </details>}
      <details className="health-details">
        <summary>{advisories.length ? `${advisories.length} avis du moteur et des extensions` : complete && !diagnostics?.postgresUpgrade ? "Aucun avis applicable trouvé" : "Avis du moteur et des extensions"}</summary>
        {(engineCount > 0 || diagnostics?.postgresUpgrade) && <p><strong>Mise à jour PostgreSQL à vérifier dans Supabase</strong>{diagnostics?.postgresUpgrade && " · Version signalée par Supabase"}. L’applicabilité de chaque avis du moteur dépend du build fournisseur.</p>}
        {!!extensions?.uncovered.length && <p>Sources à compléter pour {extensions.uncovered.join(", ")}.</p>}
        {report.postgres.status !== "ok" && <p>Catalogue PostgreSQL · {sourceLabel(report.postgres)}</p>}
        {report.extensions.status !== "ok" && <p>Catalogues d’extensions · {sourceLabel(report.extensions)}</p>}
        <ul>{advisories.map(item => {
          const extension = inventory?.extensions.find(entry => entry.name === item.component);
          const offered = extension && item.fixedIn.some(version => extension.availableVersions.includes(version));
          return <li key={item.id}>
            <strong>{item.component}</strong> · <a href={item.url} title={item.title} target="_blank" rel="noreferrer">{item.id}</a> · {severityLabels[item.severity]}
            {item.fixedIn.length > 0 && <> · Corrigé en {item.fixedIn.join(", ")}{extension && !offered && " · Correctif indisponible sur ce build"}</>}
          </li>;
        })}</ul>
      </details>
      <details className="health-details">
        <summary>Configuration Supabase{diagnostics ? ` · ${diagnostics.checks.length} types de signalements` : ""}</summary>
        {diagnostics?.checks.map(check => <p key={check.id}>
          {check.level === "ERROR" ? "Prioritaire" : check.level === "WARN" ? "Avertissement" : "Information"} ·{" "}
          {check.url ? <a href={check.url} target="_blank" rel="noreferrer">{check.title}</a> : check.title} · {check.objects} objet{check.objects === 1 ? "" : "s"}
        </p>)}
        {diagnostics && !diagnostics.checks.length && <p>Aucun problème de configuration signalé.</p>}
      </details>
      {!complete && <p><small>Vérification partielle.</small></p>}
    </>}
  </section>;
}
