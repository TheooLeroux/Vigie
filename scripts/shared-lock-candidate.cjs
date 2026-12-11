// Runs in the disposably mounted runner container. Only the two output files are exported.
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync, cpSync, mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { isDeepStrictEqual } = require("node:util");

// Shared packages can supply generated files to the applications that import them.
function orderedMembers(members, manifests) {
  const paths = new Map(members.map(path => [manifests.get(path).name, path]));
  const visited = new Set(), ordered = [];
  function visit(path) {
    if (visited.has(path)) return;
    visited.add(path);
    const pkg = manifests.get(path);
    for (const name of Object.keys({...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies})) {
      if (paths.has(name)) visit(paths.get(name));
    }
    ordered.push(path);
  }
  for (const path of members) visit(path);
  return ordered;
}

function main(profile, {source = "/source", output = "/out", spawn = spawnSync} = {}) {
  const { manager, member, name, members } = profile;
  const lock = manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  const manifest = member + "/package.json";
  const read = path => readFileSync(path, "utf8");
  const temp = require("node:os").tmpdir();
  const initial = { manifest: read(join(source,manifest)), lock: read(join(source,lock)) };
  const declared = JSON.parse(initial.manifest);
  const manifests = new Map(members.map(m => [m, JSON.parse(read(join(source,m,"package.json")))]));
  const order = orderedMembers(members, manifests);
  const local = new Set([...manifests.values()].map(pkg => pkg.name));
  const dependencies = Object.assign({}, declared.dependencies, declared.devDependencies, declared.optionalDependencies);
  const external = Object.keys(dependencies).filter(n => !local.has(n) && /^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*$/.test(n) && /^[~^<>=*\d]/.test(dependencies[n]));
  function command(cwd,args) {
    const pnpm = manager === "pnpm";
    const run = spawn(pnpm ? "npx" : "npm", pnpm ? ["--yes","--package=pnpm@" + profile.pnpm,"--","pnpm",...args] : args,
      { cwd, stdio: ["ignore","pipe","pipe"], encoding: "utf8", maxBuffer: 8_000_000, timeout: 420000, env: { ...process.env, ...(args[0] === "run" && args[1] === "vercel-build" && /^[a-f0-9]{40}$/.test(profile.commit) && { VERCEL_GIT_COMMIT_SHA: profile.commit }), ...(args[0] === "run" && args[1] === "test" && { NODE_ENV:"test" }), CI: "true", HUSKY: "0", npm_config_engine_strict: "true" } });
    if (run.error || run.status !== 0) {
      const step = args[0] === "run" ? args.slice(0, 2).join(" ") : args[0] === "--filter" ? "update" : args[0];
      // Attribute only a bounded diagnostic to this exact failing invocation.
      const output = (run.stderr || "") + "\n" + (run.stdout || "");
      const context = /No Project Settings found|not linked to a project/i.test(output) ? "VERCEL_PROJECT_SETTINGS" :
        /not a git repository|bad revision ['"]?HEAD/i.test(output) ? "GIT_METADATA" :
        /(?:Environment variable not found|Missing required environment variable)/i.test(output) ? "ENV_REQUIRED" : undefined;
      const code = context || /\b(ERESOLVE|EBADENGINE|ENOSPC|EACCES|EROFS|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ERR_PNPM_[A-Z_]{1,60}|TS\d{4,5}|P10(?:0[0-9]|1[0-9]))\b/.exec(output)?.[1];
      console.warn("VIGIE_WORKSPACE_STEP " + manager + " " + step + (code ? " " + code : ""));
      throw new Error("Échec du contrôle " + manager + " " + step);
    }
  }
  const lockfile = value => JSON.stringify([value.manifest,value.lock]);
  function attempt(base, selected) {
    const dir = mkdtempSync(join(temp,"workspace-"));
    try {
      cpSync(source,dir,{recursive:true});
      const pkgPath = join(dir,manifest), lockPath = join(dir,lock);
      writeFileSync(pkgPath,base.manifest); writeFileSync(lockPath,base.lock);
      command(dir, manager === "npm" ? ["update","--workspace",name,"--package-lock-only","--ignore-scripts","--no-audit","--strict-peer-deps",...selected]
        : ["--filter",name,"update","--lockfile-only","--ignore-scripts",...selected]);
      const manifestRaw = read(pkgPath);
      const candidate = { manifest: manifestRaw, lock: read(lockPath) };
      if (lockfile(candidate) === lockfile(base)) return base;
      const after = JSON.parse(manifestRaw), before = JSON.parse(base.manifest);
      for (const section of ["dependencies","devDependencies","optionalDependencies"]) {
        for (const n of selected) if (Object.hasOwn(before[section] || {},n) && Object.hasOwn(after[section] || {},n)) after[section][n] = before[section][n];
      }
      if (!isDeepStrictEqual(after,before)) throw new Error("Modification du manifeste hors du périmètre choisi.");
      const otherManifests = ["package.json",...members.filter(m => m !== member).map(m => m + "/package.json"),...(manager === "pnpm" ? ["pnpm-workspace.yaml"] : [])];
      const check = () => {
        if (read(pkgPath) !== candidate.manifest || read(lockPath) !== candidate.lock ||
            otherManifests.some(path => read(join(dir,path)) !== read(join(source,path)))) throw new Error("Le workspace a changé hors du couple manifeste et verrou validé.");
      };
      check();
      command(dir,manager === "npm" ? ["ci","--include=dev","--strict-peer-deps","--no-audit"] : ["install","--frozen-lockfile","--strict-peer-dependencies","--prod=false"]);
      for (const m of order) {
        const scripts = JSON.parse(read(join(dir,m,"package.json"))).scripts || {};
        for (const script of ["typecheck","type-check","test",...(m === member && manager === "npm" ? ["vercel-build"] : ["build"])]) {
          if (scripts[script]) command(join(dir,m),["run",script]);
        }
      }
      check();
      return candidate;
    } finally { rmSync(dir,{recursive:true,force:true}); }
  }
  let best = initial;
  if (external.length) {
    try { best = attempt(initial,external); }
    catch {
      for (const pkg of external) {
        try { best = attempt(best,[pkg]); }
        catch { console.warn("Candidat écarté pour",pkg); }
      }
      if (best === initial) throw new Error("Aucune combinaison de mise à jour validée dans le workspace.");
    }
  }
  writeFileSync(join(output,"package.json"),best.manifest); writeFileSync(join(output,lock),best.lock);
}
module.exports = { main, orderedMembers };
if (require.main === module) main(JSON.parse(process.env.VIGIE_SHARED_LOCK));
