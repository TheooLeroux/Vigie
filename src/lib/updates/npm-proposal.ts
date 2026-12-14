import { hash } from "./npm-hash";
export { hash } from "./npm-hash";
import { DatabaseSync } from "node:sqlite";
import { compare, valid } from "semver";
import { npmGraph } from "./remediation";
import type { ScopedOverride } from "./npm-scoped-override";

export type Files = { manifest: string; lock: string };
export type Alert = { id: string; name: string; severity: string; usage: "production" | "development"; affectedVersions?: string[] };
export type Attempt = { step: string; result: string; ms: number; reused: boolean; suspects?: string[] };
export const fingerprint = (files: Files) => hash(JSON.stringify([files.manifest, files.lock]));
export type Request = Record<string, string> | "security" | "update" | [string] | [string, ScopedOverride];

export function lockChanges(previous: Files, next: Files) {
  const before = JSON.parse(previous.lock).packages,
    after = JSON.parse(next.lock).packages;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap((path) => {
    if (!path || before[path]?.version === after[path]?.version) return [];
    return [
      { path, before: before[path]?.version as string | undefined, after: after[path]?.version as string | undefined },
    ];
  });
}

export function versions(files: Files): Record<string, string> {
  const manifest = JSON.parse(files.manifest),
    packages = JSON.parse(files.lock).packages;
  return Object.fromEntries(
    Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies })
      .sort()
      .map((name) => {
        const version = packages["node_modules/" + name]?.version;
        if (!valid(version)) throw new Error("Version directe introuvable pour " + name);
        return [name, version];
      })
  );
}

export class CandidateRefused extends Error {
  constructor(message: string, readonly suspects: string[] = []) { super(message); }
}

const levels = ["critical", "high", "unknown", "moderate", "low", "info"];
const severity = (a: Alert) => levels.indexOf(a.severity);
function covers(baseline: Alert, candidate: Alert) {
  return (
    baseline.id === candidate.id &&
    baseline.name === candidate.name &&
    severity(baseline) <= severity(candidate) &&
    (baseline.usage === "production" || candidate.usage === "development")
  );
}
export function improves(best: Files, before: Alert[], next: Files, after: Alert[], baseline = before, initial = best) {
  if (after.some((alert) => !baseline.some((original) => covers(original, alert)))) return false;
  const floor = versions(initial), proposed = versions(next);
  if (Object.keys(floor).length !== Object.keys(proposed).length ||
      Object.keys(floor).some(name => !Object.hasOwn(proposed, name) || compare(proposed[name], floor[name]) < 0)) return false;
  const packages = JSON.parse(next.lock).packages;
  if (Object.keys(proposed).some(name => proposed[name] !== floor[name] && packages["node_modules/" + name]?.deprecated)) return false;
  for (const level of levels)
    for (const exposure of ["production", "development"]) {
      const count = (items: Alert[]) => items.filter((a) => a.severity === level && a.usage === exposure).length;
      const difference = count(after) - count(before);
      if (difference) return difference < 0;
    }
  const previous = versions(best);
  const changes = Object.keys(previous).map((name) => compare(proposed[name], previous[name]));
  if (changes.some((delta) => delta < 0)) return false;
  if (changes.some((delta) => delta > 0)) return true;
  const indirect = lockChanges(best, next);
  return (
    indirect.length > 0 &&
    indirect.every((c) => c.before && c.after && valid(c.before) && valid(c.after) && compare(c.after, c.before) > 0)
  );
}

