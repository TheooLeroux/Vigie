import { appendFile } from "node:fs/promises";

export type WatchResult = { checked: number; failed: number; known: number; deferred: number; limited?: number };

export async function reportWatchResult(section: string, result: WatchResult, summaryPath = process.env.GITHUB_STEP_SUMMARY) {
  const summary = [
    `### ${section}`,
    "",
    `Contrôles terminés : ${result.checked} · Incidents déjà connus : ${result.known} · Contrôles différés : ${result.deferred}.`,
    `Échecs à signaler : ${result.failed}.`,
    ...(result.limited ? [`Couverture partielle : ${result.limited}.`] : []),
    "",
  ].join("\n");
  console.log(summary);
  if (summaryPath) await appendFile(summaryPath, summary + "\n");
  return result.failed ? 1 : 0;
}
