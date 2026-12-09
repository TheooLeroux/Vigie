import { randomBytes } from "node:crypto";
import { Parser } from "htmlparser2";
import { valid } from "semver";
import type { AutomaticControl, SecurityCoverageDetails } from "../automatic-control-state";
import { nodeVersionInfo } from "../connectors/software-releases";
import { ApiError } from "../http";
import { groupVulnerabilityReferences, severityOrder } from "../vulnerability-references";
import { queryKnownPackages } from "./browser-dependencies";
import { mapConcurrent } from "./planning";
import { vercelUpdateRequest } from "./providers";
import { securityCheck } from "./security";
import { boundedSourceText } from "./source-http";
import type { SecurityFinding, UpdateTarget } from "./types";
import { runtimeProofSchema, runtimeSignature, vercelRuntimePath, verifyRuntimeSignature } from "./vercel-runtime-protocol";
import { readStaticFile } from "./vercel-static";

type NextSite = NonNullable<SecurityCoverageDetails["nextSite"]>;
type Observation = Pick<AutomaticControl, "checks" | "updates" | "warnings" | "securityCoverage" | "sourceQualification" | "coverage" | "sourceDigest">;
type ReactPackage = "react" | "react-dom";
const vigieProject = "prj_r43pgnpxl2UeE9yrz8l8Y6OuEdXo";
const vigieHost = "vigie-azure.vercel.app";

async function reactRelease(next: string, name: ReactPackage) {
  const url = "https://unpkg.com/next@" + next + "/dist/compiled/" + name + "/cjs/" + name + ".production.js";
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new ApiError("Distribution npm de Next.js indisponible.");
  const contents = await boundedSourceText(response, 500_000);
  const versions = new Set(contents.match(/\b19\.\d+\.\d+-canary-[a-z0-9]+-\d{8}\b/g) ?? []);
  return versions.size === 1 ? [...versions][0] : undefined;
}

async function browserReact(url: URL, next: string, file: typeof readStaticFile, release: typeof reactRelease) {
  const chunks = new Set<string>();
  const html = await file(url, 2_000_000);
  new Parser({ onopentag(name, attrs) {
    if (name !== "script" || !attrs.src) return;
    const src = URL.parse(attrs.src, url);
    if (src?.origin === url.origin && !src.username && !src.password && src.pathname.startsWith("/_next/static/") && src.pathname.endsWith(".js")) {
      src.hash = "";
      chunks.add(src.href);
    }
  } }).end(html.toString("utf8"));
  if (!chunks.size || chunks.size > 30) return [];
  const observations = await mapConcurrent([...chunks], 4, async href => {
    const contents = (await file(new URL(href), 3_000_000)).toString("utf8");
    const found: { name: ReactPackage; version: string }[] = [];
    for (const match of contents.matchAll(/([\w$]{1,6})\.version\s*=\s*["'](19\.\d+\.\d+-canary-[a-z0-9]+-\d{8})["']/g)) {
      const code = contents.slice(Math.max(0, match.index - 15_000), match.index + 300);
      const symbol = match[1].replace(/\$/g, "\\$");
      const exports = (key: string) => new RegExp("(?:^|[^\\w$])" + symbol + "\\." + key + "\\s*=").test(code);
      if (exports("createElement") && exports("useState")) found.push({ name: "react", version: match[2] });
      if (exports("createPortal") && exports("flushSync")) found.push({ name: "react-dom", version: match[2] });
    }
    return found;
  });
  return (await Promise.all((["react", "react-dom"] as const).map(async name => {
    const versions = new Set(observations.flat().filter(item => item.name === name).map(item => item.version));
    const [version] = versions;
    // Both the JavaScript exports served to the page and Next's published copy must agree.
    return versions.size === 1 && await release(next, name).catch(() => undefined) === version ? [{ name, version }] : [];
  }))).flat();
}

async function vigieNode(deploymentId: string, commit: string) {
  const nonce = randomBytes(32).toString("hex");
  const raw = JSON.stringify({ projectId: vigieProject, deploymentId, nonce });
  const time = String(Math.floor(Date.now() / 1000));
  const response = await fetch("https://" + vigieHost + vercelRuntimePath, {
    method: "POST", body: raw, redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", "X-Vigie-Time": time, "X-Vigie-Signature": runtimeSignature(vigieProject, "request", raw, time) },
  });
  if (!response.ok) throw new ApiError("Sonde d’exécution Vigie indisponible.");
  const proof = await response.json();
  const payload = runtimeProofSchema.parse(proof.payload);
  verifyRuntimeSignature(vigieProject, "response", JSON.stringify(payload), proof.timestamp, proof.signature);
  if (payload.nonce !== nonce || payload.projectId !== vigieProject || payload.deploymentId !== deploymentId || payload.commit !== commit)
    throw new ApiError("La sonde Node ne correspond pas au déploiement actif.");
  const { securityUpdate, latestVersion } = await nodeVersionInfo(payload.node).catch(() => ({ securityUpdate: null, latestVersion: null }));
  return { version: payload.node, region: payload.region, checkedAt: new Date(payload.time * 1000).toISOString(), securityUpdate, latestVersion };
}

const readers = { api: vercelUpdateRequest, file: readStaticFile, release: reactRelease, query: queryKnownPackages, runtime: vigieNode };

function mergeFindings(findings: SecurityFinding[]) {
  const packages = new Map<string, SecurityFinding[]>();
  for (const finding of findings) {
    const id = JSON.stringify([finding.package, finding.version, finding.scope]);
    const matches = packages.get(id) ?? [];
    matches.push(finding);
    packages.set(id, matches);
  }
  return [...packages.values()].flatMap(items => groupVulnerabilityReferences(items, item => item).map(({ ids, items }) => {
    const confirmed = items.filter(item => item.kind !== "unconfirmed");
    const first = (confirmed.length ? confirmed : items).sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity))[0];
    return { ...first, aliases: [...ids].filter(id => id !== first.id.toUpperCase()),
      fixedVersions: [...new Set(items.flatMap(item => item.fixedVersions ?? []))] };
  }));
}

