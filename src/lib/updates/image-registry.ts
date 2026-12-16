import { createHash } from "node:crypto";
import { z } from "zod";
import { gte, rcompare } from "semver";
import { ApiError } from "../http";
import { TemporaryReadError, temporaryReadDelay } from "../api-error";
import { tailscaleChannel } from "./image-policy";

export type ResolvedImage = { channel: string; reference: string; digest: string; indexDigest: string; version?: string };
const digestPattern = /^sha256:[a-f0-9]{64}$/;
// Only fixed labels reach the journal. Never include request headers, tokens or response bodies.
type Step = "versions GitHub" | "authentification Docker" | "manifeste Docker";
async function catalogueRead(step: Step, request: () => Promise<Response>, optional = false) {
  for (let attempt = 0; ; attempt++) {
    const response = await request().catch(() => {
      throw new ApiError(`Tailscale · ${step} · lecture réseau interrompue.`, 502);
    });
    if (response.ok || (optional && response.status === 404)) return response;
    const hint = response.headers.get("retry-after");
    const delay = hint === null ? 1_000 : /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
    const quota = step === "versions GitHub" && response.headers.get("x-ratelimit-remaining") === "0";
    await response.body?.cancel().catch(() => undefined);
    if (!attempt && [429, 502, 503, 504].includes(response.status) && Number.isFinite(delay) && delay <= 5_000 && !quota) {
      await new Promise(resolve => setTimeout(resolve, Math.max(1000, delay)));
      continue;
    }
    const reason = quota ? "Quota GitHub épuisé." : response.status === 403 ? "Accès refusé." : "Lecture impossible.";
    const wait = hint && Number.isFinite(delay) && delay > 0 ? ` Attendre ${Math.ceil(delay / 1000)} s.` : "";
    throw new ApiError(`Tailscale · ${step} · HTTP ${response.status}. ${reason}${wait}`, 502);
  }
}
async function bounded(response: Response) {
  if (!response.ok || !response.body) throw new ApiError(`Le registre officiel refuse la lecture de l’image (${response.status}).`, 502);
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4_000_000) { await reader.cancel(); throw new ApiError("Réponse du registre trop volumineuse.", 502); } chunks.push(value); }
  return Buffer.concat(chunks);
}
async function tailscaleRegistryToken(transport: typeof fetch): Promise<string> {
  const authentication = await catalogueRead("authentification Docker", () => transport("https://auth.docker.io/token?service=registry.docker.io&scope=repository:tailscale/tailscale:pull", { redirect: "error", signal: AbortSignal.timeout(20_000) }));
  const token = JSON.parse((await bounded(authentication)).toString("utf8")).token;
  if (typeof token !== "string" || !token || token.length > 16_000) throw new ApiError("Authentification du registre officiel invalide.", 502);
  return token;
}
async function resolveTailscaleTag(tag: string, token: string, transport: typeof fetch): Promise<ResolvedImage | null> {
  const response = await catalogueRead("manifeste Docker", () => transport(`https://registry-1.docker.io/v2/tailscale/tailscale/manifests/${tag}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" }, redirect: "error", signal: AbortSignal.timeout(20_000) }), tag !== "stable");
  if (tag !== "stable" && response.status === 404) return null;
  const bytes = await bounded(response), digest = response.headers.get("docker-content-digest");
  if (!digest || !digestPattern.test(digest) || digest !== "sha256:" + createHash("sha256").update(bytes).digest("hex")) throw new ApiError("L’empreinte de l’image officielle n’est pas vérifiable.", 502);
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(manifest.manifests) || manifest.manifests.length > 100) throw new ApiError("Index de plateformes de l’image non vérifiable.", 502);
  const platforms = manifest.manifests.filter((item: any) => item.platform?.os === "linux" && ["amd64", "arm64"].includes(item.platform.architecture));
  if (!platforms.some((item: any) => item.platform.architecture === "amd64") || platforms.some((item: any) => !digestPattern.test(item.digest))) throw new ApiError("L’image stable ne fournit pas les plateformes Linux attendues.", 502);
  const selected = platforms.find((item: any) => item.platform.architecture === "amd64").digest as string;
  return { channel: tag === "stable" ? tailscaleChannel : `docker.io/tailscale/tailscale:${tag}`, reference: `docker.io/tailscale/tailscale@${selected}`, digest: selected, indexDigest: digest, ...(tag !== "stable" ? { version: tag.slice(1) } : {}) };
}

export async function* resolveTailscaleCandidates(currentVersion: string, transport: typeof fetch = fetch) {
  const github = process.env.VIGIE_RELEASES_READ_TOKEN;
  const response = await catalogueRead("versions GitHub", () => transport("https://api.github.com/repos/tailscale/tailscale/releases?per_page=8", {
    headers: { Accept: "application/vnd.github+json", ...(github && { Authorization: `Bearer ${github}` }) }, redirect: "error", signal: AbortSignal.timeout(20_000),
  }));
  const releases = z.array(z.object({ tag_name: z.string(), prerelease: z.boolean(), draft: z.boolean() })).min(1).max(8)
    .parse(JSON.parse((await bounded(response)).toString("utf8")));
  const tags = [...new Set(releases.filter(release => !release.prerelease && !release.draft).map(release => release.tag_name)
    .filter(tag => /^v\d+\.\d+\.\d+$/.test(tag) && gte(tag, currentVersion)))].sort(rcompare);
  const token = await tailscaleRegistryToken(transport);
  for (const tag of [...tags, "stable"]) {
    const image = await resolveTailscaleTag(tag, token, transport);
    if (image) yield image;
  }
}

const postgresRepository = "railwayapp-templates/postgres-ssl";
const manifestTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const descriptor = z.object({ digest: z.string().regex(digestPattern) });
const index = z.object({ manifests: z.array(descriptor.extend({
  platform: z.object({ os: z.string(), architecture: z.string() }).optional(),
})).min(1).max(16) });
const manifest = z.object({ config: descriptor });
const imageConfig = z.object({
  os: z.literal("linux"), architecture: z.enum(["amd64", "arm64"]),
  config: z.object({ Env: z.array(z.string()) }),
});

export async function readRailwayPostgresImage(digest: string, transport: typeof fetch = fetch) {
  if (!digestPattern.test(digest)) throw new ApiError("Empreinte PostgreSQL Railway invalide.", 502);
  return readPostgresReference(digest, transport);
}

export async function readRailwayPostgresBranch(major: string, transport: typeof fetch = fetch) {
  if (!/^\d{2}$/.test(major)) throw new ApiError("Branche PostgreSQL invalide.", 502);
  const result = await readPostgresReference(major, transport);
  if (!result.version.startsWith(major + ".")) throw new ApiError("Branche PostgreSQL non confirmée.", 502);
  return result;
}

// Retry a single read, including the response body. A new request also
// renews the timeout and, for blobs, obtains a fresh signed CDN URL.
async function postgresRead(label:string,request:()=>Promise<Response>) {
  for(let attempt=0;;attempt++) {
    try {
      const response=await request();
      const delay=temporaryReadDelay(response);
      if(delay!==undefined) {
        await response.body?.cancel().catch(()=>{});
        throw new TemporaryReadError(`PostgreSQL Railway · ${label} · HTTP ${response.status} temporaire.`,502,delay);
      }
      const bytes=await bounded(response);
      return {bytes,response};
    } catch(error) {
      const failure=error instanceof TemporaryReadError ? error :
        error instanceof Error && (["TimeoutError","AbortError"].includes(error.name) ||
          error instanceof TypeError && ["fetch failed","terminated"].includes(error.message)) ?
        new TemporaryReadError(`PostgreSQL Railway · ${label} · lecture réseau interrompue.`,502,500) : undefined;
      if(!failure) throw error;
      if(attempt || failure.delay>5000) throw failure;
      await new Promise(resolve=>setTimeout(resolve,failure.delay));
    }
  }
}

async function readPostgresReference(digest:string,transport:typeof fetch) {
  try {
    return await verifiedPostgresReference(digest,transport);
  } catch(error) {
    if(error instanceof ApiError) throw error;
    if(error instanceof SyntaxError || error instanceof z.ZodError)
      throw new ApiError("PostgreSQL Railway · réponse du registre invalide.",502);
    throw new ApiError("PostgreSQL Railway · lecture de la référence non confirmée.",502);
  }
}

async function verifiedPostgresReference(digest: string, transport: typeof fetch) {
  const registry = "https://ghcr.io";
  const tokenUrl = new URL("/token", registry);
  tokenUrl.searchParams.set("service", "ghcr.io");
  tokenUrl.searchParams.set("scope", "repository:" + postgresRepository + ":pull");
  const authentication = await postgresRead("authentification",()=>transport(tokenUrl, { redirect: "error", signal: AbortSignal.timeout(10_000) }));
  const { token } = z.object({ token: z.string().min(1).max(16_000) }).parse(JSON.parse(authentication.bytes.toString("utf8")));

  async function request(kind: "manifests" | "blobs", reference: string) {
    const signal = AbortSignal.timeout(12_000);
    let response = await transport(new URL(`/v2/${postgresRepository}/${kind}/${reference}`, registry), {
      headers: { Authorization: `Bearer ${token}`, Accept: manifestTypes }, redirect: "manual", signal,
    });
    if (kind === "blobs" && [302, 307].includes(response.status)) {
      const cdn = URL.parse(response.headers.get("location") ?? "");
      if (!cdn || cdn.protocol !== "https:" || !cdn.hostname.endsWith(".githubusercontent.com") ||
          cdn.username || cdn.password || cdn.port) {
        throw new ApiError("Stockage du registre PostgreSQL Railway inattendu.", 502);
      }
      await response.body?.cancel();
      response = await transport(cdn, { redirect: "error", signal });
    }
    return response;
  }

  async function read(kind: "manifests" | "blobs", reference: string): Promise<unknown> {
    const {bytes,response}=await postgresRead(kind==="manifests"?"manifeste":"configuration",()=>request(kind,reference));
    const expected = kind === "manifests" && /^\d{2}$/.test(reference) ? response.headers.get("docker-content-digest") : reference;
    if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== expected) {
      throw new ApiError("L’empreinte de l’image PostgreSQL Railway ne correspond pas.", 502);
    }
    return JSON.parse(bytes.toString("utf8"));
  }

  const root = await read("manifests", digest);
  const platformIndex = index.safeParse(root);
  const manifests = platformIndex.success ? await Promise.all(platformIndex.data.manifests
    .filter(({ platform }) => platform?.os === "linux" && ["amd64", "arm64"].includes(platform.architecture))
    .map(item => read("manifests", item.digest))) : [root];
  const builds = new Set(await Promise.all(manifests.map(async raw => {
    const { config } = manifest.parse(raw);
    const image = imageConfig.parse(await read("blobs", config.digest));
    const builds = image.config.Env.filter(value => value.startsWith("PG_VERSION="));
    const build = builds.length === 1 ? builds[0].slice("PG_VERSION=".length) : "";
    if (!/^\d{2}\.\d+-[a-zA-Z0-9.+~:-]+$/.test(build)) {
      throw new ApiError("Build PostgreSQL Railway non reconnu.", 502);
    }
    return build;
  })));
  if (builds.size !== 1) throw new ApiError("Les plateformes Linux ne donnent pas un build PostgreSQL commun.", 502);
  const [build] = builds;
  return { version: build.split("-")[0], build };
}
