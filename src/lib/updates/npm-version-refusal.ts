import { satisfies } from "semver";

type Rule =
  | { kind: "version"; name: string; version: string }
  | { kind: "peer"; name: string; consumer: string; consumerVersion: string; range: string };
export type FailureEvidence = Rule & { reason: string; source: string; at: number; attemptedVersion?: string };

export function refusedVersion(history: FailureEvidence[], name: string, version: string) {
  return history.find(
    (e) => e.name === name && (e.kind === "version" ? e.version === version : !satisfies(version, e.range))
  );
}
