import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { satisfies, valid, validRange } from "semver";
import { z } from "zod";
import { hash, versions, type Files } from "./npm-proposal";
import type { PeerConflict } from "./process";

import type { FailureEvidence } from "./npm-version-refusal";
export { refusedVersion, type FailureEvidence } from "./npm-version-refusal";
export const memoryLifetime = 30 * 24 * 60 * 60 * 1000;

export function failureScope(
  target: string,
  commit: string,
  root: string,
  deployments: unknown[][],
  node: string,
  platform: string
) {
  return hash(JSON.stringify([target, commit, root, deployments, node, platform]));
}

export function peerEvidence(p: PeerConflict, source: string, at: number, attemptedVersion?: string): FailureEvidence {
  return {
    kind: "peer",
    name: p.peer,
    consumer: p.consumer,
    consumerVersion: p.version,
    range: p.range,
    reason: p.consumer + "@" + p.version + " exige " + p.peer + " " + p.range,
    source,
    at,
    attemptedVersion,
  };
}

// A passing reference can identify a single upgrade only if all other locked packages are identical.
export function isolatedUpgrade(reference: Files, candidate: Files) {
  const prev = versions(reference),
    next = versions(candidate);
  const changed = Object.keys(next).filter((n) => next[n] !== prev[n]);
  if (changed.length !== 1 || !isDeepStrictEqual(Object.keys(prev), Object.keys(next))) return;
  const name = changed[0],
    location = "node_modules/" + name;
  function withoutCandidateRange(value: Record<string, any>) {
    const copy = structuredClone(value);
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      if (copy[section] && Object.hasOwn(copy[section], name)) copy[section][name] = "<candidate>";
    }
    return copy;
  }
  if (
    !isDeepStrictEqual(
      withoutCandidateRange(JSON.parse(reference.manifest)),
      withoutCandidateRange(JSON.parse(candidate.manifest))
    )
  )
    return;
  const a = JSON.parse(reference.lock).packages,
    b = JSON.parse(candidate.lock).packages;
  if (!isDeepStrictEqual(withoutCandidateRange(a[""]), withoutCandidateRange(b[""]))) return;
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (path && path !== location && !isDeepStrictEqual(a[path], b[path])) return;
  }
  return { name, version: next[name] };
}

export class FailureMemory {
  private db: DatabaseSync;
  constructor(
    path: string,
    private scope: string
  ) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS npm_failures(scope TEXT, rule TEXT, observed INTEGER NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(scope,rule))"
    );
  }
  save(entries: FailureEvidence[], now = Date.now()) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM npm_failures WHERE observed<=?").run(now - memoryLifetime);
      const put = this.db.prepare(
        "INSERT INTO npm_failures VALUES (?,?,?,?) ON CONFLICT(scope,rule) DO UPDATE SET observed=excluded.observed,evidence=excluded.evidence WHERE excluded.observed>npm_failures.observed"
      );
      for (const entry of entries) {
        if (!Number.isSafeInteger(entry.at) || entry.at <= now - memoryLifetime || entry.at > now) continue;
        const key =
          entry.kind === "version"
            ? [entry.name, entry.version]
            : [entry.name, entry.consumer, entry.consumerVersion, entry.range];
        put.run(this.scope, JSON.stringify(key), entry.at, JSON.stringify(entry));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  active(now = Date.now()): FailureEvidence[] {
    return this.db
      .prepare("SELECT evidence FROM npm_failures WHERE scope=? AND observed>? AND observed<=? ORDER BY rule")
      .all(this.scope, now - memoryLifetime, now)
      .map((row) => JSON.parse(String(row.evidence)));
  }
  close() {
    this.db.close();
  }
}

const logSchema = z.object({
  target: z.string(),
  commit: z.string(),
  deploymentId: z.string(),
  lockDigest: z.string(),
  selected: z.array(z.object({ time: z.number().int(), line: z.string().max(2048) })).max(20000),
});
export function readBuildFailures(
  raw: unknown,
  target: string,
  commit: string,
  deployment: unknown[],
  direct: Record<string, string>
) {
  const log = logSchema.parse(raw);
  if (
    log.target !== target ||
    log.commit !== commit ||
    log.deploymentId !== deployment[0] ||
    commit !== deployment[1] ||
    !/^[a-f0-9]{64}$/.test(log.lockDigest) ||
    log.lockDigest !== deployment[3]
  )
    throw new Error("Les diagnostics ne correspondent pas au déploiement et au verrou du reçu.");
  const entries: FailureEvidence[] = [];
  let diagnostic = "",
    baseline = false,
    lock = false,
    ok = false;
  const source = "Build " + log.deploymentId;
  for (const { time, line } of log.selected) {
    if (line.startsWith("VIGIE_NPM_LOCK ")) {
      if (lock || line !== "VIGIE_NPM_LOCK " + log.lockDigest)
        throw new Error("Plusieurs verrous ou verrou inattendu dans le journal.");
      lock = true;
    }
    if (lock && line === "VIGIE_NPM_OK") ok = true;
    const peer = /^Vigie conflit confirmé (\S+) (\S+) (\S+) (.+)$/.exec(line);
    if (
      peer &&
      Object.hasOwn(direct, peer[3]) &&
      valid(peer[2]) &&
      validRange(peer[4]) &&
      satisfies(direct[peer[3]], peer[4])
    )
      entries.push(peerEvidence({ consumer: peer[1], version: peer[2], peer: peer[3], range: peer[4] }, source, time));
    if (/^[\w./@() -]+\.tsx?\(\d+,\d+\): error TS\d+:/.test(line)) diagnostic = line.slice(0, 240);
    if (line === "Vigie TypeScript du verrou initial confirmé") baseline = true;
    const failed = /^Vigie essai isolé refusé (\S+) (\S+)$/.exec(line);
    if (
      failed &&
      baseline &&
      diagnostic &&
      Object.hasOwn(direct, failed[1]) &&
      direct[failed[1]] !== failed[2] &&
      valid(failed[2])
    )
      entries.push({ kind: "version", name: failed[1], version: failed[2], reason: diagnostic, source, at: time });
  }
  if (!ok) throw new Error("Le journal ne confirme pas le verrou final qualifié.");
  return entries;
}
