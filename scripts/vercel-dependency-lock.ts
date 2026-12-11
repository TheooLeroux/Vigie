import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { npmPeerConflicts, type PeerConflict } from "../src/lib/updates/process";

type NpmSource = { resolved?: string; link?: boolean; inBundle?: boolean; integrity?: string };

function bundledInVerifiedTarball(path: string, packages: Record<string, NpmSource>) {
  while (path.includes("/node_modules/")) {
    path = path.slice(0, path.lastIndexOf("/node_modules/"));
    const owner = packages[path];
    if (!owner || owner.link) return false;
    // The outer loop verifies the registry origin of every resolved entry.
    if (owner.resolved) return /^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/.test(owner.integrity ?? "");
    if (owner.inBundle !== true) return false;
  }
  return false;
}

export function checkHostedLockSources(packages: Record<string, NpmSource>) {
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    const name = path.split("node_modules/").at(-1) ?? "";
    const label = /^(@[\w.-]+\/)?[\w.-]+$/.test(name) ? name : "paquet inconnu";
    if (!entry.link) {
      if (entry.resolved && URL.canParse(entry.resolved)) {
        const url = new URL(entry.resolved);
        if (url.origin === "https://registry.npmjs.org" && !url.username && !url.password) continue;
      } else if (entry.inBundle === true && !entry.resolved && bundledInVerifiedTarball(path, packages)) continue;
    }
    const reason = entry.link ? "lien local" : entry.resolved ? "origine non admise" : "origine absente";
    throw new Error(`Source npm à qualifier pour ${label} (${reason}).`);
  }
}

export const strict = [
  "--strict-peer-deps",
  "--legacy-peer-deps=false",
  "--force=false",
  "--engine-strict",
  "--include=dev",
  "--include=optional",
  "--include=peer",
  "--no-fund",
];
export function npm(args: string[], cwd = process.cwd(), env = process.env) {
  execFileSync("npm", args, { stdio: "inherit", timeout: 300_000, cwd, env });
}

function capture(args: string[]) {
  const result = spawnSync("npm", args, { encoding: "utf8", timeout: 300_000, maxBuffer: 16_000_000 });
  if (result.error || result.signal || result.status === null) throw result.error || new Error("npm interrompu.");
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// Check only a reproducible dependency error in the original manifest and lock.
export function originalNpmProblem(file: string, manifest: string, lock: string) {
  writeFileSync("package.json", manifest);
  writeFileSync(file, lock);
  const original = capture(["ci", "--ignore-scripts", "--no-audit", ...strict]);
  if (original.status !== 0) {
    const peer = npmPeerConflicts(original.stderr)[0];
    if (!peer) console.log("VIGIE_BASELINE installation unknown");
    if (peer) return "Le verrou d’origine échoue à l’installation stricte. " + peer.consumer + "@" + peer.version + " requiert " + peer.peer + " " + peer.range + ".";
    return;
  }
  try { verifyInstalledTree(); console.log("VIGIE_BASELINE installation passed"); } catch (error) {
    const invalid = /^Arbre npm installé invalide : invalid ((?:@[\w.-]+\/)?[\w.-]+)/.exec(error instanceof Error ? error.message : "");
    if (invalid) return "Le verrou d’origine installe une version incompatible de " + invalid[1] + ".";
  }
}

export function verifyInstalledTree() {
  const result = capture(["ls", "--all", "--json"]);
  if (!result.status) return;
  let problems: unknown;
  try { problems = JSON.parse(result.stdout).problems; } catch { /* npm did not return a tree */ }
  const labels = Array.isArray(problems) ? problems.flatMap(problem => {
    const match = typeof problem === "string" && /^(invalid|missing|extraneous): ((?:@[\w.-]+\/)?[\w.-]+)(?=@|,|\s|$)/.exec(problem);
    return match ? [match[1] + " " + match[2]] : [];
  }) : [];
  throw new Error("Arbre npm installé invalide" + (labels.length ? " : " + [...new Set(labels)].slice(0, 8).join(", ") : "") + ".");
}

export type Counts = { critical: number; high: number; moderate: number; low: number; info: number };
const severities = ["critical", "high", "moderate", "low", "info"] as const;
export type Finding = { nodes: string[]; via: (string | { source?: number; dependency: string; range: string; severity: string })[] };
export function audit(args: string[]) {
  const result = capture(["audit", ...args, "--json", "--include=dev"]);
  if (result.status > 1) throw new Error("Échec du contrôle npm audit.");
  const report = JSON.parse(result.stdout);
  const counts: Counts = report.metadata?.vulnerabilities;
  if (report.error || !counts || severities.some((k) => !Number.isSafeInteger(counts[k]) || counts[k] < 0))
    throw new Error("Rapport npm audit incomplet.");
  if (!report.vulnerabilities || typeof report.vulnerabilities !== "object") throw new Error("Détail npm audit absent.");
  return { counts, findings: report.vulnerabilities as Record<string, Finding> };
}

type Entry = { version?: string; integrity?: string; resolved?: string };
export function changedEntries(before: Record<string, Entry>, after: Record<string, Entry>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) =>
      key &&
      (!before[key] ||
        !after[key] ||
        before[key].version !== after[key].version ||
        before[key].integrity !== after[key].integrity ||
        before[key].resolved !== after[key].resolved),
  ).length;
}
type Candidate = { strategy: string; lock: string; counts: Counts; changes: number };
export function compareLocks(a: Pick<Candidate, "counts" | "changes">, b: Pick<Candidate, "counts" | "changes">) {
  for (const severity of severities)
    if (a.counts[severity] !== b.counts[severity]) return a.counts[severity] - b.counts[severity];
  return a.changes - b.changes;
}