type Proof = { files?: Files; refusal?: string; suspects?: string[] };
type AttemptOutcome = { accepted: boolean; suspects?: string[]; resolutionFailed?: boolean };
export class ProposalJournal {
  private db: DatabaseSync;
  constructor(
    path: string,
    private context: string
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=10000; CREATE TABLE IF NOT EXISTS proposals(context TEXT, task TEXT, proof TEXT NOT NULL, recorded INTEGER NOT NULL, PRIMARY KEY(context,task))"
    );
    this.db.prepare("DELETE FROM proposals WHERE recorded<=?").run(Date.now() - 86_400_000);
  }
  read(task: string): Proof | undefined {
    const row = this.db
      .prepare("SELECT proof FROM proposals WHERE context=? AND task=? AND recorded>?")
      .get(this.context, task, Date.now() - 86_400_000);
    return row && JSON.parse(String(row.proof));
  }
  validated(): Files[] {
    const rows = this.db
      .prepare(
        "SELECT proof FROM proposals WHERE context=? AND task LIKE 'build:%' AND recorded>? ORDER BY recorded,task"
      )
      .all(this.context, Date.now() - 86_400_000);
    return rows.flatMap((row) => (JSON.parse(String(row.proof)) as Proof).files || []);
  }
  save(task: string, proof: Proof) {
    this.db
      .prepare("INSERT OR REPLACE INTO proposals VALUES(?,?,?,?)")
      .run(this.context, task, JSON.stringify(proof), Date.now());
  }
  close() {
    this.db.close();
  }
}

