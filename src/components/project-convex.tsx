import { convexMonitorInterval, type ConvexReport } from "@/lib/convex-monitor";
import { formatDate } from "./ui";

const statusLabels = {
  ok: "Vérifiée",
  not_configured: "Accès à configurer",
  access_denied: "Accès refusé",
  unavailable: "Indisponible",
  error: "Contrôle en erreur",
};

export function ProjectConvex({ report, title = "Convex" }: { report: ConvexReport | null; title?: string }) {
  const last = report?.api.lastSuccess;
  const stale = report && Date.now() - Date.parse(report.checkedAt) > 2 * convexMonitorInterval;
  return <section className="panel project-section" aria-label="Convex" data-service="convex">
    <div className="panel-heading"><h3>{title}</h3></div>
    {!report ? <p>Premier relevé GitHub Actions en attente.</p> : <>
      {last && <p><strong>{last.value.deployment}</strong> · Production · {last.value.functionCount} fonctions référencées</p>}
      {last && <p>Version Convex {last.value.version ?? "à confirmer"} · Build {last.value.build ?? "à confirmer"}</p>}
      <p>{report.api.status === "ok" && last ? `API accessible${stale ? " au dernier contrôle" : ""} · ${last.value.elapsedMs} ms`
        : `API Convex · ${statusLabels[report.api.status]}`}</p>
      <small>Dernier contrôle le {formatDate(report.checkedAt)}{stale && " · Relevé périmé"}
        {report.api.status !== "ok" && last && ` · Dernier succès le ${formatDate(last.at)}`}</small>
      <p><small>Avis de sécurité du service managé · couverture indisponible</small></p>
    </>}
  </section>;
}
