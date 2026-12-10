import { appendFile } from "node:fs/promises";
import { dailySignature } from "../src/lib/daily-signature.ts";

async function main() {
  const { PHASE: phase, SLOT: slot, REVISION: revision, PROJECT: project } = process.env;
  if (!phase || !slot || !revision || !project) throw new Error("Demande de maintenance incomplète.");
  const token = dailySignature(process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY || "", phase, slot, revision, project);
  const url = new URL("/api/maintenance/daily", process.env.VIGIE_URL || "https://vigie-azure.vercel.app");
  const response = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(310_000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ phase, slot, revision, project }) });
  if (!response.ok) throw new Error("Maintenance refusée (" + response.status + ") " + (await response.json()).error);
  if (phase === "prepare") {
    const { proceed, backups, update } = await response.json();
    await appendFile(process.env.GITHUB_OUTPUT, `proceed=${proceed}\nupdate=${update === true}\nbackups=${JSON.stringify(backups)}\n`);
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
