import { compare, intersects, minVersion, prerelease, valid, rcompare, satisfies, validRange } from "semver";
import { ApiError } from "../api-error";
import type { PeerConflict } from "./process";
import { mapConcurrent, planningCatalog } from "./planning";
import { packageIdentity, type PackageIdentity } from "./advisories";

export class CompatibilitySelectionError extends ApiError {}
export class DeprecatedLatest extends ApiError {
  constructor(readonly version: string) { super("Dernière version stable non vérifiable."); }
}

// Some published peers list a dist-tag alongside stable semver alternatives.
// Only numeric alternatives can prove compatibility for a stable candidate.
function stablePeerRange(range: string) {
  if (validRange(range)) return range;
  const branches = range.split("||").map(branch => branch.trim());
  if (branches.some(branch => !branch || !validRange(branch) && !/^[a-z][a-z0-9._-]*$/i.test(branch))) return null;
  return branches.filter(branch => validRange(branch)).join(" || ") || null;
}

function acceptsPeer(version: string, range: string) {
  const numeric = stablePeerRange(range);
  return numeric !== null && satisfies(version, numeric);
}

export type PackageVersion = { version: string; deprecated?: string; engines?: { node?: string }; peerDependencies?: Record<string, string>; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; dist?: { tarball?: string; integrity?: string }; bin?: string | Record<string, string>; hasInstallScript?: boolean; scripts?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>; os?: string[]; cpu?: string[]; libc?: string[] };
export const stableVersion = (value: unknown): value is string => typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
const sections = ["dependencies", "devDependencies", "optionalDependencies"] as const;

async function metadata(name: string, transport: typeof fetch, all = false) {
  return planningCatalog(`${name}:${all ? "all" : "latest"}`, transport, () => loadMetadata(name, transport, all));
}
async function loadMetadata(name: string, transport: typeof fetch, all: boolean) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await readMetadata(name, transport, all); }
    catch (error) {
      if (error instanceof ApiError && !(error instanceof RegistryUnavailable)) throw error;
      if (error instanceof RegistryUnavailable && (attempt === 1 || error.delay > 2000)) throw error;
      if (!attempt) await new Promise(resolve => setTimeout(resolve, error instanceof RegistryUnavailable ? error.delay : 250));
      if (attempt === 1) throw new ApiError(`La lecture du catalogue de ${name} a échoué après deux tentatives. Aucune version non vérifiée n’a été retenue.`, 502);
    }
  }
  throw new ApiError(`Le catalogue de ${name} est indisponible.`, 502);
}
class RegistryUnavailable extends ApiError {
  constructor(name: string, status: number, readonly delay: number) {
    super(`Catalogue npm de ${name} temporairement indisponible (HTTP ${status}).`, 503);
    this.retryAfter = Math.ceil(delay / 1000);
  }
}
async function readMetadata(name: string, transport: typeof fetch, all: boolean) {
  const response = await transport(`https://registry.npmjs.org/${encodeURIComponent(name)}${all ? "" : "/latest"}`, { headers: { Accept: all ? "application/vnd.npm.install-v1+json" : "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    await response.body?.cancel();
    if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
      const header = response.headers.get("Retry-After");
      const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header || "") - Date.now();
      throw new RegistryUnavailable(name, response.status, Number.isFinite(delay) ? Math.max(0, delay) : 250);
    }
    throw new ApiError(`Le catalogue de ${name} est indisponible (HTTP ${response.status}).`, 502);
  }
  if (!response.body) throw new ApiError(`Catalogue npm de ${name} vide.`, 502);
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.length;
    if (size > 40_000_000) { await reader.cancel(); throw new ApiError(`Le catalogue de ${name} est trop volumineux.`, 502); }
    chunks.push(part.value);
  }
  return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")), bytes: size };
}
async function stableHead(name: string, transport: typeof fetch): Promise<PackageVersion> {
  const head = await metadata(name, transport) as PackageVersion;
  if (stableVersion(head.version) || !valid(head.version) || !prerelease(head.version)) return head;
  const catalog = await metadata(name, transport, true);
  if (catalog.name !== name || catalog["dist-tags"]?.latest !== head.version || catalog.versions?.[head.version]?.version !== head.version) {
    throw new ApiError(`Le catalogue et le tag latest de ${name} divergent.`, 502);
  }
  const candidates = Object.entries(catalog.versions as Record<string, PackageVersion>)
    .filter(([version, item]) => stableVersion(version) && valid(version) && version === item?.version && !item.deprecated && compare(version, head.version) < 0)
    .sort(([a], [b]) => rcompare(a, b));
  if (!candidates.length) throw new ApiError(`Aucune version stable vérifiée pour ${name}.`, 502);
  return candidates[0][1];
}

