import { spawnSync } from "node:child_process";
import { npmAlerts } from "../src/lib/updates/npm-alerts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { satisfies, validRange, gt } from "semver";
import { CandidateRefused, versions, type Files, type Alert, type Request } from "../src/lib/updates/npm-proposal";
import { compatibleVersions, packageCatalog, verifiedPeerConflicts } from "../src/lib/updates/versions";
import { checkPackageVersions, packageAdvisories, packageIdentity } from "../src/lib/updates/advisories";
import { FailureMemory, isolatedUpgrade, peerEvidence, refusedVersion } from "../src/lib/updates/npm-failure-memory";
import { affectedPackages, npmConflictPackages, npmPeerConflicts } from "../src/lib/updates/process";
import type { SecurityFinding } from "../src/lib/updates/types";
import { strict } from "./vercel-dependency-lock";
import { pinnedParents, scopedCandidates, scopedLockMatches } from "../src/lib/updates/npm-scoped-override";

export function command(bin: string, args: string[], allowed = [0], timeout = 300_000) {
  const result = spawnSync(bin, args, { encoding: "utf8", timeout, maxBuffer: 40_000_000, windowsHide: true });
  if (result.error || result.signal || result.status === null) throw new Error(bin + " interrompu ou indisponible");
  if (!allowed.includes(result.status)) throw new Error(bin + " a échoué (" + result.status + ")");
  return result;
}

export function inspectFiles(files: Files) {
  const manifest = JSON.parse(files.manifest),
    lock = JSON.parse(files.lock);
  if (
    manifest.workspaces ||
    (manifest.packageManager && !/^npm@/.test(manifest.packageManager)) ||
    ![2, 3].includes(lock.lockfileVersion) ||
    !lock.packages?.[""]
  )
    throw new Error("Un projet npm avec un verrou autonome v2 ou v3 est requis.");
  for (const [path, entry] of Object.entries(lock.packages) as [
    string,
    { resolved?: string; link?: boolean; inBundle?: boolean },
  ][]) {
    if (
      path &&
      (entry.link ||
        (!entry.inBundle && (!entry.resolved || new URL(entry.resolved).origin !== "https://registry.npmjs.org")))
    )
      throw new Error("Source de paquet à qualifier séparément.");
  }
  for (const [name, range] of Object.entries({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  })) {
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) || typeof range !== "string" || !validRange(range))
      throw new Error("Référence directe à qualifier séparément · " + name);
  }
  versions(files);
}

export { npmAlerts } from "../src/lib/updates/npm-alerts";

