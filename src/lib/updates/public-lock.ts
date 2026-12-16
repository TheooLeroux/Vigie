import { parse } from "yaml";

export function publicLock(raw: string) {
  try {
    if (!raw.trimStart().startsWith("{")) {
      // Package names like "write-file:" are YAML keys, not local URLs.
      // Only accept a single importer and integrity-pinned registry artifacts.
      const lock = parse(raw,{maxAliasCount:20,uniqueKeys:true});
      if (String(lock?.lockfileVersion)!=="9.0" || Object.keys(lock.importers||{}).join()!=="." ||
          !Object.keys(lock.packages||{}).length || lock.patchedDependencies) return false;
      const importer=lock.importers["."];
      for (const section of ["dependencies","optionalDependencies","devDependencies"]) {
        for(const entry of Object.values(importer[section]||{}) as {version:string}[]) {
          if (typeof entry.version!=="string" || /[:\\]/.test(entry.version)) return false;
        }
      }
      return Object.entries(lock.packages).every(([name,pkg])=>{
        const r=(pkg as {resolution?:Record<string,string>}).resolution;
        return /^(?:@[\w.-]+\/)?[\w.-]+@[^:/\\]+$/.test(name) && !!r &&
          Object.keys(r).every(k=>k==="integrity" || k==="tarball") &&
          /^sha(?:1|256|384|512)-[a-zA-Z0-9+/]+=*$/.test(r.integrity) &&
          (!r.tarball || /^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@._%+/-]+$/.test(r.tarball));
      });
    }
    const lock = JSON.parse(raw);
    if (!lock.packages || ![2,3].includes(lock.lockfileVersion)) return false;
    for (const pkg of Object.values(lock.packages) as {resolved?:string;link?:boolean}[]) {
      if (pkg.resolved && !(pkg.link && /^[\w-]+(?:\/[\w-]+)*$/.test(pkg.resolved)) &&
          !/^https:\/\/registry\.npmjs\.org\/[a-zA-Z0-9@._%+/-]+$/.test(pkg.resolved)) return false;
    }
    return true;
  } catch { return false; }
}
