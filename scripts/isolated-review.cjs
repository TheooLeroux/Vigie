// Runs in a disposable container with no network, credentials or writable host mount.
const { spawnSync } = require("node:child_process");
const { cpSync, mkdtempSync, readFileSync, readdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");

function exercise(profile, source = "/source", prepared = "/prepared", spawn = spawnSync) {
  const root = mkdtempSync(join(require("node:os").tmpdir(), "trial-"));
  const cwd = join(root, profile.member || "");
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", CI: "true", HUSKY: "0",
    GIT_CONFIG_NOSYSTEM: "1", npm_config_offline: "true", NEXT_TELEMETRY_DISABLED: "1" };
  const passed = [];
  function invoke(step, program, args, dir = cwd) {
    const child = spawn(program, args, { cwd: dir, env, encoding: "utf8", timeout: 150000, maxBuffer: 4000000 });
    if (child.error || child.status !== 0) {
      const out = String(child.stderr || "") + "\n" + String(child.stdout || "");
      const reason = child.error?.code === "ETIMEDOUT" ? "timeout" :
        /No Project Settings found|not linked to a project|VERCEL_|\.vercel\/|vercel CLI|convex deploy|CONVEX_DEPLOY_KEY/i.test(out) ? "hosting" :
        /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|ENOTCACHED/i.test(out) ? "network" :
        /missing.*env|environment variable|not configured|must be set|is required/i.test(out) ? "environment" :
        /MODULE_NOT_FOUND|Cannot find module|Cannot find package/i.test(out) ? "module" :
        /error TS\d{4}/.test(out) ? "typescript" : "exit";
      throw Object.assign(new Error("step"), { step, reason });
    }
    return child.stdout;
  }
  try {
    cpSync(source, root, { recursive: true });
    if (profile.git) {
      // Snapshot the candidate before dependency installation. No upstream or client history.
      for (const name of ["package-lock.json", join(profile.member, "package.json")])
        cpSync(join(prepared, name), join(root, name));
      const git = (...args) => invoke("git", "git", args, root);
      git("init", "--quiet");
      git("add", "-f", "--", ".");
      git("-c", "user.name=Vigie", "-c", "user.email=trial@localhost", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "snapshot");
      git("archive", "--format=tar", "--output=" + join(root, ".git", "trial.tar"), "HEAD", "--", "package-lock.json", profile.member + "/package.json");
      env.VERCEL_GIT_COMMIT_SHA = git("rev-parse","HEAD").trim();
      passed.push("git");
    }
    const names = readdirSync(cwd);
    for (const file of names.filter(n => /^[\w.-]+\.m?js$/.test(n)).slice(0, 60)) {
      invoke("syntax", "node", ["--check", "./" + file]);
      if (!passed.includes("syntax")) passed.push("syntax");
    }
    if (!existsSync(join(cwd, "package.json"))) {
      const tests = names.filter(n => /^\w[\w.-]*\.test\.m?js$/.test(n));
      if (tests.length) { invoke("test", "node", ["--test", ...tests]); passed.push("test"); }
    } else {
      cpSync(prepared, root, { recursive: true, verbatimSymlinks: true });
      const scripts = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts || {};
      const build = profile.git ? "vercel-build" : profile.custom ? "build:vercel" : "build";
      if ((profile.custom || profile.git) && !scripts[build]) throw new Error("Missing build script");
      for (const step of ["typecheck", "type-check", "test", build]) {
        if (!Object.hasOwn(scripts, step)) continue;
        if (step === "test" && /no test specified/i.test(scripts[step])) continue;
        try { invoke(step, "npm", ["run", step]); }
        catch(error) {
          if (step === build && build !== "build" && scripts.build && scripts.build !== scripts[build]) {
            try { invoke("build", "npm", ["run","build"]); passed.push("build"); } catch { /* Preserve the original hosting failure. */ }
          }
          throw error;
        }
        passed.push(step);
      }
    }
    return { passed, node: process.versions.node };
  } catch (error) {
    return { passed, step: error.step || "setup", reason: error.reason || "exit", node: process.versions.node };
  }
}
module.exports = { exercise };
if (require.main === module) console.log(JSON.stringify(exercise(JSON.parse(process.argv[2]))));
