import { ApiError } from "../http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UpdateTarget, UpdateResult } from "./types";
import { readSharedSource } from "./shared-lock-preflight";
import { inspectSharedLock, lockNameFor } from "./shared-lock";
import { scanNodeSources, sameScopedFinding, securityCheck, requireZeroFinalFindings } from "./security";
import { runCommand } from "./process";
import { finishAssessment } from "./assessment";
import { recordProjectRepair } from "./project-repair";
import { publishNpmProposal } from "./npm-publication";
import { fingerprint, ProposalJournal } from "./npm-proposal";

export async function maintainSharedLock(target: UpdateTarget, result: UpdateResult, assessment: boolean) {
  const expected = target.sharedLock!;
  const work = await mkdtemp(join(tmpdir(),"vigie-shared-update-"));
  try {
    const { source, names, profile, initial, release } = await readSharedSource(target,expected.commit,work);
    if (profile.member !== expected.member || profile.deployment !== expected.deployment ||
        (expected.lockHash && profile.lockHash !== expected.lockHash) || profile.manager !== expected.manager)
      throw new Error("Les sources du workspace ont changé depuis le précontrôle.");
    const lockName = lockNameFor(profile.manager);
    const before = await scanNodeSources(source,[""],names);
    const out = join(work,"validated");
    await mkdir(out);
    const mounts: string[] = [];
    for (const file of ["package.json",lockName]) {
      const path = join(out,file);
      await writeFile(path,""); await chmod(path,0o666);
      mounts.push("--mount","type=bind,source=" + path + ",target=/out/" + file);
    }
    await runCommand("docker",["run","--rm","--init","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges",
      "--pids-limit=512","--cpus=2","--memory=5g","--user","node","--tmpfs","/tmp:rw,exec,size=4g",
      "--mount","type=bind,readonly,source=" + source + ",target=/source",
      "--mount","type=bind,readonly,source=" + join(process.cwd(),"scripts/shared-lock-candidate.cjs") + ",target=/worker.cjs",
      ...mounts,"-e","HOME=/tmp","-e","CI=true","-e","VIGIE_SHARED_LOCK=" + JSON.stringify(profile),
      "node:" + profile.node + "-bookworm","node","/worker.cjs"],{
        timeout:75*60_000,
        failureDiagnostic(lines) {
          const step = lines.map(line => /^VIGIE_WORKSPACE_STEP (npm|pnpm) (update|ci|install|run (?:typecheck|type-check|test|build|vercel-build))(?: (VERCEL_PROJECT_SETTINGS|GIT_METADATA|ENV_REQUIRED|ERESOLVE|EBADENGINE|ENOSPC|EACCES|EROFS|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ERR_PNPM_[A-Z_]{1,60}|TS\d{4,5}|P10[01]\d))?$/.exec(line)).find(Boolean);
          if (step) return "Échec du contrôle workspace " + step[1] + " " + step[2] + (step[3] ? " (" + step[3] + ")" : "") + ".";
        },
      }).catch(async error => {
        if (!assessment && target.provider === "vercel" && error instanceof Error &&
            error.message === "Échec du contrôle workspace npm run vercel-build (GIT_METADATA).") {
          const scripts = JSON.parse(initial.manifest).scripts;
          const file = /^node (scripts\/[\w-]+\.(?:mjs|cjs|js))$/.exec(scripts?.["vercel-build"] || "")?.[1];
          const path = file && [profile.member, file].filter(Boolean).join("/");
          if (path && names.includes(path)) {
            const code = await readFile(join(source, path), "utf8");
            if (["git", "archive", "HEAD", "--show-toplevel"].every(word =>
              code.includes("'" + word + "'") || code.includes('"' + word + '"'))) {
              throw new ApiError(await recordProjectRepair(target, expected.commit, "archive"));
            }
          }
        }
        throw error;
      });
    const best = {manifest:await readFile(join(out,"package.json"),"utf8"),lock:await readFile(join(out,lockName),"utf8")};
    const changed = fingerprint(initial) !== fingerprint(best);
    let remaining = before;
    if (changed) {
      await writeFile(join(source,profile.member,"package.json"),best.manifest);
      await writeFile(join(source,lockName),best.lock);
      await inspectSharedLock(source,names,profile.manager,profile.member,false);
      remaining = await scanNodeSources(source,[""],names);
    }
    const check = securityCheck("OSV","candidate",lockName,remaining);
    if (remaining.length && remaining.every(f => before.some(b => sameScopedFinding(b,f)))) {
      check.status = "warning"; check.blockers = undefined;
      check.npmRetained = remaining.map(f => ({ ...f, explanation: "Même version et même alerte dans le verrou de départ." }));
      check.message = "Les alertes conservées existaient déjà dans le verrou de production.";
    }
    result.checks = [securityCheck("OSV","before",lockName,before),check];
    requireZeroFinalFindings([result]);
    if (assessment) { finishAssessment(result,changed ? ["Verrou partagé " + profile.manager + " de " + profile.name] : []); return; }
    if (changed) {
      const journal = new ProposalJournal(":memory:",target.id);
      try {
        journal.save("build:" + fingerprint(best),{files:best});
        const receipt = await publishNpmProposal({target, source, names, previousId:profile.deployment, previousArchive:!!release,
          commit:profile.commit,node:profile.node,initial,best,journal,lockName,pnpmVersion:profile.pnpm,workspace:profile});
        if (!("deploymentId" in receipt)) throw new Error("Déploiement du workspace non confirmé.");
        result.deploymentId = receipt.deploymentId;
        if (receipt.databaseChecks) (result.checks ??= []).push(...receipt.databaseChecks);
      } finally { journal.close(); }
    }
    result.stage = "completed";
    result.message = changed ? "Verrou partagé validé et publié sur le seul service sélectionné." : "Aucune amélioration du verrou partagé dans les plages déclarées.";
  } finally { await rm(work,{recursive:true,force:true}); }
}