export function npmActions(
  source: string,
  scratch: string,
  lockName: string,
  image: string,
  node: string,
  cpu: string,
  observed: SecurityFinding[],
  memory?: FailureMemory,
  testEnv: Record<string, string> = {}
) {
  const baselineLock = JSON.parse(readFileSync(join(source, lockName), "utf8")).packages as Record<
    string,
    { version?: string; name?: string }
  >;
  function write(files: Files) {
    writeFileSync(join(scratch, "package.json"), files.manifest);
    writeFileSync(join(scratch, lockName), files.lock);
  }
  function docker(args: string[], validate = false) {
    const mounts = ["--mount", "type=bind,source=" + scratch + ",target=/candidate" + (validate ? ",readonly" : "")];
    if (validate) mounts.push("--mount", "type=bind,source=" + source + ",target=/source,readonly");
    return command(
      "docker",
      [
        "run",
        "--rm",
        "--init",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=512",
        "--memory=3g",
        "--cpus=2",
        "--tmpfs",
        "/tmp:rw,exec,size=2g",
        "--user",
        validate ? "node" : String(process.getuid?.() ?? 0),
        "-e",
        "HOME=/tmp",
        "-e",
        "CI=true",
        ...(validate ? Object.entries(testEnv).flatMap(([key, value]) => ["-e", key + "=" + value]) : []),
        "-e",
        "npm_config_cache=/tmp/npm-cache",
        "-e",
        "npm_config_engine_strict=true",
        ...mounts,
        "-w",
        validate ? "/tmp" : "/candidate",
        image,
        "timeout",
        "--kill-after=10s",
        "550s",
        ...args,
      ],
      [0, 1, 2],
      600_000
    );
  }
  function checkHistory(selected: Record<string, string>) {
    const history = memory?.active() || [];
    for (const [name, version] of Object.entries(selected)) {
      const failure = refusedVersion(history, name, version);
      if (failure) throw new CandidateRefused(name + "@" + version + " écarté · " + failure.reason, [name]);
    }
  }
  return {
    async audit(files: Files) {
      write(files);
      const result = docker([
        "npm",
        "audit",
        "--package-lock-only",
        "--json",
        "--include=dev",
        "--include=optional",
        "--include=peer",
      ]);
      const alerts = npmAlerts(JSON.parse(result.stdout), files.lock);
      const inventory = Object.entries(JSON.parse(files.lock).packages).flatMap(([path, raw]) => {
        const entry = raw as { name?: string; version: string; dev?: boolean };
        return path
          ? [
              {
                name: entry.name || path.split("node_modules/").at(-1)!,
                version: entry.version,
                dev: entry.dev === true,
              },
            ]
          : [];
      });
      const runtime = new Set(
        inventory.filter((item) => !item.dev).map((item) => JSON.stringify([item.name, item.version]))
      );
      const merged = new Map(alerts.map((a) => [JSON.stringify([a.id, a.name]), a]));
      for (const { name, version, ids } of await packageAdvisories(inventory))
        for (const id of ids) {
          const key = JSON.stringify([id, name]),
            current = merged.get(key);
          const original = observed.find((f) => f.package === name && (f.id === id || f.aliases?.includes(id)));
          const usage =
            current?.usage === "production" || runtime.has(JSON.stringify([name, version]))
              ? "production"
              : "development";
          const affectedVersions = [...new Set([...(current?.affectedVersions || []), version])].sort();
          merged.set(key, { id, name, usage, severity: current?.severity || original?.severity || "unknown", affectedVersions });
        }
      return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },
    scopedCandidates(files: Files, name: string, alerts: Alert[]) {
      return scopedCandidates(files, name, alerts, node);
    },
    async resolve(base: Files, changes: Request) {
      const manifest = JSON.parse(base.manifest);
      const explicit = typeof changes !== "string" && !Array.isArray(changes);
      if (explicit) {
        checkHistory(changes);
        for (const [name, v] of Object.entries(changes)) {
          const range = manifest.peerDependencies?.[name];
          if (range && !satisfies(v, range))
            throw new CandidateRefused(`${name}@${v} incompatible avec le pair ${range} déclaré par le projet`, [name]);
          for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
            if (Object.hasOwn(manifest[section] || {}, name)) manifest[section][name] = v;
          }
        }
      }
      const override = Array.isArray(changes) && changes.length === 2 ? changes : undefined;
      if (override) {
        const [child, rule] = override;
        const eligible = pinnedParents(base, child, rule.from);
        if (!rule.parents.length || !rule.parents.every(parent => eligible.includes(parent)))
          throw new CandidateRefused("La contrainte exacte du parent a changé");
        manifest.overrides ??= {};
        for (const parent of rule.parents)
          manifest.overrides[parent] = { ...manifest.overrides[parent], [child]: rule.to };
      }
      const raw = explicit || override ? JSON.stringify(manifest, null, 2) + "\n" : base.manifest;
      write({ manifest: raw, lock: base.lock });
      const args =
        changes === "security" ? ["audit", "fix", "--json"] : [explicit || override ? "install" : "update", "--no-audit"];
      const selection = Array.isArray(changes) && !override ? ["--", changes[0]] : [];
      const result = docker(["npm", ...args, "--package-lock-only", "--ignore-scripts", ...strict, ...selection]);
      if (result.status !== 0) {
        const peers = npmPeerConflicts(result.stderr);
        if (memory && explicit && peers.length) {
          const relevant = peers.filter(
            (p) =>
              baselineLock["node_modules/" + p.peer]?.version &&
              satisfies(baselineLock["node_modules/" + p.peer].version!, p.range) &&
              Object.entries(baselineLock).some(
                ([path, entry]) =>
                  path &&
                  (entry.name || path.split("node_modules/").at(-1)) === p.consumer &&
                  entry.version === p.version
              )
          );
          const attempted = { ...versions(base), ...changes };
          const confirmed = await verifiedPeerConflicts(relevant, attempted);
          const evidence = confirmed.map((p) =>
            peerEvidence(p, "npm · installation stricte", Date.now(), attempted[p.peer])
          );
          if (evidence.length) {
            memory.save(evidence);
            throw new CandidateRefused(evidence.map((e) => e.reason).join(" · "), confirmed.map(p => p.peer));
          }
        }
        if (/\bERESOLVE\b|\bEBADENGINE\b/.test(result.stderr)) {
          const suspects = explicit ? npmConflictPackages(result.stderr, Object.keys(changes)) : [];
          const reason = peers.map(p => `${p.consumer}@${p.version} demande ${p.peer} ${p.range}`).join(" · ");
          throw new CandidateRefused(reason || "Incompatibilité npm (pairs ou runtime)", suspects);
        }
        if (changes !== "security" || !JSON.parse(result.stdout || "{}").audit?.metadata)
          throw new Error("Résolution npm incomplète");
      }
      const files = {
        manifest: readFileSync(join(scratch, "package.json"), "utf8"),
        lock: readFileSync(join(scratch, lockName), "utf8"),
      };
      inspectFiles(files);
      const selected = versions(files);
      if (override) {
        const [child, rule] = override;
        if (!scopedLockMatches(base.lock, files.lock, child, rule) || JSON.stringify(selected) !== JSON.stringify(versions(base)))
          throw new CandidateRefused("Le verrou résolu sort du périmètre du correctif ciblé");
      }
      checkHistory(selected);
      if (explicit && Object.entries(changes).some(([n, v]) => selected[n] !== v))
        throw new Error("Le verrou ne correspond pas à la demande");
      return files;
    },
    async validate(files: Files, reference?: Files) {
      write(files);
      const scripts = JSON.parse(files.manifest).scripts || {};
      const checks = ["typecheck", "test", "build", "test:integration", "test:e2e"].filter(
        (s) => typeof scripts[s] === "string" && scripts[s].trim()
      );
      if (!checks.length) throw new Error("Aucun contrôle applicatif déclaré");
      const result = docker(
        [
          "sh",
          "-ec",
          [
            "mkdir /tmp/app; cp -R /source/. /tmp/app; cd /tmp/app",
            "cp /candidate/package.json .; cp /candidate/" + lockName + " .",
            "echo VIGIE_STEP:install; npm ci --no-audit " + strict.join(" "),
            "echo VIGIE_STEP:arbre; npm ls --all >/dev/null",
            ...checks.map((s) => "echo VIGIE_STEP:" + s + "; npm run " + s),
            "echo VIGIE_STEP:verrou; cmp package.json /candidate/package.json && cmp " +
              lockName +
              " /candidate/" +
              lockName,
          ].join("\n"),
        ],
        true
      );
      if (result.status !== 0) {
        const log = result.stdout + "\n" + result.stderr;
        const diagnostic = log.match(/(?:[\w./@() -]+\.tsx?\(\d+,\d+\):\s*)?(?:error TS\d+|Type error:)[^\n]{0,180}/i);
        if (diagnostic) {
          const reason = "Contrôle TypeScript refusé · " + diagnostic[0].trim();
          const change = reference && isolatedUpgrade(reference, files);
          if (memory && change && reference) {
            // Replay the passing side before attributing an application failure to one version.
            let passed = false;
            try {
              await this.validate(reference);
              passed = true;
            } catch {
              /* Keep only the exact candidate refusal. */
            }
            if (passed)
              memory.save([
                { kind: "version", ...change, reason, at: Date.now(), source: "Contrôle applicatif isolé" },
              ]);
          }
          const previous = reference && versions(reference);
          const changed = Object.entries(versions(files))
            .filter(([name, version]) => previous && previous[name] !== version)
            .map(([name]) => name);
          throw new CandidateRefused(reason, affectedPackages(diagnostic[0], changed));
        }
        const stage = [
          ...result.stdout.matchAll(/^VIGIE_STEP:(install|arbre|verrou|typecheck|build|test(?::integration|:e2e)?)$/gm),
        ].at(-1)?.[1];
        throw new Error("Échec du contrôle " + (stage || "Docker"));
      }
    },
    async targets(files: Files) {
      const history = memory?.active() || [];
      const result = await compatibleVersions(
        JSON.parse(files.manifest),
        node,
        fetch,
        {},
        {},
        {
          lockedVersions: versions(files),
          migrateNode: false,
          recoverPrereleaseTag: true,
          screen: async (items) => {
            const safe = await checkPackageVersions(items);
            for (const item of items)
              if (refusedVersion(history, item.name, item.version)) safe.delete(packageIdentity(item));
            return safe;
          },
          retainLockedDeprecated: new Set(Object.keys(versions(files))),
          platform: { os: "linux", cpu, libc: "glibc" },
        }
      );
      return result.versions;
    },
    async alternatives(name: string, current: string) {
      const history = memory?.active() || [];
      return (await packageCatalog(name))
        .filter((v) => !refusedVersion(history, name, v.version))
        .filter((v) => gt(v.version, current) && (!v.engines?.node || satisfies(node, v.engines.node)))
        .map((v) => v.version);
    },
  };
}