export async function scanVercelNext(target: UpdateTarget, deploymentId: string, commit: string, host: string, baseline: Observation, io = readers): Promise<Observation> {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z0-9-]+$/i.test(host)) throw new ApiError("Domaine Next.js non qualifié.");
  const checkAlias = async () => {
    const alias = await io.api(target, "/v4/aliases/" + host);
    if (alias.deploymentId !== deploymentId || alias.projectId !== target.remoteId)
      throw new ApiError("Le domaine Next.js a changé de déploiement.", 409);
  };
  await checkAlias();
  const deployment = await io.api(target, "/v13/deployments/" + deploymentId);
  if (deployment.id !== deploymentId || deployment.projectId !== target.remoteId || deployment.target !== "production" ||
      deployment.readyState !== "READY" || deployment.meta?.githubCommitSha !== commit || deployment.projectSettings?.framework !== "nextjs" ||
      (deployment.projectSettings.rootDirectory || "").replace(/^\/+|\/+$/g, "") !== target.root)
    throw new ApiError("Déploiement Next.js différent de la production attendue.");
  const events = await io.api(target, "/v3/deployments/" + deploymentId + "/events?direction=forward&limit=1000");
  if (!Array.isArray(events) || events.length >= 1000) throw new ApiError("Journal du build Next.js incomplet.");
  const lines = events.flatMap(event => {
    const text = event.text ?? event.payload?.text;
    return typeof text === "string" && text.length <= 20_000 ? text.replace(/\x1b\[[\d;]*m/g, "").split(/\r?\n/).map(line => line.trim()) : [];
  });
  const nextVersions = new Set(lines.flatMap(line => {
    const version = line.match(/^(?:Detected Next\.js version:|[▲△] Next\.js)\s+([^\s]+)(?:\s|$)/)?.[1];
    return version && valid(version) === version ? [version] : [];
  }));
  if (nextVersions.size !== 1) throw new ApiError("Version Next.js du build absente ou ambiguë.");
  const [next] = nextVersions;
  const node: NextSite["node"] = {};
  const configured = deployment.projectSettings.nodeVersion;
  if (typeof configured === "string" && /^\d+\.x$/.test(configured)) node.configured = configured;
  const selected = new Set(lines.flatMap(line => line.match(/^Warning: Due to .* Node\.js Version "(\d+\.x)" will be used instead\./)?.[1] ?? []));
  if (selected.size === 1) node.build = [...selected][0];
  const self = target.remoteId === vigieProject && host === vigieHost;
  const url = new URL(self ? "/connexion" : "/", "https://" + host);
  const [react, runtime] = await Promise.all([
    browserReact(url, next, io.file, io.release).catch(() => []),
    self ? io.runtime(deploymentId, commit).catch(() => undefined) : undefined,
  ]);
  if (runtime) node.runtime = runtime;
  const components: NextSite["components"] = [
    { name: "next", version: next, origin: "build", advisories: null },
    ...react.map(item => ({ ...item, origin: "browser" as const, advisories: null })),
  ];
  const direct = await io.query(components.map(item => ({ name: item.name, version: item.version, origin: item.origin }))).catch(() => null);
  await checkAlias();

  const lock = baseline.checks.find(check => check.tool === "OSV" && check.phase === "before");
  const production = (direct ?? []).map(finding => ({ ...finding, scope: target.root,
    usage: finding.package === "next" ? "unknown" as const : "runtime" as const }));
  const findings = mergeFindings([...production, ...lock?.findings ?? []]);
  if (direct) for (const item of components) item.advisories = findings.filter(f => f.package === item.name && f.version === item.version).length;
  const checks = baseline.checks.filter(check => check !== lock);
  if (lock || direct) checks.unshift(securityCheck("OSV", "before", lock?.scope ?? "Composants Next.js observés en production", findings));
  const limitations = ["Les paquets des fonctions et les modules chargés sur d’autres pages restent à inventorier."];
  if (react.length < 2) limitations.push("Versions React ou React DOM servies partiellement confirmées.");
  if (!direct) limitations.push("Avis OSV des versions observées indisponibles.");
  if (self && !runtime) limitations.push("Mesure du runtime Node.js de Vigie indisponible.");
  const complete = lock && direct && react.length === 2;
  return { ...baseline, checks, ...(!complete && { coverage: "partial" as const }), securityCoverage: {
    scope: "dependencies", limitations: [], ...baseline.securityCoverage, deploymentId,
    nextSite: { host, path: url.pathname, node, components, limitations },
  } };
}