function noNewFindings(baseline: ReturnType<typeof audit>, candidate: ReturnType<typeof audit>) {
  const ids = (findings: Record<string, Finding>) => new Set(Object.values(findings).flatMap(f =>
    f.via.flatMap(v => typeof v === "string" ? [] : [JSON.stringify([v.dependency, v.range, v.severity, v.source])])));
  const originalIds = ids(baseline.findings);
  return severities.every(s => candidate.counts[s] <= baseline.counts[s]) && [...ids(candidate.findings)].every(id => originalIds.has(id));
}

export function verifyRecoveryAudit(file: string, originalManifest: string, originalLock: string) {
  const manifest = readFileSync("package.json", "utf8"), lock = readFileSync(file, "utf8");
  const candidate = audit(["--package-lock-only"]);
  try {
    writeFileSync("package.json", originalManifest);
    writeFileSync(file, originalLock);
    if (!noNewFindings(audit(["--package-lock-only"]), candidate))
      throw new Error("Nouvelle alerte npm sur la combinaison de reprise.");
  } finally {
    writeFileSync("package.json", manifest);
    writeFileSync(file, lock);
  }
}

// npm can preserve a stale transitive placement across both install and update.
// Rebuild only as a last resort and compare advisory identities with production.
export function freshLock(file: string, originalManifest: string, originalLock: string, versions: Record<string, string>, peers: Record<string, string> = {}) {
  const candidateManifest = readFileSync("package.json", "utf8");
  const previousLock = readFileSync(file, "utf8");
  try {
    writeFileSync("package.json", originalManifest);
    writeFileSync(file, originalLock);
    const baseline = audit(["--package-lock-only"]);
    const requested = JSON.parse(candidateManifest);
    const hinted = Object.keys(peers).length > 0;
    writeFileSync("package.json", hinted ? JSON.stringify({ ...requested, dependencies: { ...requested.dependencies, ...peers } }) : candidateManifest);
    unlinkSync(file);
    const result = capture(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", ...strict]);
    if (result.status !== 0) return;
    if (hinted) {
      // Remove the temporary root hints and let strict npm reify the actual manifest.
      // No override or new dependency is added to the published source.
      writeFileSync("package.json", candidateManifest);
      const clean = capture(["install", "--package-lock-only", "--ignore-scripts", "--no-audit", ...strict]);
      if (clean.status !== 0) return;
    }
    const lock = readFileSync(file, "utf8");
    const packages = JSON.parse(lock).packages;
    checkHostedLockSources(packages);
    if (hinted && Object.keys(peers).some(name => packages[""].dependencies?.[name] || packages["node_modules/" + name]?.version !== peers[name])) return;
    if (Object.entries(versions).some(([name, version]) => packages["node_modules/" + name]?.version !== version)) return;
    const candidate = audit(["--package-lock-only"]);
    if (!noNewFindings(baseline, candidate)) return;
    return lock;
  } finally {
    writeFileSync("package.json", candidateManifest);
    writeFileSync(file, previousLock);
  }
}

export function selectLock(file: string, original: string, versions: Record<string, string>) {
  const before = JSON.parse(original).packages;
  const candidates: Candidate[] = [];
  const conflicts: PeerConflict[][] = [];
  for (const strategy of ["install", "update"]) {
    writeFileSync(file, original);
    const result = capture([strategy, "--package-lock-only", "--ignore-scripts", "--no-audit", ...strict]);
    if (result.status !== 0) {
      const peers = npmPeerConflicts(result.stderr);
      if (!peers.length)
        throw new Error(
          "Échec de résolution npm (" +
            (result.stderr.match(/npm error code ([A-Z0-9_]+)/)?.[1] || result.status) +
            ").",
        );
      conflicts.push(peers);
      continue;
    }
    const record = (label: string) => {
      const lock = readFileSync(file, "utf8"),
        packages = JSON.parse(lock).packages;
      for (const [name, version] of Object.entries(versions)) {
        if (packages["node_modules/" + name]?.version !== version)
          throw new Error("Version directe inattendue pour " + name);
      }
      const { counts } = audit([]),
        changes = changedEntries(before, packages);
      console.log("Vigie verrou", label, JSON.stringify(counts), "entrées modifiées", changes);
      candidates.push({ strategy: label, counts, changes, lock });
      return counts;
    };
    const counts = record(strategy);
    if (strategy === "install" && severities.some((k) => counts[k])) {
      const fix = capture(["audit", "fix", "--package-lock-only", "--ignore-scripts", ...strict, "--json"]);
      const report = JSON.parse(fix.stdout || "{}");
      if (fix.status <= 1 && !report.error && report.audit?.metadata?.vulnerabilities) record("install + audit fix");
    }
  }
  if (!candidates.length) {
    // Learn only ranges on which both lock strategies agree.
    const shared = conflicts[0].filter((c) =>
      conflicts.every((group) => group.some((p) => p.peer === c.peer && p.range === c.range)),
    );
    return { conflicts: shared };
  }
  const ranked = candidates.sort(compareLocks);
  const winner = ranked[0];
  console.log(
    "Vigie verrou retenu",
    winner.strategy,
    JSON.stringify(winner.counts),
    "entrées modifiées",
    winner.changes,
  );
  writeFileSync(file, winner.lock);
  return { winner, alternatives: ranked.slice(1).filter((c, i) => ranked.findIndex(v => v.lock === c.lock) === i + 1) };
}
