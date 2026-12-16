import { createHash } from "node:crypto";

export const fingerprint=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Include revisions and scopes, never environment values. Ordering of the
// provider's response is not a configuration change.
export function environmentFingerprint(project:any, since?:number){
  const revision=project?.updatedAt;
  if (!project?.id || !Number.isSafeInteger(revision) || revision<=0 || !Array.isArray(project.env) ||
      since!==undefined && (!Number.isFinite(since) || revision>since)) return;
  const env:string[]=[];
  for(const entry of project.env){
    if (!Array.isArray(entry?.target) || !entry.id || !entry.key) return;
    if (!entry.target.some((t:string)=>t==="production" || t==="preview")) continue;
    const updated=entry.updatedAt??entry.createdAt;
    if (!Number.isSafeInteger(updated) || updated<=0 || since!==undefined && updated>since) return;
    env.push(fingerprint([entry.id,entry.key,entry.type,updated,[...entry.target].sort(),entry.gitBranch]));
  }
  return fingerprint([project.id,revision,project.link?.repoId,project.rootDirectory,project.framework,
    project.nodeVersion,project.installCommand,project.buildCommand,project.outputDirectory,
    project.autoExposeSystemEnvs,project.serverlessFunctionRegion,project.ssoProtection?.deploymentType,
    project.resourceConfig,project.defaultResourceConfig,env.sort()]);
}
