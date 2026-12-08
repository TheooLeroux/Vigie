import { readCatalogReports } from "./hosting-storage";
import type { PublicAdvisory } from "./security-watch";

export const publicAdvisoryFeedKey = "security-watch:public-advisories:1";
export type Feed = { items: PublicAdvisory[]; checkedAt: string; through?: string };

export async function publicAdvisoriesForDashboard() {
  const reports = await readCatalogReports<Feed>([publicAdvisoryFeedKey]);
  return reports.get(publicAdvisoryFeedKey) ?? null;
}
