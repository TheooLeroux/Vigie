// Runs in a disposable container with no network, credentials or writable host mount.
const { spawnSync } = require("node:child_process");
const { cpSync, mkdtempSync, readFileSync, readdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { writeFileSync } = require("node:fs");
const digest = file => require("node:crypto").createHash("sha256").update(readFileSync(file)).digest("hex");

function typeCodes(text) {
  return [...new Set([...text.matchAll(/\berror (TS\d{4,5}):/g)].map(m=>m[1]))].slice(0,8);
}

// Return indices into the proposed upgrades, never diagnostic text, paths or symbols.
function exportFailures(out, names) {
  const found=new Set();
  for (const [,name] of out.replace(/\x1b\[[0-9;]*m/g,"").matchAll(
    /\berror TS2305: Module ['"]{1,2}((?:@[\w.-]+\/)?[\w.-]+)(?:\/[\w./-]+)?['"]{1,2} has no exported member /g)) {
    const index=names.indexOf(name);
    if (index!==-1) found.add(index);
    if (found.size===4) break;
  }
  return [...found];
}

function hostedFailure(out) {
  if (/CONVEX_DEPLOY_KEY|convex deploy|Convex deployment/i.test(out)) return "convex";
  if (/binaries\.prisma\.sh|Prisma.*engine.*download/i.test(out)) return "prisma";
  if (/No Project Settings found|not linked to a project|VERCEL_TOKEN|vercel pull --yes/i.test(out)) return "hosting";
  if (/ENOTCACHED|cache mode is 'only-if-cached'/i.test(out)) return "cache";
  if (/registry\.npmjs\.org/i.test(out) && /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed/i.test(out)) return "registry";
  if (/not a git repository|fatal:.*(?:bad revision|unknown revision|not a valid object)/i.test(out)) return "metadata";
  if (/No Project Settings found|not linked to a project|VERCEL_|\.vercel\/|vercel CLI/i.test(out)) return "hosting";
}

// Keep build output inside the container. Return only whether this precise failure was reproduced.
function matchesDiagnostic(output, probe) {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map(s => s.trim().replace(/^\.\//,""));
  const file = probe.file;
  if (probe.rule === "unused-import") {
    const missing = new Set(probe.symbol.split(", "));
    for (const [i,s] of lines.entries()) {
      if (s !== file) continue;
      for (const line of lines.slice(i+1,i+40)) {
        if (!line.startsWith("Line ")) break;
        if (!line.startsWith("Line "+probe.line+":") || !line.endsWith("@typescript-eslint/no-unused-vars")) continue;
        const name = /^Line \d+:\d+:\s+['"]([\w$]+)['"]/.exec(line)?.[1];
        if (name) missing.delete(name);
      }
    }
    return missing.size === 0;
  }
  return lines.some((s,i) => {
    // tsc points at the enum call, while a framework may point at its options.
    if (![probe.line,probe.callLine].some(n => n && (s.startsWith(file+"("+n+",") || s.startsWith(file+":"+n+":")))) return false;
    const diagnostic = [s];
    for (const line of lines.slice(i+1,i+12)) {
      if (/\.tsx?[(:]\d+/.test(line)) break;
      diagnostic.push(line);
    }
    const text = diagnostic.join("\n");
    return /TS2769\b|No overload matches this call/.test(text) && /['"]errorMap['"] does not exist/.test(text);
  });
}

// CRA may stop at the test script before printing its lint diagnostics.
// Only use the project's own lint configuration. Ignore non-JSON and unrelated rules.
function lintEvidence(raw, probe) {
  try {
    const reports = JSON.parse(raw);
    if (!Array.isArray(reports) || reports.length !== 1 || !reports[0].filePath.endsWith("/"+probe.file)) return;
    const messages = reports[0].messages;
    if (!Array.isArray(messages) || messages.some(m=>m.fatal || !m.ruleId)) return;
    const warnings = messages.filter(m=>m.ruleId === "@typescript-eslint/no-unused-vars");
    const names = probe.symbol.split(", ");
    const matches = (name, line) => warnings.some(m => (line === undefined || m.line === line) &&
      (m.message.startsWith("'"+name+"' ") || m.message.startsWith('"'+name+'" ')));
    if (names.every(name=>matches(name,probe.line))) return "matched";
    if (!names.some(name=>matches(name))) return "clear";
  } catch { /* Leave the normal build as the source of evidence. */ }
}

// CRA prints the project-relative path once, then one line per issue.
// Report only the location and rule. Do not copy lint messages or excerpts.
function lintLocations(output) {
  let file;
  const items = [];
  for (const raw of output.replace(/\x1b\[[0-9;]*m/g,"").split(/\r?\n/)) {
    const s = raw.trim().replace(/^\.\//,"");
    if (/^src\/(?:[\w@()-][\w.@()-]*\/){0,14}[\w@()-][\w.@()-]*\.[jt]sx?$/.test(s) && s.length<=160) {
      file=s;
      continue;
    }
    const match = /^Line ([1-9]\d{0,5}):\d+:\s+(.+?)\s{2,}([@\w-]+(?:\/[\w-]+)?)$/.exec(s);
    if (!match) { if (s) file=undefined; continue; }
    if (!file || match[3].length>70) continue;
    const unused = match[3] === "@typescript-eslint/no-unused-vars" &&
      /^['"]([a-zA-Z_$][\w$]{0,63})['"] is (?:defined|assigned a value) but never used/.exec(match[2]);
    items.push({file,line:Number(match[1]),rule:match[3],...(unused && {name:unused[1]})});
    if (items.length>=24) break;
  }
  return items;
}

// Use only the project's own lint suggestion, for the exact rule and location
// already reported by the CI build. Never return arbitrary replacement source.
function hookSuggestions(raw, issues, cwd) {
  try {
    const reports = JSON.parse(raw);
    for (const issue of issues) {
      if (issue.rule !== "react-hooks/exhaustive-deps") continue;
      const report = reports.find(r=>r.filePath===join(cwd,issue.file));
      const matches = report?.messages.filter(m=>m.ruleId===issue.rule && m.line===issue.line);
      if (matches?.length!==1) continue;
      const message=matches[0];
      if (!/ has (?:a )?missing dependenc(?:y|ies):/.test(message.message) || message.suggestions?.length!==1) continue;
      const fix=message.suggestions[0].fix;
      if (!fix || fix.text.length>400 || !/^\[[\w$., ]+\]$/.test(fix.text)) continue;
      const deps=fix.text.slice(1,-1).split(",").map(s=>s.trim());
      if (deps.length>15 || !deps.every(d=>/^[a-zA-Z_$][\w$]{0,62}(?:\.[a-zA-Z_$][\w$]{0,62}){0,3}$/.test(d))) continue;
      issue.suggestion={start:fix.range[0],end:fix.range[1],deps};
    }
  } catch { /* No matching, machine-readable suggestion. */ }
}

// Turbopack fetches font bytes over HTTP even when the stylesheet is cached.
// Only the disposable container's loopback exists (--network=none).
function serveFonts() {
  const available = new Set(readdirSync("/fonts").filter(name=>/^[a-f0-9]{64}\.woff2$/.test(name)));
  require("node:http").createServer((req,res)=>{
    const file = req.url.slice(1);
    if (req.method!=="GET" || !available.has(file)) return res.writeHead(404).end();
    res.writeHead(200,{"content-type":"font/woff2"});
    res.end(readFileSync(join("/fonts",file)));
  }).listen(39761,"127.0.0.1");
}

function verifiedFonts(cwd) {
  const dir = join(cwd,".next/static/media");
  if (!existsSync(dir)) return 0;
  const expected = new Set(readdirSync("/fonts").filter(name=>name.endsWith(".woff2")));
  const found = new Set();
  for (const file of readdirSync(dir).filter(name=>name.endsWith(".woff2")).slice(0,128)) {
    const hash = require("node:crypto").createHash("sha256").update(readFileSync(join(dir,file))).digest("hex");
    if (expected.has(hash+".woff2")) found.add(hash);
  }
  return found.size===expected.size ? found.size : 0;
}

// A workspace script can start another npm process with its own --cache or
// .npmrc. Route only its package operations through the prepared cache.
// The real CLI still performs the install, integrity checks and lifecycle.
// An archive extracted elsewhere has no node_modules. Only reconnect the
// prepared tree if the lock is byte-identical. Never replace an existing tree.
function linkArchive(root) {
  const {dirname}=require("node:path");
  for (let dir=process.cwd();dir.startsWith("/tmp/");dir=dirname(dir)) {
    const modules=join(dir,"node_modules");
    if (existsSync(modules)) return "installed";
    const lock=join(dir,"package-lock.json");
    if (!existsSync(lock)) continue;
    if (digest(lock)!==digest("/prepared/package-lock.json")) return "different";
    require("node:fs").symlinkSync(join(root,"node_modules"),modules,"dir");
    return "linked";
  }
  return "unlocked";
}

function nestedNpm(bin, root, cli, args) {
  const verb=cli==="npx" ? "exec" : args[0];
  if (["ci","install","i","exec","pack"].includes(verb)) {
    const end=args.indexOf("--");
    const pos=cli==="npx" ? 0 : verb==="exec" ? 1 : end<0 ? args.length : end;
    if (verb==="exec") {
      const flags=args.slice(pos);
      const spec=flags.find(v=>v.startsWith("--package="))?.slice(10) || flags.find(v=>!v.startsWith("-"));
      const tool=/^(esbuild|tsx|typescript|tsc|npm|vercel|pnpm|turbo|vite|rollup|tsup|ncc)(?:@\d{1,3}\.\d{1,3}\.\d{1,3})?$/.test(spec) ? spec : "other";
      const tree=linkArchive(root);
      if (tool==="vercel@59.25.4" && existsSync("/cli/node_modules/vercel/package.json")) {
        // npm exec keeps the archive as cwd while resolving the exact CLI
        // from the separately verified, read-only prefix.
        args.splice(pos,0,"--prefix=/cli");
        process.env.PATH="/cli/node_modules/.bin:"+process.env.PATH;
        process.env.NO_UPDATE_NOTIFIER="1";
        process.env.VERCEL_TELEMETRY_DISABLED="1";
      } else if (tree==="unlocked") process.env.npm_config_prefix=bin;
      require("node:fs").appendFileSync(join(bin,"tools"),tool+" "+tree+"\n");
    }
    // Explicit values keep npx from consuming the command as a flag argument.
    args.splice(pos,0,"--offline=true","--cache=/tmp/.npm","--audit=false","--fund=false");
    require("node:fs").appendFileSync(join(bin,"calls"),verb+"\n");
  }
  const p=spawnSync(cli==="npx" ? "/usr/local/bin/npx" : "/usr/local/bin/npm",args,{stdio:"inherit"});
  process.exit(p.status ?? 1);
}

function offlineTools(env,root) {
  const bin=mkdtempSync("/tmp/tools-");
  // For a partial export without a lock, expose the workspace binaries
  // as npm's global fallback. npm still resolves explicit version requests.
  require("node:fs").symlinkSync(join(root,"node_modules/.bin"),join(bin,"bin"),"dir");
  for (const cli of ["npm","npx"]) {
    const script='#!/bin/sh\nexec /usr/local/bin/node /review.cjs --nested '+bin+' '+root+' '+cli+' "$@"\n';
    writeFileSync(join(bin,cli),script,{mode:0o700,flag:"wx"});
  }
  env.PATH=bin+":"+env.PATH;
  return bin;
}

function exercise(profile, source = "/source", prepared = "/prepared", spawn = spawnSync) {
  let root = mkdtempSync(join(require("node:os").tmpdir(), "trial-"));
  let cwd = join(root, profile.member || "");
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", CI: "true", HUSKY: "0",
    GIT_CONFIG_NOSYSTEM: "1", npm_config_offline: "true", NEXT_TELEMETRY_DISABLED: "1" };
  const passed = [];
  let missingTests = false;
  const railway=profile.railway && require("/railway.cjs");
  let http, testFailure;
  if (railway) railway.configure(env,profile.railway);
  let server, fonts, calls, compiled;
  function nested() {
    if (!calls || !existsSync(join(calls,"calls"))) return {};
    try {
      const seen=new Set(readFileSync(join(calls,"calls"),"utf8").split("\n"));
      const tools=join(calls,"tools");
      const commands=existsSync(tools) ? readFileSync(tools,"utf8").trim().split("\n").slice(0,4)
        .filter(line=>/^(?:(?:esbuild|tsx|typescript|tsc|npm|vercel|pnpm|turbo|vite|rollup|tsup|ncc)(?:@\d{1,3}\.\d{1,3}\.\d{1,3})?|other) (?:installed|different|linked|unlocked)$/.test(line)) : [];
      return {...(commands.length && {commands}),nested:["ci","install","i","exec","pack"].filter(name=>seen.has(name))};
    } catch { return {}; }
  }
  const adjusted=[];
  function invoke(step, program, args, dir = cwd) {
    const child = spawn(program, args, { cwd: dir, env, encoding: "utf8", timeout: 150000, maxBuffer: 4000000 });
    if (child.error || child.status !== 0) {
      const out = String(child.stderr || "") + "\n" + String(child.stdout || "");
      const hosted=railway && ["test","test-db","migration"].includes(step)
        ? railway.testReason(out) || hostedFailure(out) : hostedFailure(out);
      const reason = child.error?.code === "ETIMEDOUT" ? "timeout" :
        hosted ? hosted :
        /next\/font|fonts\.googleapis\.com|Failed to fetch .{0,80} from Google Fonts/i.test(out) ? "fonts" :
        step === "test" && !child.error && child.status === 1 &&
          /^\s*No tests found(?:, exiting with code 1)?\s*$/im.test(out) ? "no-tests" :
        /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|ENOTCACHED|network socket disconnected/i.test(out) ? "network" :
        /missing.*env|environment variable|not configured|must be set|is required/i.test(out) ? "environment" :
        /MODULE_NOT_FOUND|Cannot find module|Cannot find package/i.test(out) ? "module" :
        /error TS\d{4}|Type error:/.test(out) ? "typescript" :
        /\[eslint\]|@typescript-eslint\//.test(out) ? "lint" : "exit";
      const matched = profile.probe && !child.error && ["tsc","typecheck","type-check","build"].includes(step) &&
        matchesDiagnostic(out,profile.probe);
      const lint = profile.probe && step==="build" && reason==="lint" ? lintLocations(out) : [];
      const files = [...new Set(lint.filter(i=>i.rule==="react-hooks/exhaustive-deps").map(i=>i.file))];
      if (profile.corrected && files.length && files.length<=8 &&
          existsSync(join(cwd,"node_modules/eslint/bin/eslint.js"))) {
        const scan=spawn("node",["node_modules/eslint/bin/eslint.js","--format","json","--",...files],
          {cwd,env,encoding:"utf8",timeout:90000,maxBuffer:4000000});
        if (!scan.error && [0,1].includes(scan.status)) hookSuggestions(scan.stdout,lint,cwd);
      }
      const codes = reason==="typescript" ? typeCodes(out) : [];
      const missingExports=codes.includes("TS2305") && profile.upgrades ? exportFailures(out,profile.upgrades) : [];
      throw Object.assign(new Error("step"), { step, reason, matched, lint, codes, missingExports });
    }
    return child.stdout;
  }
  try {
    cpSync(source, root, { recursive: true });
    const rehearsal=profile.rehearsal;
    if (rehearsal) {
      const mode=rehearsal.mode==="preview" ? "preview" : "production";
      Object.assign(env,{VERCEL:"1",VERCEL_ENV:mode,VERCEL_TARGET_ENV:mode,
        VERCEL_GIT_COMMIT_REF:rehearsal.ref,VERCEL_GIT_COMMIT_SHA:rehearsal.commit});
      if (rehearsal.removeBuild || rehearsal.removeInstall) {
        const file=join(cwd,"vercel.json");
        const config=JSON.parse(readFileSync(file,"utf8"));
        if (rehearsal.removeBuild && config.buildCommand!=="npm run build" ||
            rehearsal.removeInstall && config.installCommand!=="npm ci") throw new Error("Unconfirmed override");
        if (rehearsal.removeBuild) delete config.buildCommand;
        if (rehearsal.removeInstall) delete config.installCommand;
        writeFileSync(file,JSON.stringify(config));
      }
    }
    if (profile.git) {
      // Snapshot the candidate before dependency installation. No upstream or client history.
      for (const name of ["package-lock.json", join(profile.member, "package.json")])
        cpSync(join(prepared, name), join(root, name));
      const git = (...args) => invoke("git", "git", args, root);
      git("init", "--quiet");
      git("add", "-f", "--", ".");
      git("-c", "user.name=Vigie", "-c", "user.email=trial@localhost", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "snapshot");
      const paths=profile.standalone ? [] : ["--", "package-lock.json", profile.member + "/package.json"];
      git("archive", "--format=tar", "--output=" + join(root, ".git", "trial.tar"), "HEAD", ...paths);
      env.VERCEL_GIT_COMMIT_SHA = git("rev-parse","HEAD").trim();
      if (rehearsal) {
        const snapshot=join(root,".git","trial.tar");
        for (const name of ["package-lock.json",profile.member+"/package.json"]) {
          const content=invoke("git","tar",["-xOf",snapshot,"--",name],root);
          if (content!==readFileSync(join(prepared,name),"utf8")) throw Object.assign(new Error("archive"),{step:"git",reason:"metadata"});
        }
        if (profile.standalone) {
          // A separate build from the exported tree must not depend on an enclosing repository.
          const dest=mkdtempSync(join(require("node:os").tmpdir(),"export-"));
          invoke("git","tar",["-xf",snapshot,"-C",dest],root);
          if (existsSync(join(dest,".git"))) throw Object.assign(new Error("archive"),{step:"git",reason:"metadata"});
          root=dest;
          cwd=join(root,profile.member);
        }
        if (existsSync("/npm-cache/_cacache")) {
          cpSync("/npm-cache/_cacache","/tmp/.npm/_cacache",{recursive:true});
          // Nested installs can start with a clean npm environment. Carry the
          // disposable cache into that case through the container's HOME too.
          env.npm_config_cache="/tmp/.npm";
          writeFileSync("/tmp/.npmrc","offline=true\naudit=false\nfund=false\ncache=/tmp/.npm\n",{flag:"wx"});
          env.npm_config_userconfig="/tmp/.npmrc";
          env.npm_config_fetch_retries="0";
        }
      }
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
      const offlineCi=profile.git && profile.standalone && profile.rehearsal && existsSync("/npm-cache/_cacache");
      if (offlineCi) {
        invoke("offline-ci","npm",["ci","--offline","--ignore-scripts","--no-audit","--no-fund","--include=dev"],root);
        passed.push("offline-ci");
      } else cpSync(prepared, root, { recursive: true, verbatimSymlinks: true });
      if (profile.corrected) cpSync("/correction.tsx",join(cwd,profile.probe.file));
      if (profile.additional) cpSync("/additional",cwd,{recursive:true});
      const scripts = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts || {};
      const build = profile.standalone ? "build" : profile.git ? "vercel-build" : profile.custom ? "build:vercel" : "build";
      const missingBuild=(profile.custom || profile.git) && !scripts[build];
      if (profile.standalone && profile.git) {
        // Build only the internal dependencies reachable from the selected npm member.
        const members=new Map();
        for (const [member,entry] of Object.entries(JSON.parse(readFileSync(join(root,"package-lock.json"),"utf8")).packages || {})) {
          if (!/^[\w-]+(?:\/[\w-]+)+$/.test(member) || member.split("/").includes("node_modules") ||
              !existsSync(join(root,member,"package.json"))) continue;
          const pkg=JSON.parse(readFileSync(join(root,member,"package.json"),"utf8"));
          if (pkg.name && !entry.link) members.set(pkg.name,{pkg,member});
        }
        const visited=new Set([profile.member]);
        function prepare(pkg) {
          for (const name of Object.keys({...pkg.dependencies,...pkg.devDependencies,...pkg.optionalDependencies,...pkg.peerDependencies})) {
            const dep=members.get(name);
            if (!dep || visited.has(dep.member)) continue;
            visited.add(dep.member);
            prepare(dep.pkg);
            if (dep.pkg.scripts?.build) invoke("workspace","npm",["run","build"],join(root,dep.member));
          }
        }
        prepare(JSON.parse(readFileSync(join(cwd,"package.json"),"utf8")));
      }
      if (profile.fontCache) {
        const version = JSON.parse(readFileSync(join(cwd,"node_modules/next/package.json"),"utf8")).version;
        const turbo = !scripts[build].includes("--webpack") && (parseInt(version)>=16 || scripts[build].includes("--turbo"));
        env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES = turbo ? "/fonts/turbo.cjs" : "/fonts/sheets.cjs";
        if (turbo) server = require("node:child_process").spawn("node",["/review.cjs","--fonts"],{env,stdio:"ignore"});
      }
      // Match the dedicated check in the Vercel worker. A Next build can fail before type checking.
      if (profile.probe?.rule === "zod4" && existsSync(join(cwd,"tsconfig.json")) &&
          existsSync(join(cwd,"node_modules/typescript/bin/tsc"))) {
        invoke("tsc", "node", ["node_modules/typescript/bin/tsc","--noEmit","--incremental","false","--pretty","false"]);
        passed.push("tsc");
      }
      if (profile.probe?.rule === "unused-import" && existsSync(join(cwd,"node_modules/eslint/bin/eslint.js"))) {
        const scan = spawn("node", ["node_modules/eslint/bin/eslint.js","--format","json","--",profile.probe.file],
          {cwd, env, encoding:"utf8", timeout:90000, maxBuffer:4000000});
        const evidence = !scan.error && [0,1].includes(scan.status) && lintEvidence(scan.stdout,profile.probe);
        if (evidence === "matched") throw Object.assign(new Error("lint"),{step:"eslint",reason:"lint",matched:true});
        if (profile.corrected && evidence === "clear") passed.push("eslint");
      }
      for (const step of ["typecheck", "type-check", "test", build]) {
        if (!Object.hasOwn(scripts, step)) continue;
        if (step === "test" && /no test specified/i.test(scripts[step])) continue;
        if (step==="vercel-build" && profile.git && rehearsal && env.npm_config_cache) calls=offlineTools(env,root);
        if (profile.railway==="adonis" && step==="test") {
          try {
            invoke("test-db","node",["ace","migration:run","--force"]);
            passed.push("test-db");
          } catch (error) {
            // Preserve a setup failure even when the compiled service can start.
            testFailure=error;
            continue;
          }
        }
        if (profile.railway==="adonis" && step==="build") {
          railway.selectDatabase(env,"trial");
          env.NODE_ENV="development";
        }
        try { invoke(step, railway && step==="build" ? "pnpm" : "npm", ["run", step]); }
        catch(error) {
          // A correction is a diagnostic only. Keep the missing suite visible,
          // and never turn this fallback into a successful installation check.
          if (railway && step==="test") {
            // Still inspect the production build. A failed suite remains blocking.
            if (error.reason==="no-tests") missingTests=true;
            else testFailure=error;
            continue;
          }
          if (profile.probe && step === "test" && error.reason === "no-tests" && scripts[build]) {
            missingTests = true;
            continue;
          }
          if (step === build && build !== "build" && scripts.build && scripts.build !== scripts[build]) {
            try { invoke("build", "npm", ["run","build"]); passed.push("build"); } catch { /* Preserve the original hosting failure. */ }
          }
          throw error;
        }
        if (profile.fontCache && step===build) {
          fonts=verifiedFonts(cwd);
          if (!fonts) throw Object.assign(new Error("fonts"),{step,reason:"fonts"});
        }
        passed.push(step);
      }
      if (railway && passed.includes("build")) {
        // Optional transfer to an offline Railpack build. No writable host
        // directory, database, dependency tree or credentials in the archive.
        if(profile.packAdonis && profile.railway==="adonis" && !testFailure) {
          const pack=spawnSync("/usr/bin/tar",["-czf","-","--exclude=node_modules","--exclude=.env*",
            "--exclude=.npmrc","--exclude=.git","--exclude=*.key","--exclude=*.pem","--exclude=*.p12","."],
            {cwd:join(cwd,"build"),env:{PATH:"/usr/bin:/bin"},maxBuffer:5_000_000,timeout:30000});
          if(pack.status===0 && !pack.error) compiled={archive:pack.stdout.toString("base64"),server:digest(join(cwd,"build/bin/server.js"))};
        }
        http=railway.start(profile.railway,cwd,env,invoke,passed);
        // Return the independent startup proof and the test failure together.
      }
      if (missingBuild) {
        const compiler=[cwd,root].map(dir=>join(dir,"node_modules/typescript/bin/tsc")).find(file=>existsSync(file));
        if (!profile.git || !profile.standalone || !compiler || !existsSync(join(cwd,"tsconfig.json")))
          throw Object.assign(new Error("Missing build script"),{step:build,reason:"missing"});
        // An independent JS emission is useful on services that only expose
        // vercel-build. Never count it as a successful provider command.
        let output;
        const flags=[];
        while (true) {
          output=mkdtempSync(join(require("node:os").tmpdir(),"emit-"));
          try {
            invoke("emit","node",[compiler,"--project","tsconfig.json","--noEmit","false","--noEmitOnError",
              "--emitDeclarationOnly","false","--outDir",output,"--pretty","false",...flags]);
            break;
          } catch (error) {
            // Only adapt output settings. Preserve every diagnostic from the application.
            if (!error.codes?.length || error.codes.some(c=>adjusted.includes(c) || !["TS5096","TS6059"].includes(c)))
              throw error;
            for (const code of error.codes) {
              if (code==="TS5096") flags.push("--rewriteRelativeImportExtensions");
              if (code==="TS6059") flags.push("--rootDir",root);
              adjusted.push(code);
            }
          }
        }
        const js=readdirSync(output,{recursive:true}).filter(name=>/\.[cm]?js$/.test(name) &&
          require("node:fs").statSync(join(output,name)).size>0);
        if (!js.length) throw Object.assign(new Error("No JS"),{step:"emit",reason:"empty"});
        passed.push("emit");
      }
    }
    const checks=[];
    if (profile.corrected && profile.check && passed.includes("build")) {
      const probe=(kind,data={})=>{
        const result=spawn("node",["/behavior.cjs",kind,JSON.stringify(data)],{
          cwd,env,timeout:25000,stdio:"ignore"
        });
        checks.push({kind,status:result.error ? "unknown" : result.status===0 ? "passed" : result.status===1 ? "failed" : "unknown"});
      };
      if (profile.probe.rule==="zod4") {
        probe("schemaCheck",profile.probe);
        if (existsSync(join(cwd,".next/BUILD_ID"))) probe("nextPage");
      } else {
        if (existsSync(join(cwd,"build/index.html"))) probe("reactPage");
        if (profile.memo) probe("listCheck",profile.memo);
      }
    }
    const fingerprints=profile.requireBuild ? {manifestHash:digest(join(cwd,"package.json")),
      lockHash:digest(join(root,profile.pnpm?"pnpm-lock.yaml":"package-lock.json"))} : {};
    return { passed, ...(compiled && {compiled}), ...(http && {http}), ...(testFailure && {testFailed:true,step:testFailure.step,reason:testFailure.reason,
        ...(testFailure.codes?.length && {codes:testFailure.codes})}), ...nested(), ...(adjusted.length && {adjusted}), ...fingerprints, ...(checks.length && {checks}), ...(fonts && {fonts}), ...(missingTests && {missingTests:true}), node: process.versions.node };
  } catch (error) {
    return { passed, ...(http && {http}), ...(testFailure && {testFailed:true}), ...nested(), ...(adjusted.length && {adjusted}), ...(error.codes?.length && {codes:error.codes}), ...(error.missingExports?.length && {missingExports:error.missingExports}), ...(error.lint?.length && {lint:error.lint}), ...(missingTests && {missingTests:true}), step: error.step || "setup", reason: error.reason || "exit", ...(error.matched && {matched:true}), node: process.versions.node };
  } finally { server?.kill(); }
}
module.exports = { exercise, typeCodes, exportFailures, hostedFailure, matchesDiagnostic, lintEvidence, lintLocations, hookSuggestions, verifiedFonts };
if (require.main === module) {
  if (process.argv[2]==="--fonts") serveFonts();
  else if (process.argv[2]==="--nested") nestedNpm(process.argv[3],process.argv[4],process.argv[5],process.argv.slice(6));
  else console.log(JSON.stringify(exercise(JSON.parse(process.argv[2]))));
}
