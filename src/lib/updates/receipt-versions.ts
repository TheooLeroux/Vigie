import { valid } from "semver";
import type { PreviewRun } from "./preview-targets";

export function receiptVersions(receipt: PreviewRun | undefined, deployments: unknown[][], commit: string) {
  if (
    !receipt ||
    receipt.environment !== "production" ||
    receipt.state !== "ready" ||
    receipt.commit !== commit ||
    !receipt.changes?.length ||
    receipt.changes.length > 250 ||
    deployments.length !== 1
  )
    return;
  const [id, sha, request, digest] = deployments[0];
  if (
    id !== receipt.deploymentId ||
    sha !== commit ||
    request !== receipt.requestId ||
    typeof digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    digest !== receipt.lockDigest
  )
    return;
  const versions: Record<string, string> = Object.create(null);
  for (const { name, to } of receipt.changes) {
    if (
      !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      Object.hasOwn(versions, name) ||
      !valid(to)
    )
      throw new Error("Liste des versions directes invalide dans le reçu.");
    versions[name] = to;
  }
  return Object.fromEntries(Object.entries(versions).sort(([a], [b]) => a.localeCompare(b)));
}