export async function packageCatalog(name: string, transport: typeof fetch = fetch) {
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) throw new ApiError("Nom de paquet invalide pour la remédiation.");
  const data = await metadata(name, transport, true);
  const latest = data["dist-tags"]?.latest || (await metadata(name, transport)).version;
  if (!stableVersion(latest) || !data.versions || typeof data.versions !== "object") throw new ApiError(`Le catalogue de remédiation de ${name} est invalide.`, 502);
  return (Object.values(data.versions) as PackageVersion[]).filter(item => stableVersion(item.version) && !item.deprecated && compare(item.version, latest) <= 0).sort((first, second) => rcompare(first.version, second.version));
}

export async function latestPackageVersion(name: string, transport: typeof fetch = fetch) {
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) throw new ApiError("Nom de paquet invalide.");
  const data = await metadata(name, transport);
  if (!stableVersion(data.version)) throw new ApiError("Dernière version stable non vérifiable.");
  if (data.deprecated) throw new DeprecatedLatest(data.version);
  return data.version as string;
}

export async function verifiedPeerConflicts(conflicts: PeerConflict[], selected: Record<string, string>, transport: typeof fetch = fetch) {
  const verified: PeerConflict[] = [], catalogs = new Map<string, PackageVersion[]>();
  for (const conflict of conflicts) {
    if (!Object.hasOwn(selected, conflict.peer) || !stableVersion(selected[conflict.peer]) || satisfies(selected[conflict.peer], conflict.range)) continue;
    if (!catalogs.has(conflict.consumer)) catalogs.set(conflict.consumer, await packageCatalog(conflict.consumer, transport));
    const consumer = catalogs.get(conflict.consumer)!.find(item => item.version === conflict.version);
    if (!consumer || consumer.peerDependencies?.[conflict.peer] !== conflict.range) throw new ApiError("Le catalogue npm ne confirme pas le conflit de pairs signalé. Recherche arrêtée.", 502);
    verified.push(conflict);
  }
  return verified;
}

// A resolver can reject a shared transitive peer even when its individual
// ranges accept our root selections. Try the compatible line of a direct
// consumer only when its registry metadata confirms that exact reported edge.
export async function previousConsumerLines(conflicts: PeerConflict[], selected: Record<string, string>, locked: Record<string, string>, transport: typeof fetch = fetch) {
  const limits: Record<string, string> = Object.create(null);
  for (const { consumer, version, peer, range } of conflicts) {
    if (limits[consumer] || !Object.hasOwn(selected, consumer) || selected[consumer] !== version || !Object.hasOwn(locked, consumer) ||
        !stableVersion(locked[consumer]) || satisfies(version, "^" + locked[consumer])) continue;
    const catalog = await packageCatalog(consumer, transport);
    const entry = catalog.find(item => item.version === version);
    if (entry?.peerDependencies?.[peer] !== range) continue;
    // The transitive dependencies may differ between consumer majors.
    const major = Number(version.split(".")[0]);
    const intervening = catalog.some(item => compare(item.version, locked[consumer]) >= 0 &&
      Number(item.version.split(".")[0]) < major && !satisfies(item.version, "^" + locked[consumer]));
    limits[consumer] = intervening ? "<" + major + ".0.0" : "^" + locked[consumer];
  }
  return limits;
}

