import { observationIsFresh, wordpressObservationLifetime } from "@/lib/observation-freshness";
import { controlInterval } from "@/lib/automatic-control-state";
import { coverageLabels } from "@/lib/project-security";
import type { WordPressWatchProject } from "@/lib/wordpress-watch";
import { formatDate } from "./ui";

const inventoryLabels = {
  fresh: "récent", partial: "partiel", stale: "en retard", unverified: "en attente",
  error: "en erreur", missing: "installation introuvable",
};
const availabilityLabels = {
  available: "accessible", protected: "accès protégé", unavailable: "indisponible", unknown: "indéterminé",
};

export function WordPressWatchSummary({ report, at = Date.now() }: { report: WordPressWatchProject; at?: number }) {
  const { publicSite, sites } = report;
  return <div className="wp-watch-summary">
    <p><strong>Site public du projet</strong> · {publicSite
      ? <>{publicSite.host} · {availabilityLabels[publicSite.availability]} · {formatDate(publicSite.checkedAt)}
        {!observationIsFresh(publicSite.checkedAt, 10 * 60_000, at) && " · contrôle en retard"}</>
      : "contrôle en attente"}</p>
    {sites.map(site => {
      const late = !observationIsFresh(site.inventoryAt, wordpressObservationLifetime, at);
      return <div key={site.id}>
        <strong>{site.name}</strong>
        <p>Inventaire {inventoryLabels[late && site.inventoryStatus === "fresh" ? "stale" : site.inventoryStatus]}
          {site.version && ` · WordPress ${site.version}`}{site.php && ` · PHP ${site.php}`}
          {site.plugins !== null && ` · ${site.plugins} extension(s)`}{site.themes !== null && ` · ${site.themes} thème(s)`}
          {site.inventoryAt && ` · ${formatDate(site.inventoryAt)}`}</p>
        <p>Avis de sécurité · {coverageLabels[site.securityStatus]}{site.securityAt && ` · ${formatDate(site.securityAt)}`}
          {site.securityAt && ["covered", "partial"].includes(site.securityStatus) &&
            !observationIsFresh(site.securityAt, controlInterval, at) && " · relevé en retard"}</p>
      </div>;
    })}
  </div>;
}
