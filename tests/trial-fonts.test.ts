import "./auth-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fontQueries, prepareFonts } from "../src/lib/updates/trial-fonts";

const src = 'import {Inter as body} from "next/font/google"; export const abc=body({subsets:["latin"],variable:"--body",weight:["400","700"]})';
const query="https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap";
test("Seules les déclarations littérales du catalogue Next génèrent une requête de police",()=>{
  assert.deepEqual(fontQueries(src),[query]);
  for (const bad of [src.replace("Inter","OtherName"),src.replace("next/font/google","example"),
    src.replace('"400"', "dynamic"),src.replace('"400"', '"https://example.com"'),src.replace("weight:", "...opts, weight:")])
    assert.deepEqual(fontQueries(bad),[]);
});

test("Le cache de polices refuse les redirections, les domaines tiers et les fichiers invalides",async()=>{
  for (const mode of ["valid","invalid","domain","redirect"]) {
    const work=mkdtempSync(join(tmpdir(),"fonts-trial-"));
    try {
      writeFileSync(join(work,"layout.tsx"),src);
      const remote="https://fonts.gstatic.com/s/inter/v12/abc.woff2";
      const requests:string[]=[];
      const bytes=Buffer.alloc(64);
      bytes.write("wOF2");
      bytes.writeUInt32BE(64,8);
      const cache = prepareFonts(work,["layout.tsx"],work,async(url,init)=>{
        requests.push(String(url));
        assert.equal(init?.redirect,"error");
        assert.equal(init?.credentials,"omit");
        if (mode==="redirect") return Response.redirect("https://example.com");
        if (url===query) return new Response("@font-face { src: url("+(mode==="domain"?"https://example.com/a.woff2":remote)+"); }");
        return new Response(mode==="invalid"?"not a font":bytes);
      });
      if (mode==="valid") {
        const dir=await cache;
        const file=readdirSync(dir!).find(f=>f.endsWith(".woff2"))!;
        assert.deepEqual(readFileSync(join(dir!,file)),bytes);
        for (const name of ["turbo.cjs","sheets.cjs"]) {
          const css=readFileSync(join(dir!,name),"utf8");
          assert.ok(css.includes(file));
          assert.ok(!css.includes(remote));
        }
      } else await assert.rejects(cache);
      assert.deepEqual(requests,mode==="valid"||mode==="invalid"?[query,remote]:[query]);
    } finally {rmSync(work,{recursive:true,force:true});}
  }
});
