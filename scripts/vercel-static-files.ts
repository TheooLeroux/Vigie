import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";
import { generatedRoutes } from "../src/lib/updates/vercel-astro";
import { archiveTree } from "../src/lib/updates/vercel-archive-source";
import { readStaticFile, StaticFileUnavailable } from "../src/lib/updates/vercel-static";
import type { PreviewApi } from "../src/lib/updates/preview-provider";

export class OutsideProfile extends Error {}
export const sha = (bytes: Buffer, algorithm = "sha256") => createHash(algorithm).update(bytes).digest("hex");
const asset = /\.(?:html?|css|js|mjs|svg|ico|png|jpe?g|gif|webp|avif|woff2?|ttf|txt)$/i;
const serverData = /(?:\.supabase\.(?:co|in)|\.convex\.(?:cloud|site)|firebaseio\.com|firestore\.googleapis\.com|\/api\/|XMLHttpRequest|\bfetch\s*\(|\bWebSocket\s*\()/i;
const localData = /localStorage|indexedDB/i;
const maxFile = 12_000_000;
const maxTotal = 80_000_000;
export class Capture {
  readonly files = new Map<string, Buffer>();
  readonly dependencies = new Set<string>();
  browserStorage = false;
  size = 0;
  add(path: string, bytes: Buffer, reviewedScript?: string) {
    if (!/^[\w(). -]+(?:\/[\w(). -]+)*$/.test(path) || path.split("/").some(part => part.startsWith(".") || /[. ]$/.test(part)) ||
        this.files.has(path) || bytes.length > maxFile || this.files.size >= 1000 || this.size + bytes.length > maxTotal)
      throw new OutsideProfile("Chemin ou volume hors du profil statique.");
    if (/\.(?:m?js|html?)$/i.test(path)) {
      const content = reviewedScript ?? bytes.toString("utf8");
      if (serverData.test(content)) throw new OutsideProfile("Service de données ou API appelé par le site à intégrer.");
      this.browserStorage ||= localData.test(content);
    }
    this.files.set(path, bytes);
    this.size += bytes.length;
  }
}

export async function sourceFiles(api: PreviewApi, deployment: string, capture: Capture) {
  const tree = await archiveTree(api, deployment);
  if (!tree.files.some(f => f.path === "index.html") || tree.files.some(f => f.path !== "vercel.json" && !asset.test(f.path)))
    throw new OutsideProfile("Arbre source présent, profil de construction à intégrer.");
  for (const file of tree.files) {
    const row = await api("/v8/deployments/" + deployment + "/files/" + file.hash);
    if (typeof row.data !== "string" || row.data.length > Math.ceil(maxFile / 3) * 4)
      throw new OutsideProfile("Taille du fichier source hors profil.");
    const bytes = Buffer.from(row.data, "base64");
    if (sha(bytes, "sha1") !== file.hash) throw new Error("Empreinte Vercel divergente.");
    if (file.path === "vercel.json" && Object.keys(JSON.parse(bytes.toString())).some(k => !["$schema", "cleanUrls", "trailingSlash"].includes(k)))
      throw new OutsideProfile("Routage ou construction Vercel à qualifier.");
    capture.add(file.path, bytes);
  }
}

// The published-page collector can prove closure for static markup and the
// two dependency-free inline interactions reviewed in the restoration pilot.
const inlineInteractions = new Set([
  "6676095f9ca931a680871c568521236cc9213b603dc8f99bcc4407dcb15a2130",
  "9b3687308611cb4d4a6028c1c9ce7bf30a2e5dd1d67e7e35a3a1b25907156c8b",
]);

type BuildEvent = { text?: string; payload?: { text?: string } };
export function viteBuildFiles(events: BuildEvent[]) {
  if (!Array.isArray(events) || events.length >= 1000) throw new OutsideProfile("Journal de compilation incomplet.");
  const lines = events.map(e => (e.text || e.payload?.text || "").replace(/\x1b\[[\d;]*m/g, "").trim());
  const files = new Set<string>();
  let index = 0;
  if (!lines.some(line => /vite v[\d.]+ building (?:client environment )?for production/.test(line)) ||
      !lines.some(line => /✓ built in /.test(line))) throw new OutsideProfile("Inventaire du build Vite indisponible.");
  for (const line of lines.filter(l => l.startsWith("dist/"))) {
    const match = /^dist\/(index\.html|assets\/[\w.-]+\.(?:js|css))\s+[\d,.]+\s+kB\b/.exec(line);
    if (!match) throw new OutsideProfile("Sorties Vite supplémentaires à qualifier.");
    if (match[1] === "index.html") index++;
    else files.add("/" + match[1]);
  }
  if (index !== 1 || [...files].filter(f => f.endsWith(".js")).length !== 1) throw new OutsideProfile("Build Vite multi-entrée ou incomplet.");
  return files;
}

export function viteStaticScript(content: string) {
  // The preload polyfill GETs only modulepreload URLs already present in HTML.
  // Leave any network operation outside that specific polyfill visible.
  const end = content.indexOf("})();");
  let reviewed = content;
  if (end > 0 && end < 6000) {
    const header = content.slice(0, end);
    if (header.includes("modulepreload") && header.includes("MutationObserver") && header.includes("relList"))
      reviewed = header.replace(/\bfetch\((\w+)\.href,\w+\)(?=})/, "") + content.slice(end);
  }
  if (serverData.test(reviewed) || /\b(?:import|Worker|EventSource|WebSocket|eval)\s*\(|serviceWorker|sendBeacon|new URL\(/.test(reviewed) ||
      /\.(?:png|jpe?g|gif|webp|svg|ico|mp[34]|woff2?|json)\b/i.test(reviewed))
    throw new OutsideProfile("Le bundle utilise des ressources dynamiques ou une API à qualifier.");
  return reviewed;
}

export async function publishedStatic(api: PreviewApi, deployment: string, origin: URL, aliases: Set<string>, capture: Capture, framework: string | null) {
  const events = await api("/v3/deployments/" + deployment + "/events?direction=forward&limit=1000");
  const vite = framework !== "astro";
  const buildFiles = vite ? viteBuildFiles(events) : new Set<string>();
  const routes = new Set(vite ? ["/"] : generatedRoutes(events));
  const pending = new Set([...routes, ...buildFiles, "/robots.txt"]);
  if (vite) {
    try { await readStaticFile(new URL("/vigie-restore-route-check-4ff059", origin), maxFile); throw new OutsideProfile("Routage SPA à reproduire."); }
    catch (e) { if (!(e instanceof StaticFileUnavailable) || e.httpStatus !== 404) throw e; }
  }
  for (const route of pending) {
    const page = routes.has(route);
    const url = new URL(route + (page && route !== "/" ? "/" : ""), origin);
    let bytes: Buffer;
    try { bytes = await readStaticFile(url, maxFile); }
    catch (e) { if (route === "/robots.txt" && e instanceof StaticFileUnavailable && e.httpStatus === 404) continue; throw e; }
    const add = (value: string) => {
      if (!value || /^(?:#|data:|mailto:|tel:)/i.test(value)) return;
      const link = new URL(value, url);
      if (link.protocol !== "https:" || link.username || link.password || link.port) throw new OutsideProfile("URL de ressource hors profil.");
      if (!aliases.has(link.hostname)) { capture.dependencies.add(link.hostname); return; }
      const pathname = link.pathname.replace(/\/$/, "") || "/";
      if (!routes.has(pathname) && (!asset.test(pathname) || !/^\/[\w./-]+$/.test(pathname)) || link.search)
        throw new OutsideProfile("Route ou ressource locale non inventoriée.");
      if (!pending.has(pathname) && pending.size >= 1000) throw new OutsideProfile("Trop de ressources liées.");
      pending.add(pathname);
    };
    const css = (value: string) => {
      if (/@import|image-set\s*\(/i.test(value)) throw new OutsideProfile("Dépendances CSS à qualifier.");
      for (const m of value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/gi)) add((m[1] ?? m[2] ?? m[3]).trim());
    };
    const content = bytes.toString("utf8");
    if (page) {
      let scriptType: string | null = null, script = "", style = false;
      const parser = new Parser({
        onopentag(name, attrs) {
          if (["base","iframe","form","object","embed","astro-island"].includes(name) || attrs.srcset || Object.keys(attrs).some(k => /^on[a-z]/i.test(k)))
            throw new OutsideProfile("Composant ou chargement dynamique à qualifier.");
          if (name === "script") {
            if (attrs.src && (!vite || !buildFiles.has(attrs.src) || attrs.type !== "module")) throw new OutsideProfile("Dépendances JavaScript à qualifier.");
            scriptType = attrs.type || ""; script = "";
          }
          if (name === "style") style = true;
          for (const key of ["src","href","poster"]) if (attrs[key]) add(attrs[key]);
          if (attrs.style) css(attrs.style);
          if (name === "meta" && /^(?:og:image(?::(?:url|secure_url))?|twitter:image(?::src)?)$/.test(attrs.property || attrs.name || "")) add(attrs.content);
        },
        ontext(value) { if (scriptType !== null) script += value; if (style) css(value); },
        onclosetag(name) {
          if (name === "style") style = false;
          if (name !== "script") return;
          if (scriptType === "application/ld+json") {
            for (const m of script.matchAll(/https?:\/\/[^"\s]+/g)) add(m[0]);
          } else if (script.trim() && !inlineInteractions.has(sha(Buffer.from(script)))) throw new OutsideProfile("Interactions JavaScript à qualifier.");
          scriptType = null;
        },
      });
      parser.end(content);
    } else if (route.endsWith(".css")) css(content);
    else if (route === "/robots.txt") {
      for (const m of content.matchAll(/^\s*Sitemap:\s*(\S+)/gmi)) add(m[1]);
    } else if (/^\s*(?:<!doctype html|<html)/i.test(content)) throw new OutsideProfile("Une ressource renvoie une page de substitution.");
    const script = vite && route.endsWith(".js") ? viteStaticScript(content) : undefined;
    capture.add("public/" + (page ? (route === "/" ? "" : route.slice(1) + "/") + "index.html" : route.slice(1)), bytes, script);
  }
  capture.add("vercel.json", Buffer.from(JSON.stringify({ framework: null, installCommand: "", buildCommand: "", outputDirectory: "public" })));
}
