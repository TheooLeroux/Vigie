import { createHmac } from "node:crypto";

export function dailySignature(key: string, phase: string, slot: string, revision: string, project: string) {
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("Clé de maintenance indisponible.");
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["vigie:daily-maintenance:v1", phase, slot, revision, project])).digest("hex");
}
