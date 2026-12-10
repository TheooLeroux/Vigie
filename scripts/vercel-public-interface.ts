import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Parser } from "htmlparser2";
import { readStaticFile } from "../src/lib/updates/vercel-static";
import { generatedRoutes } from "../src/lib/updates/vercel-astro";
import type { PreviewApi } from "../src/lib/updates/preview-provider";
import { MissingAccess } from "./vercel-component-data";

const asset = /\.(?:m?js|css|svg|ico|png|jpe?g|gif|webp|avif|woff2?|ttf|webmanifest)$/i;
const htmlPage = (body: Buffer) => /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(body.subarray(0,512).toString());
export async function publicHomepage(origin: URL) {
  let bytes;
  try { bytes=await readStaticFile(origin,16_000_000); } catch { throw new MissingAccess("Page d’accueil publique indisponible."); }
  if (!htmlPage(bytes)) throw new MissingAccess("Aucune page HTML sur la racine publique.");
  return bytes;
}
export async function publishedInterface(root: string, origin: URL, api: PreviewApi, deployment: string, framework: string | null, home: Buffer) {
  // This component deliberately covers public responses only. It is never a full application backup.
  let routes = ["/"], routesFromBuild = false;
  if (framework === "astro") {
    const events = await api("/v3/deployments/"+deployment+"/events?direction=forward&limit=1000");
    try { routes=generatedRoutes(events); routesFromBuild=true; } catch { /* The manifest will identify the homepage-only scope. */ }
  }
  const queue = new Map<string,{url:URL;page:boolean}>();
  const publicPaths = origin.hostname === "www.epicdmc.com"
    ? /^\/(?:discover-epic|services|destinations|weddings|sustainability|contact|legal|privacy|cookies)$/
    : origin.hostname === "www.reborn-stud.io" ? /^\/(?:projets\/[a-z0-9-]+|confidentialite|mentions-legales)$/ : null;
  const external = new Set<string>(), missing = new Set<string>();
  let omitted = 0, bytes = 0, pages = 0, assets = 0;
  for (const route of routes) {
    const prefix = route === "/" ? "" : route.slice(1).replace(/\/$/,"") + "/";
    queue.set(prefix+"index.html",{url:new URL("/"+prefix,origin),page:true});
  }
  const remember = (ref: string, parent: URL) => {
    if (!ref || /^(?:data:|blob:|#)/i.test(ref)) return;
    let u; try { u=new URL(ref,parent); } catch { omitted++; return; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) { omitted++; return; }
    if (u.origin !== origin.origin) { external.add(u.hostname); return; }
    const name=u.pathname.slice(1);
    if (!asset.test(name) || !/^[a-zA-Z0-9_()[\].@%/-]+$/.test(name) ||
        name.split("/").some(part=>!part || part.startsWith(".")) || /%(?:2f|5c|00)/i.test(name) ||
        [...u.searchParams.keys()].some(k=>k !== "dpl" && k !== "v" && k !== "ver")) { omitted++; return; }
    if (queue.has(name)) { if (queue.get(name)!.url.search !== u.search) omitted++; return; }
    if (queue.size >= 450) { omitted++; return; }
    queue.set(name,{url:u,page:false});
  };
  const css = (content:string,parent:URL) => {
    for (const m of content.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/gi))
      remember((m[1]??m[2]??m[3]).trim(),parent);
    for (const m of content.matchAll(/@import\s+["']([^"']+)["']/gi)) remember(m[1],parent);
  };
  for (const [name,{url,page}] of queue) {
    if (bytes >= 150_000_000) { omitted++; continue; }
    let body;
    try { body=name === "index.html" ? home : await readStaticFile(url,16_000_000); }
    catch { if (name==="index.html") throw new MissingAccess("Page d’accueil publique indisponible."); missing.add(name); continue; }
    const html=htmlPage(body);
    if (page !== html) {
      if (name==="index.html") throw new MissingAccess("Aucune page HTML sur la racine publique.");
      missing.add(name); continue;
    }
    const dst=join(root,"site",...name.split("/"));
    await mkdir(dirname(dst),{recursive:true}); await writeFile(dst,body,{mode:0o600,flag:"wx"});
    bytes+=body.length;
    if (page) {
      pages++;
      let style=false;
      const parser=new Parser({
        onopentag(tag,a) {
          if (publicPaths && name === "index.html" && tag === "a" && a.href) {
            const link = URL.parse(a.href, url);
            if (link?.origin === origin.origin && !link.username && !link.password && !link.search && publicPaths.test(link.pathname)) {
              const file = link.pathname.slice(1) + "/index.html";
              if (!queue.has(file) && queue.size < 450) queue.set(file, { url: link, page: true });
            }
          }
          if (tag==="style") style=true;
          if (a.style) css(a.style,url);
          if (tag==="script" || tag==="img" || tag==="source" || tag==="video" || tag==="audio") { if (a.src) remember(a.src,url); }
          if (tag==="video" && a.poster) remember(a.poster,url);
          if (tag==="link" && /stylesheet|icon|preload|manifest/i.test(a.rel||"")) remember(a.href,url);
          if (a.srcset && !a.srcset.includes("data:")) for (const candidate of a.srcset.split(",")) remember(candidate.trim().split(/\s+/)[0],url);
        },ontext(value){if(style)css(value,url);},onclosetag(tag){if(tag==="style")style=false;}
      }); parser.end(body.toString("utf8"));
    } else { assets++; if (name.endsWith(".css")) css(body.toString("utf8"),url); }
  }
  return { scope:"Public HTML and directly referenced same-origin assets. Server functions, runtime requests and databases are outside this component.",
    origin:origin.origin,routesFromBuild,pages,assets,bytes,missing:[...missing],omitted,external:[...external].sort() };
}
