import { parse } from "@babel/parser";
import { validateGoogleFontFunctionCall } from "next/dist/compiled/@next/font/dist/google/validate-google-font-function-call";
import { getFontAxes } from "next/dist/compiled/@next/font/dist/google/get-font-axes";
import { getGoogleFontsUrl } from "next/dist/compiled/@next/font/dist/google/get-google-fonts-url";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Derive only public catalog queries from literal next/font/google declarations.
// Never run project code, follow a redirect or accept a URL from a build log.
export function fontQueries(source:string) {
  const urls = new Set<string>();
  if (!source.includes("next/font/google") || source.length > 256000) return [];
  const program = parse(source,{sourceType:"module",plugins:["typescript","jsx"]}).program;
  const names = new Map<string,string>();
  for (const n of program.body) {
    if (n.type !== "ImportDeclaration" || n.source.value !== "next/font/google") continue;
    for (const s of n.specifiers) {
      if (s.type === "ImportSpecifier" && s.imported.type === "Identifier")
        names.set(s.local.name,s.imported.name);
    }
  }
  for (const s of program.body) {
    const n = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (n?.type !== "VariableDeclaration") continue;
    for (const {init} of n.declarations) {
      if (init?.type !== "CallExpression" || init.callee.type !== "Identifier" || init.arguments.length > 1) continue;
      const name = names.get(init.callee.name);
      if (!name || !/^[A-Z][A-Za-z0-9_]{0,80}$/.test(name)) continue;
      const arg = init.arguments[0];
      if (arg && arg.type !== "ObjectExpression") continue;
      const options: Record<string,unknown> = {preload:false};
      let valid = true;
      for (const p of arg?.properties ?? []) {
        if (p.type !== "ObjectProperty" || p.computed || p.key.type !== "Identifier") {valid=false; break;}
        const key = p.key.name;
        if (!["weight","style","display","axes"].includes(key)) continue;
        const v = p.value;
        if (v.type === "StringLiteral") options[key] = v.value;
        else if (v.type === "ArrayExpression" && v.elements.length <= 12 && v.elements.every(e=>e?.type === "StringLiteral"))
          options[key] = v.elements.map(e=>e?.type === "StringLiteral" ? e.value : "");
        else valid=false;
      }
      if (!valid) continue;
      try {
        const f = validateGoogleFontFunctionCall(name,options);
        const url = getGoogleFontsUrl(f.fontFamily,getFontAxes(f.fontFamily,f.weights,f.styles,f.selectedVariableAxes),f.display);
        if (/^https:\/\/fonts\.googleapis\.com\/css2\?family=[\w+.,@;:-]{1,300}&display=(swap|auto|optional|block|fallback)$/.test(url))
          urls.add(url);
      } catch { /* Let the project compiler report unsupported options. */ }
    }
  }
  return [...urls];
}

const agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36";
export async function prepareFonts(root:string, files:string[], work:string, request = fetch) {
  const sources = files.filter(f=>/^[\w@()/-][\w.@()/-]*\.[jt]sx?$/.test(f) &&
    !f.split("/").some(part=>[".","..","node_modules"].includes(part)))
    .sort((a,b)=>Number(!/layout|font/i.test(a))-Number(!/layout|font/i.test(b))).slice(0,400);
  const urls = new Set<string>();
  for (const f of sources) {
    const path = join(root,f);
    if ((await stat(path)).size > 256000) continue;
    const source = await readFile(path,"utf8");
    try { for (const url of fontQueries(source)) urls.add(url); } catch { /* Unrelated syntax. */ }
    if (urls.size > 6) return;
  }
  if (!urls.size) return;
  const signal = AbortSignal.timeout(45000);
  let budget = 16000000;
  async function bytes(url:string, max:number) {
    const res = await request(url,{signal,redirect:"error",credentials:"omit",headers:{"user-agent":agent}});
    if (!res.ok || !res.body) throw Error("Font unavailable");
    const chunks = [];
    for await (const chunk of res.body) {
      if ((budget-=chunk.length)<0 || (max-=chunk.length)<0) throw Error("Font size");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  const dir = join(work,"fonts");
  await mkdir(dir,{mode:0o755});
  const sheets:Record<string,string> = {};
  const filesByUrl = new Map<string,string>();
  for (const url of urls) {
    const css = (await bytes(url,256000)).toString();
    const matches = [...css.matchAll(/url\(([^)]+)\)/g)].map(m=>m[1]);
    if (!matches.length || matches.some(u=>!/^https:\/\/fonts\.gstatic\.com\/s\/[a-z0-9]+\/v\d+\/[\w-]{1,250}\.woff2$/.test(u)))
      throw Error("Unknown font source");
    let local = css;
    for (const u of new Set(matches)) {
      if (!filesByUrl.has(u)) {
        if (filesByUrl.size>=64) throw Error("Font limit");
        const data = await bytes(u,2000000);
        if (data.toString("ascii",0,4)!=="wOF2" || data.readUInt32BE(8)!==data.length) throw Error("Invalid WOFF2");
        const file = createHash("sha256").update(data).digest("hex")+".woff2";
        await writeFile(join(dir,file),data);
        filesByUrl.set(u,file);
      }
      local = local.replaceAll(u,"/fonts/"+filesByUrl.get(u));
    }
    sheets[url]=local;
  }
  await writeFile(join(dir,"sheets.cjs"),"module.exports = "+JSON.stringify(sheets));
  const turbo = JSON.stringify(sheets).replaceAll("/fonts/","http://127.0.0.1:39761/");
  await writeFile(join(dir,"turbo.cjs"),"module.exports = "+turbo);
  return dir;
}