// Use only registry-confirmed mandatory peers with an admissible original version.
export function originalPeerCandidates(entry: PackageVersion, original: Record<string, {version?: string}>, selected: Record<string, string>,
    declaredPeers: Record<string, string> = {}) {
  const hints: Record<string, string> = Object.create(null);
  const direct: Record<string, string> = Object.create(null);
  for (const [peer, range] of Object.entries(entry.peerDependencies || {})) {
    const version = original["node_modules/" + peer]?.version;
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(peer) || entry.peerDependenciesMeta?.[peer]?.optional ||
        !stableVersion(version) || !validRange(range) || !satisfies(version, range)) continue;
    if (Object.hasOwn(selected, peer)) {
      if (selected[peer] !== version) direct[peer] = version;
    } else if (!Object.hasOwn(declaredPeers, peer)) hints[peer] = version;
  }
  return { hints, direct };
}

// A top-level npm peer is shared even when it is absent from dependencies.
// Learn a rejection only for the consumer versions that cannot coexist.
async function sharedPeerConflict(selected: Map<string, PackageVersion>, manifest: Record<string, any>, nodeVersion: string,
  catalog: (name: string) => Promise<PackageVersion[]>) {
  const groups = new Map<string, { name: string; version: string; range: string; optional: boolean }[]>();
  for (const [name, item] of selected) for (const [peer, range] of Object.entries(item.peerDependencies || {})) {
    if (selected.has(peer)) continue;
    const entries = groups.get(peer) || [];
    entries.push({ name, version: item.version, range, optional: !!item.peerDependenciesMeta?.[peer]?.optional });
    groups.set(peer, entries);
  }
  for (const [peer, entries] of groups) {
    const declared = Object.hasOwn(manifest.peerDependencies || {}, peer) ? manifest.peerDependencies[peer] : undefined;
    if (entries.every(entry => entry.optional) && (!declared || manifest.peerDependenciesMeta?.[peer]?.optional)) continue;
    const raw = [...new Set([...entries.map(entry => entry.range), ...(declared ? [declared] : [])])];
    if (raw.length < 2) continue;
    const ranges = raw.map(stablePeerRange);
    if (ranges.every((r): r is string => r !== null) && ranges.every((range, index) => ranges.slice(0, index).every(other => intersects(range, other))) &&
        (await catalog(peer)).some(item => (!item.engines?.node || satisfies(nodeVersion, item.engines.node)) && ranges.every(range => satisfies(item.version, range)))) continue;
    return { peer, versions: Object.fromEntries(entries.map(entry => [entry.name, entry.version])) };
  }
}

export type VersionSelectionOptions = {
  screen?: (items: PackageIdentity[]) => Promise<Set<string>>;
  rejectedCombinations?: Record<string, string>[];
  // Recover packages implicated in an API failure before changing unrelated
  // releases. These are search preferences, never exclusions or security waivers.
  preferredRanges?: Record<string, string>;
  platform?: { os: string; cpu: string; libc?: string };
  searchBudget?: number;
  lockedVersions?: Record<string, string>;
  // Only for the exact parent releases identified by the remediation planner.
  remediationRanges?: Record<string, string>;
  assessDevRollback?: boolean;
  migrateNode?: boolean;
  recoverPrereleaseTag?: boolean;
  retainLockedDeprecated?: ReadonlySet<string>;
  verifiedNodeTypesTarball?: boolean;
};

// A simulation may test a development tool below its declared minimum, within
// the same compatibility line. Never relax a runtime or peer declaration.
export function devRollbackCandidate(manifest: Record<string, any>, name: string, installed: unknown, version: string) {
  return stableVersion(installed) && compare(version, installed) < 0 && satisfies(installed, "^" + version) &&
    Object.hasOwn(manifest.devDependencies || {}, name) && satisfies(installed, manifest.devDependencies[name]) &&
    ![manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies].some(section => Object.hasOwn(section || {}, name));
}