type Actions = {
  audit(files: Files): Promise<Alert[]>;
  resolve(base: Files, changes: Request): Promise<Files>;
  validate(files: Files, reference?: Files): Promise<void>;
  targets(files: Files): Promise<Record<string, string>>;
  alternatives(name: string, current: string): Promise<string[]>;
  scopedCandidates?(files: Files, name: string, alerts: Alert[]): Promise<[string, ScopedOverride][]>;
};
export async function propose(
  initial: Files,
  journal: ProposalJournal,
  actions: Actions,
  budget: { attempts: number; until: number; observation?: string }
) {
  const started = Date.now(),
    baseline = await actions.audit(initial);
  const timings = { securityMs: Date.now() - started, resolutionMs: 0, validationMs: 0, catalogMs: 0 };
  async function timed<T>(key: keyof typeof timings, work: () => Promise<T>) {
    const at = Date.now();
    try {
      return await work();
    } finally {
      timings[key] += Date.now() - at;
    }
  }
  let best = initial,
    alerts = baseline,
    attempts = 0,
    limited = false,
    reusedBuilds = 0;
  const events: Attempt[] = [],
    auditCache = new Map([[fingerprint(initial), baseline]]);
  const audit = async (files: Files) => {
    const key = fingerprint(files);
    if (!auditCache.has(key)) auditCache.set(key, await timed("securityMs", () => actions.audit(files)));
    return auditCache.get(key)!;
  };
  for (const files of journal.validated()) {
    const checked = await audit(files);
    if (improves(best, alerts, files, checked, baseline, initial)) {
      best = files;
      alerts = checked;
      reusedBuilds++;
    }
  }
  const available = () => Date.now() < budget.until && attempts < budget.attempts;
  async function attempt(changes: Request): Promise<AttemptOutcome> {
    const step =
      changes === "security"
        ? "npm audit fix"
        : changes === "update"
          ? "npm update"
          : Array.isArray(changes)
            ? changes[1] ? `Override ${changes[1].parents.join(", ")} → ${changes[0]}@${changes[1].to}` : "npm update " + changes[0]
            : Object.entries(changes)
                .map(([k, v]) => k + "@" + v)
                .join(", ");
    const start = Date.now(),
      task = "resolve:" + hash(JSON.stringify([budget.observation, fingerprint(best), changes, baseline]));
    let reused = false;
    let resolved = false;
    function record(result: string, suspects?: string[]) {
      events.push({ step, result, reused, ms: Date.now() - start, ...(suspects?.length ? { suspects } : {}) });
    }
    try {
      // Reuse resolution for this observation only. A fresh harvest reopens the registry search.
      const known = journal.read(task);
      reused = !!known;
      if (known?.refusal) {
        reused = true;
        throw new CandidateRefused(known.refusal, known.suspects);
      }
      if (!available()) {
        limited = true;
        return { accepted: false };
      }
      let files = known?.files;
      if (!files) {
        attempts++;
        try {
          files = await timed("resolutionMs", () => actions.resolve(best, changes));
        } catch (error) {
          if (error instanceof CandidateRefused) journal.save(task, { refusal: error.message, suspects: error.suspects });
          throw error;
        }
        journal.save(task, { files });
      }
      resolved = true;
      const key = "build:" + fingerprint(files),
        proof = journal.read(key);
      if (proof?.refusal) {
        reused = true;
        throw new CandidateRefused(proof.refusal, proof.suspects);
      }
      const checked = await audit(files);
      if (Array.isArray(changes) && changes[1]) {
        const [name, rule] = changes;
        const corrected = alerts.some(a => a.name === name && a.affectedVersions?.includes(rule.from) &&
          !checked.some(b => b.name === name && b.id === a.id && (!b.affectedVersions || b.affectedVersions.includes(rule.from))));
        if (!corrected) {
          record("La version visée reste signalée par l’audit");
          return { accepted: false };
        }
      }
      const riskLimit = Array.isArray(changes) && changes[1] ? alerts : baseline;
      if (!improves(best, alerts, files, checked, riskLimit, initial)) {
        record("Aucun gain supplémentaire à risque égal ou moindre");
        return { accepted: false };
      }
      if (!proof?.files) {
        if (known?.files) attempts++;
        const candidate = files;
        try {
          await timed("validationMs", () => actions.validate(candidate, best));
        } catch (error) {
          if (error instanceof CandidateRefused) journal.save(key, { refusal: error.message, suspects: error.suspects });
          throw error;
        }
        journal.save(key, { files });
      } else {
        reused = true;
        reusedBuilds++;
      }
      best = files;
      alerts = checked;
      record("Validée");
      return { accepted: true };
    } catch (error) {
      if (error instanceof CandidateRefused) {
        record(error.message, error.suspects);
        return { accepted: false, suspects: error.suspects, resolutionFailed: !resolved };
      }
      record("À reprendre · " + (error instanceof Error ? error.message : "erreur inconnue"));
      return { accepted: false };
    }
  }
  if (alerts.length) await attempt("security");
  const direct = versions(best);
  const outstanding = [...alerts].sort((a, b) => severity(a) - severity(b));
  for (const name of new Set(outstanding.map((a) => a.name))) {
    if (!available()) {
      limited = true;
      break;
    }
    if (!Object.hasOwn(direct, name) && alerts.some((a) => a.name === name)) await attempt([name]);
  }
  if (available()) await attempt("update");
  const current = versions(best);
  let targets: Record<string, string> = {};
  if (available()) {
    try {
      targets = await timed("catalogMs", () => actions.targets(best));
    } catch (error) {
      events.push({ step: "Résolution coordonnée", result: String(error), ms: 0, reused: false });
    }
  }
  const names = Object.keys(current).sort();
  const graph = npmGraph(best.lock);
  const priorities = new Map<string, number>();
  const risks = new Map<string, number>();
  for (const alert of alerts) risks.set(alert.name, Math.min(risks.get(alert.name) ?? Infinity, severity(alert)));
  // npm may hoist an affected package. Follow resolved edges from each direct owner.
  if (alerts.length)
    for (const name of names) {
      const pending = ["node_modules/" + name],
        seen = new Set<string>();
      while (pending.length) {
        const path = pending.pop()!;
        if (seen.has(path) || !graph.nodes.has(path)) continue;
        seen.add(path);
        const risk = risks.get(graph.nodes.get(path)!.name || path.split("node_modules/").at(-1)!);
        if (risk !== undefined) priorities.set(name, Math.min(priorities.get(name) ?? Infinity, risk));
        for (const edge of graph.edges(path, true)) pending.push(edge.target);
      }
    }
  names.sort((a, b) => (priorities.get(a) ?? levels.length) - (priorities.get(b) ?? levels.length));
  const upgrades = names.filter((name) => !targets[name] || compare(targets[name], current[name]) > 0);
  const groups = [upgrades];
  const singles: string[] = [];
  const refusedAt = new Map<string, number>();
  let generation = 0;
  for (;;) {
    if (!groups.length) {
      // Another accepted package may now satisfy a peer that failed on the previous lock.
      if (![...refusedAt.values()].some(previous => previous < generation)) break;
      groups.push([...refusedAt.keys()]);
      refusedAt.clear();
    }
    const names = groups.shift()!;
    if (!names.length) continue;
    if (!available()) {
      limited = true;
      break;
    }
    const now = versions(best);
    const changed = names.filter((n) => targets[n] && compare(targets[n], now[n]) > 0);
    const outcome = changed.length ? await attempt(Object.fromEntries(changed.map((n) => [n, targets[n]]))) : undefined;
    if (outcome?.accepted) {
      generation++;
      for (const name of changed) refusedAt.delete(name);
      singles.push(...names.filter((n) => !targets[n] && !singles.includes(n)));
      continue;
    }
    const suspects = changed.filter(name => outcome?.suspects?.includes(name));
    if (suspects.length && suspects.length < changed.length) {
      groups.unshift(names.filter(name => !suspects.includes(name)));
      groups.push(suspects);
    } else if (names.length > 1) {
      const affected = names.filter(name => priorities.has(name));
      if (affected.length && affected.length < names.length) {
        groups.push(affected, names.filter(name => !priorities.has(name)));
        continue;
      }
      const middle = Math.ceil(names.length / 2);
      groups.push(names.slice(0, middle), names.slice(middle));
    } else if (names.length && (!targets[names[0]] || changed.length)) {
      if (outcome?.resolutionFailed && outcome.suspects?.length) refusedAt.set(names[0], generation);
      if (!singles.includes(names[0])) singles.push(names[0]);
    }
  }
  // Try remaining security fixes before spending the budget on lower direct versions.
  const scopedCandidates = actions.scopedCandidates;
  if (scopedCandidates) {
    const remaining = [...alerts].sort((a, b) => severity(a) - severity(b));
    for (const name of new Set(remaining.map(a => a.name))) {
      if (!available()) { limited = true; break; }
      try {
        const candidates = await timed("catalogMs", () => scopedCandidates(best, name, alerts));
        for (const request of candidates) {
          if (!alerts.some(a => a.name === name && a.affectedVersions?.includes(request[1].from))) continue;
          if (!available()) { limited = true; break; }
          await attempt(request);
        }
      } catch (error) {
        events.push({ step: "Override · " + name, result: String(error), ms: 0, reused: false });
      }
    }
  }
  const retained = versions(best);
  const queue = singles.filter(name => !targets[name] || compare(targets[name], retained[name]) > 0)
    .map((name) => ({ name, options: undefined as string[] | undefined }));
  while (queue.length && available()) {
    const item = queue.shift()!;
    try {
      item.options ??= (
        await timed("catalogMs", () => actions.alternatives(item.name, versions(best)[item.name]))
      ).filter((v) => v !== targets[item.name]);
      const version = item.options.shift();
      if (version && !(await attempt({ [item.name]: version })).accepted && item.options.length) queue.push(item);
    } catch (error) {
      events.push({ step: item.name, result: String(error), ms: 0, reused: false });
    }
  }
  limited ||= queue.length > 0 || (!available() && !Object.keys(targets).length);
  return {
    files: best,
    baseline,
    remaining: alerts,
    fixed: baseline.filter((a) => !alerts.some((b) => a.id === b.id && a.name === b.name)),
    status:
      fingerprint(best) === fingerprint(initial)
        ? "aucun gain validé"
        : alerts.length
          ? "amélioration partielle validée"
          : "amélioration validée",
    before: versions(initial),
    after: versions(best),
    overrides: JSON.parse(best.manifest).overrides || {},
    lockChanges: lockChanges(initial, best),
    tested: events,
    reusedBuilds,
    limited,
    timings,
    elapsedMs: Date.now() - started,
  };
}
