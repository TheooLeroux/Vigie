import { observationIsFresh } from "@/lib/observation-freshness";
import { formatDate } from "./ui";
import type { ProjectRoutingReport } from "@/lib/production-routing";

const providers = { vercel: "Vercel", railway: "Railway", o2switch: "o2switch", shopify: "Shopify" };

export function ProjectRouting({ report }: { report?: ProjectRoutingReport | null }) {
  if (!report) return null;
  const fresh = observationIsFresh(report.checkedAt, 15 * 60_000);
  const status = report.status === "changed" ? "Destination différente du rattachement" :
    report.status === "confirmed" ? "Destination confirmée" : report.status === "ambiguous" ? "Destination ambiguë" : "Destination à vérifier";
  const availability = report.availability === "available" ? "Site accessible" :
    report.availability === "protected" ? "Accès public protégé" : report.availability === "unavailable" ? "Accès public en échec" : "Disponibilité non vérifiée";
  return <section className="panel project-section">
    <strong>Production publique</strong>
    <p>{report.host} · {fresh ? availability : "Dernier relevé périmé"} · {fresh ? status : "Destination à revérifier"}{report.provider && <> · {providers[report.provider]}</>}</p>
    {report.candidates.length > 0 && <p>{report.candidates.map(item => item.name).join(", ")}</p>}
    {!!report.held?.length && <p>{report.held.length} ancien(s) rattachement(s) écarté(s) du suivi de production.</p>}
    {report.provider === "shopify" && <p>Couverture de sécurité Shopify indisponible.</p>}
    <small>Relevé du {formatDate(report.checkedAt)}</small>
  </section>;
}
