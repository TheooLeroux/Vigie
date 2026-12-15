import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Versions } from "./catalog-lock";
import type { PackageIdentity } from "./advisories";

// Never pass through package manager output. Only identify known direct versions.
export function ageRefusals(text:string,versions:Versions){
  if(!text.includes("ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION"))return [];
  const matches=text.matchAll(/^\s*((?:@[\w.-]+\/)?[\w.-]+)@(\d+\.\d+\.\d+) was published at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z), within the minimumReleaseAge cutoff/gm);
  return [...matches].flatMap(([,name,v,date])=>Object.hasOwn(versions,name) && versions[name]===v && Number.isFinite(Date.parse(date))?
    [{name,version:v,published:date}]:[]).slice(0,12);
}

// Exact engine commit from the public lock. This file is only executed in the
// offline Linux container. No project URL or credentials are accepted.
export async function prepareSchemaEngine(work:string,packages:PackageIdentity[],request=fetch){
  const commits=packages.filter(p=>p.name==="@prisma/engines-version").map(p=>p.version.split(".").at(-1)!);
  if(commits.length!==1 || !/^[a-f0-9]{40}$/.test(commits[0]) || process.arch!=="x64")return;
  const url="https://binaries.prisma.sh/all_commits/"+commits[0]+"/debian-openssl-3.0.x/schema-engine";
  const signal=AbortSignal.timeout(45000);
  async function bytes(suffix:string,limit:number){
    const res=await request(url+suffix,{redirect:"error",signal});
    if(!res.ok || !res.body)throw Error();
    const parts=[];
    for await(const part of res.body){
      if((limit-=part.length)<0)throw Error();
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
  const [compressed,expected]=await Promise.all([bytes(".gz",24000000),bytes(".sha256",512)]);
  const raw=gunzipSync(compressed,{maxOutputLength:80000000});
  if(raw.readUInt32BE(0)!==0x7f454c46 || createHash("sha256").update(raw).digest("hex")!==expected.toString().split(/\s+/)[0])throw Error();
  const file=join(work,"schema-engine");
  await writeFile(file,raw,{mode:0o555,flag:"wx"});
  return file;
}
