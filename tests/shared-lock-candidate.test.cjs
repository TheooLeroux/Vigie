const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {join,basename} = require("node:path");
const {tmpdir} = require("node:os");
const {main, orderedMembers} = require("../scripts/shared-lock-candidate.cjs");

test("les bibliothèques du workspace sont construites avant leurs consommateurs", () => {
  const members = ["apps/api","packages/shared"];
  const manifests = new Map([[members[0],{name:"api",dependencies:{shared:"*"}}],[members[1],{name:"shared"}]]);
  assert.deepEqual(orderedMembers(members, manifests), [members[1], members[0]]);
});
for (const manager of ["npm","pnpm"]) test("Reprise d’une combinaison incompatible avec " + manager,() => {
  const parent = fs.mkdtempSync(join(tmpdir(),"vigie-shared-test-"));
  const source = join(parent,"source"), output = join(parent,"out");
  const lock = manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml";
  const member = "apps/api", sibling = "packages/shared";
  const profile = {manager,member,name:"@test/api",members:[member,sibling],pnpm:"11.23.0"};
  const write = (p,value) => fs.writeFileSync(p,JSON.stringify(value));
  try {
    for (const dir of [join(source,member),join(source,sibling),output]) fs.mkdirSync(dir,{recursive:true});
    write(join(source,"package.json"),{private:true});
    write(join(source,member,"package.json"),{name:profile.name,scripts:{test:"mock","vercel-build":"mock",build:"mock"},dependencies:{good:"^1",bad:"^1"}});
    write(join(source,sibling,"package.json"),{name:"@test/shared",scripts:{test:"mock"}});
    write(join(source,lock),[]);
    if (manager === "pnpm") write(join(source,"pnpm-workspace.yaml"),{packages:["apps/*","packages/*"]});
    let siblingChecks = 0;
    const spawn = (_program,args,{cwd}) => {
      if (args.includes("update")) {
        const existing = JSON.parse(fs.readFileSync(join(cwd,lock),"utf8"));
        write(join(cwd,lock),[...new Set([...existing,...args.filter(a=>["good","bad"].includes(a))])]);
      } else if (args.includes("test") && basename(cwd) === "shared") {
        siblingChecks++;
        if (JSON.parse(fs.readFileSync(join(cwd,"../..",lock),"utf8")).includes("bad")) return {status:1};
      }
      return {status:0};
    };
    main(profile,{source,output,spawn});
    assert.ok(siblingChecks >= 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(output,lock),"utf8")),["good"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(source,lock),"utf8")),[]);
  } finally { fs.rmSync(parent,{recursive:true,force:true}); }
});
