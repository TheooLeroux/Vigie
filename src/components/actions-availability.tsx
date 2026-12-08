import type { PilotAvailability } from "@/lib/availability-pilot";
import { observationIsFresh } from "@/lib/observation-freshness";
import { formatDate } from "./ui";

const states: Record<PilotAvailability["state"], string> = {
  available: "site accessible",
  unavailable: "réponse HTTP en échec",
  protected: "accès protégé",
  "rate-limited": "requêtes limitées",
  "unexpected-page": "page inattendue",
  "unexpected-redirect": "redirection inattendue",
  "network-error": "connexion impossible depuis GitHub",
};

export function ActionsAvailability({ report }: { report: PilotAvailability }) {
  const late = !observationIsFresh(report.checkedAt, 15 * 60_000);
  return <p>Relevé GitHub Actions · {states[report.state]}{report.status && ` · HTTP ${report.status}`}
    {report.titleMatches && " · titre confirmé"} · {formatDate(report.checkedAt)}{late && " · relevé en retard"}</p>;
}