export async function compatibleVersions(manifest: Record<string, any>, nodeVersion: string, transport: typeof fetch = fetch, extra: Record<string, string> = {}, limits: Record<string, string | string[]> = {}, options: VersionSelectionOptions = {}) {
  const next = structuredClone(manifest), warnings: string[] = [];
  const migrateNode = options.migrateNode ?? true;
  if (!migrateNode) {
    const runtime = next.devEngines?.runtime;
    if (runtime && (Array.isArray(runtime) || runtime.name !== "node")) throw new ApiError("Moteur de développement non pris en charge.");
    for (const range of [next.engines?.node, runtime?.version]) {
      if (range !== undefined && (typeof range !== "string" || !validRange(range) || !satisfies(nodeVersion, range))) {
        throw new ApiError(`Node ${nodeVersion} ne respecte pas la contrainte du projet. Une migration Node distincte est nécessaire.`, 422);
      }
    }
  }
  const ranges = new Map<string, string[]>();
  for (const section of [...sections, "extra"] as const) for (const [name, range] of Object.entries(section === "extra" ? extra : manifest[section] || {})) {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || typeof range !== "string" || !validRange(range)) {
      warnings.push(`${name} : référence locale, privée ou particulière conservée.`);
      continue;
    }
    ranges.set(name, [...ranges.get(name) || [], range]);
  }
  if (ranges.size > 250) throw new ApiError("Le projet contient trop de dépendances directes pour cette validation automatique.");
  const domains = new Map<string, PackageVersion[]>(), latest = new Map<string, PackageVersion>(), expanded = new Set<string>();
  const ranks = new Map<string, Map<string, number>>(), screened = new Map<string, boolean>();
  const floors = new Map([...ranges].map(([name, declared]) => {
    const versions = declared.map(range => minVersion(range)?.version || "0.0.0");
    if (options.lockedVersions && Object.hasOwn(options.lockedVersions, name)) versions.push(options.lockedVersions[name]);
    return [name, versions.sort(rcompare)[0]];
  }));
  const permits = (values: string[] | undefined, value: string) => !values?.length || !values.includes(`!${value}`) && (!values.some(item => !item.startsWith("!")) || values.includes(value) || values.includes("any"));
  // A hosted build can keep its existing development-only declarations when a
  // runtime-aligned release is outside the permitted range. Never advance on
  // an unrelated Node line. The same peers, floors and advisory screen apply.
  const types = "@types/node";
  const lockedTypes = options.lockedVersions?.[types];
  const retainTypes = !migrateNode && !!options.screen && stableVersion(lockedTypes) &&
    ![manifest.optionalDependencies, manifest.peerDependencies, extra].some(section => Object.hasOwn(section || {}, types)) &&
    (Object.hasOwn(manifest.devDependencies || {}, types) && !Object.hasOwn(manifest.dependencies || {}, types) ||
      options.verifiedNodeTypesTarball && Object.hasOwn(manifest.dependencies || {}, types)) &&
    (ranges.get(types) || []).every(range => satisfies(lockedTypes, range));
  const alignsTypes = (name: string, version: string) => name !== types ||
    version.split(".")[0] === nodeVersion.split(".")[0] || retainTypes && version === lockedTypes;
  function respectsFloor(name: string, version: string) {
    if (compare(version, floors.get(name)!) >= 0) return true;
    const repairs = options.remediationRanges?.[name];
    return !!options.screen && typeof repairs === "string" && repairs.split(" || ").includes(version) &&
      (ranges.get(name)!.every(range => satisfies(version, range)) ||
        options.assessDevRollback === true && !Object.hasOwn(extra, name) && devRollbackCandidate(manifest, name, options.lockedVersions?.[name], version));
  }
  const usable = (name: string, item: PackageVersion) => stableVersion(item.version) &&
    (!item.deprecated || !!options.screen && options.retainLockedDeprecated?.has(name) && item.version === options.lockedVersions?.[name]) &&
    respectsFloor(name, item.version) &&
    (!Object.hasOwn(manifest.peerDependencies || {}, name) || acceptsPeer(item.version, manifest.peerDependencies[name])) &&
    alignsTypes(name, item.version) &&
    (!Object.hasOwn(limits, name) || [limits[name]].flat().every(range => satisfies(item.version, range))) &&
    (!item.engines?.node || !!validRange(item.engines.node) && satisfies(nodeVersion, item.engines.node)) &&
    (!options.platform || permits(item.os, options.platform.os) && permits(item.cpu, options.platform.cpu) && (!options.platform.libc || permits(item.libc, options.platform.libc)));
  async function screen() {
    const pending = [...domains].flatMap(([name, items]) => items.map(item => ({ name, version: item.version }))).filter(item => !screened.has(packageIdentity(item)));
    const safe = options.screen && pending.length ? await options.screen(pending) : new Set(pending.map(packageIdentity));
    for (const item of pending) screened.set(packageIdentity(item), safe.has(packageIdentity(item)));
    for (const [name, items] of domains) domains.set(name, items.filter(item => screened.get(packageIdentity({ name, version: item.version }))));
  }
  const packageNames = [...ranges.keys()].sort();
  const heads = await mapConcurrent(packageNames, 8, name => options.recoverPrereleaseTag ? stableHead(name, transport) : metadata(name, transport) as Promise<PackageVersion>);
  for (const [index, name] of packageNames.entries()) {
    const item = heads[index];
    if (!stableVersion(item.version)) throw new ApiError(`La dernière version stable de ${name} n’est pas vérifiable.`, 502);
    latest.set(name, item);
    ranks.set(name, new Map([[item.version, 0]]));
    domains.set(name, usable(name, item) ? [item] : []);
  }
  async function expand(name: string) {
    if (expanded.has(name)) return false;
    expanded.add(name);
    const data = await metadata(name, transport, true);
    if (!data.versions || typeof data.versions !== "object") throw new ApiError(`Le catalogue complet de ${name} est invalide.`, 502);
    const ceiling = latest.get(name)!.version;
    const candidates = (Object.values(data.versions) as PackageVersion[]).filter(item => usable(name, item) && compare(item.version, ceiling) <= 0).sort((first, second) => rcompare(first.version, second.version));
    if (candidates.length > 4096) throw new ApiError(`${name} : budget de catalogue dépassé (4096 versions admissibles). Recherche incomplète ; aucun optimum affirmé ni changement publié.`, 422);
    ranks.set(name, new Map(candidates.map((item, index) => [item.version, index])));
    domains.set(name, candidates);
    return true;
  }
  await screen();
  await mapConcurrent([...domains].filter(([, items]) => !items.length).map(([name]) => name), 8, expand);
  await screen();
  let chosen: Map<string, PackageVersion>;
  const pairCompatibility = new Map<string, boolean>();
  let attempts = 0;
  const budget = options.searchBudget ?? 100_000;
  if (!Number.isInteger(budget) || budget < 1) throw new ApiError("Budget de recherche invalide.");
  const rejected = [...options.rejectedCombinations || []];
  const peerCatalogs = new Map<string, PackageVersion[]>();
  const readPeer = async (name: string) => {
    if (!peerCatalogs.has(name)) peerCatalogs.set(name, await packageCatalog(name, transport));
    return peerCatalogs.get(name)!;
  };
  for (;;) {
    const conflicts = new Set<string>(), selected = new Map<string, PackageVersion>();
    const neighbors = new Map([...domains.keys()].map(name => [name, new Set<string>()]));
    for (const [name, candidates] of domains) for (const item of candidates) for (const peer of Object.keys(item.peerDependencies || {})) if (peer !== name && neighbors.has(peer)) {
      neighbors.get(name)!.add(peer); neighbors.get(peer)!.add(name);
    }
    for (const combination of rejected) {
      const names = Object.keys(combination).filter(name => neighbors.has(name)).sort();
      for (const name of names.slice(1)) { neighbors.get(names[0])!.add(name); neighbors.get(name)!.add(names[0]); }
    }
    const components: string[][] = [], remaining = new Set(domains.keys());
    while (remaining.size) {
      const pending = [remaining.values().next().value!], component: string[] = [];
      while (pending.length) {
        const name = pending.pop()!;
        if (!remaining.delete(name)) continue;
        component.push(name);
        pending.push(...neighbors.get(name)!);
      }
      components.push(component.sort((first, second) => domains.get(first)!.length - domains.get(second)!.length || first.localeCompare(second)));
    }
    // Once one package needs alternatives, expand its entire peer component.
    // Otherwise a valid first answer can hide a fresher coordinated solution.
    const rejectedNames = new Set(rejected.flatMap(combination => Object.keys(combination)));
    const incomplete = components.filter(component => component.some(name => expanded.has(name) || rejectedNames.has(name) || !!options.preferredRanges?.[name])).flat().filter(name => !expanded.has(name));
    if (incomplete.length) {
      await mapConcurrent(incomplete, 8, expand);
      await screen();
      continue;
    }
    function matches(name: string, item: PackageVersion, other: string, version: PackageVersion) {
      const range = item.peerDependencies && Object.hasOwn(item.peerDependencies, other) ? item.peerDependencies[other] : undefined;
      if (!range) return true;
      const key = JSON.stringify([range, version.version]);
      if (!pairCompatibility.has(key)) {
        if (pairCompatibility.size >= 100_000) pairCompatibility.clear();
        pairCompatibility.set(key, acceptsPeer(version.version, range));
      }
      if (pairCompatibility.get(key)) return true;
      conflicts.add(name); conflicts.add(other);
      return false;
    }
    // A held deprecated release is a last resort, even if keeping it lets
    // more of its peers reach their respective latest versions.
    type Score = [recoveryMisses: number, deprecated: number, behindLatest: number, distance: number];
    const costs = new Map([...domains].map(([name, items]) => [name, new Map(items.map(item => [item.version, [
      Number(!!options.preferredRanges?.[name] && !satisfies(item.version, options.preferredRanges[name])),
      Number(!!item.deprecated), Number(item.version !== latest.get(name)!.version), ranks.get(name)!.get(item.version)!
    ] as Score]))]));
    const cost = (name: string, item: PackageVersion) => costs.get(name)!.get(item.version)!;
    const less = (a: Score, b: Score) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
      return false;
    };
    for (const [name, items] of domains) items.sort((a, b) => { const x = cost(name, a), y = cost(name, b); return less(x, y) ? -1 : less(y, x) ? 1 : 0; });
    function solve(names: string[]): Map<string, PackageVersion> | null {
      let best: Map<string, PackageVersion> | null = null, score: Score = [Infinity, Infinity, Infinity, Infinity];
      const assigned = new Map<string, PackageVersion>();
      function search(remaining: string[], current: Score) {
        if (++attempts > budget) throw new ApiError(`Budget de recherche épuisé (${budget} états). Recherche incomplète ; aucun optimum affirmé ni changement publié.`, 422);
        if (rejected.some(combination => Object.keys(combination).length && Object.entries(combination).every(([name, version]) => assigned.get(name)?.version === version))) return;
        if (!remaining.length) {
          if (less(current, score)) { best = new Map(assigned); score = current; }
          return;
        }
        const choices = remaining.map(name => ({ name, items: domains.get(name)!.filter(item => {
          const self = item.peerDependencies && Object.hasOwn(item.peerDependencies, name) ? item.peerDependencies[name] : undefined;
          return (!self || acceptsPeer(item.version, self)) && [...assigned].every(([other, version]) => matches(name, item, other, version) && matches(other, version, name, item));
        }) }));
        if (choices.some(choice => !choice.items.length)) return;
        const lower: Score = [...current];
        for (const choice of choices) {
          const minimum = cost(choice.name, choice.items[0]);
          for (let i = 0; i < lower.length; i++) lower[i] += minimum[i];
        }
        if (!less(lower, score)) return;
        choices.sort((a, b) => a.items.length - b.items.length || a.name.localeCompare(b.name));
        const choice = choices[0];
        for (const item of choice.items) {
          const delta = cost(choice.name, item), next: Score = [...current];
          for (let i = 0; i < next.length; i++) next[i] += delta[i];
          if (!less(next, score)) continue;
          assigned.set(choice.name, item);
          search(remaining.filter(name => name !== choice.name), next);
          assigned.delete(choice.name);
        }
      }
      search(names, [0, 0, 0, 0]);
      return best;
    }
    // Independent peer components cannot repair one another. Solving them
    // separately avoids an exponential product of unrelated version choices.
    let solved = true;
    const failed: string[] = [];
    for (const component of components) {
      const solution = solve(component);
      if (!solution) { solved = false; failed.push(...component); }
      else for (const [name, item] of solution) selected.set(name, item);
    }
    if (solved) {
      const conflict = await sharedPeerConflict(selected, manifest, nodeVersion, readPeer);
      if (!conflict) { chosen = selected; break; }
      rejected.push(conflict.versions);
      const notice = `Versions coordonnées pour respecter la dépendance partagée ${conflict.peer}.`;
      if (!warnings.includes(notice)) warnings.push(notice);
      continue;
    }
    const changed = (await mapConcurrent([...new Set([...conflicts, ...failed])].sort(), 8, expand)).some(Boolean);
    await screen();
    if (!changed) {
      const empty = failed.filter(name => !domains.get(name)?.length);
      const reason = empty.length ? "Aucune version admissible pour " + empty.slice(0, 6).join(", ")
        : "Contraintes de pairs à vérifier pour " + [...new Set([...conflicts, ...failed])].slice(0, 6).join(", ");
      throw new CompatibilitySelectionError("Aucun ensemble de versions stables compatible. " + reason + "." +
        (Object.keys(options.lockedVersions || {}).length ? " Les versions directes verrouillées servent de minimum. Une rétrogradation éventuelle demande un examen distinct." : ""));
    }
  }
  const versions = Object.fromEntries([...chosen].map(([name, item]) => [name, item.version]));
  for (const [name, item] of chosen) if (compare(item.version, floors.get(name)!) < 0) {
    const reason = ranges.get(name)!.every(range => satisfies(item.version, range))
      ? "Version antérieure retenue dans la plage déclarée pour corriger une alerte de sécurité. Validation complète obligatoire."
      : "Simulation hors de la plage de développement déclarée. Validation manuelle requise avant toute publication.";
    warnings.push(`${name} · ${options.lockedVersions![name]} → ${item.version}. ${reason}`);
  }
  for (const [name, item] of chosen) if (item.deprecated)
    warnings.push(`${name}@${item.version} reste verrouillé sur une version déclarée obsolète. Vérifiez son utilisation et préparez sa migration ou son remplacement.`);
  for (const [name, item] of chosen) if (item.version !== latest.get(name)!.version) warnings.push(`${name} : ${item.version} retenue pour la compatibilité de l’ensemble (dernière publiée : ${latest.get(name)!.version}).`);
  for (const section of sections) for (const name of Object.keys(next[section] || {})) if (versions[name]) next[section][name] = versions[name];
  if (migrateNode) next.engines = { ...next.engines, node: nodeVersion };
  if (migrateNode && next.devEngines?.runtime) {
    if (Array.isArray(next.devEngines.runtime) || next.devEngines.runtime.name !== "node") throw new ApiError("La configuration des moteurs exige une adaptation manuelle.");
    next.devEngines.runtime.version = next.engines.node;
  }
  return { manifest: next, warnings, versions, selection: { objective: Object.keys(options.preferredRanges || {}).length ? "api-recovery-then-maintained-then-latest-count-then-release-distance" as const : "maintained-then-latest-count-then-release-distance" as const, states: attempts, expandedCatalogs: expanded.size, screenedVersions: options.screen ? screened.size : 0 } };
}
