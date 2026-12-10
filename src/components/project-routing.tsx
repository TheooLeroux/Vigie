import { observationIsFresh } from "@/lib/observation-freshness";
import { formatDate } from "./ui";
import type { ProjectRoutingReport } from "@/lib/production-routing";

import { productionProviderLabels } from "@/lib/production-observation";
import { Globe2 } from "lucide-react";

export function ProjectRouting({ report }: { report?: ProjectRoutingReport | null }) {
  if (!report) return null;
  const fresh = observationIsFresh(report.checkedAt, 15 * 60_000);
  const status = report.status === "changed" ? "Destination différente du rattachement" :
    report.status === "confirmed" ? "Destination confirmée" : report.status === "ambiguous" ? "Destination ambiguë" : "Destination à vérifier";
  const availability = report.availability === "available" ? "Site accessible" :
    report.availability === "protected" ? "Accès public protégé" : report.availability === "unavailable" ? "Accès public en échec" : "Disponibilité non vérifiée";
  return <section className="production-routing">
    <div className="production-heading">
      <Globe2 className="production-symbol" size={22} aria-hidden="true" />
      <div><h2>Production publique</h2><strong>{report.host}</strong></div>
      <span className={`badge ${fresh && report.status === "confirmed" ? "sage" : "warning"}`}>{fresh ? status : "Destination à revérifier"}</span>
    </div>
    <div className="production-metadata">
      {report.provider && <span>{productionProviderLabels[report.provider]}</span>}
      {report.candidates.length > 0 && <span>{report.candidates.map(item => item.name).join(", ")}</span>}
      <span>{fresh ? availability : "Dernier relevé périmé"}</span>
      <time dateTime={report.checkedAt}>Relevé du {formatDate(report.checkedAt)}</time>
    </div>
    {!!report.held?.length && <p>{report.held.length} ancien(s) rattachement(s) écarté(s) du suivi de production.</p>}
    {report.provider === "shopify" && <p>Couverture de sécurité Shopify indisponible.</p>}
  </section>;
}
