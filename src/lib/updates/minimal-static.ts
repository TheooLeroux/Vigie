import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { gt, gte, valid } from "semver";
import { ApiError } from "../http";
import { deploymentEvidence } from "../connectors/railway-evidence";
import { normalizeImageDigest } from "../image-reference";
import { readRailwayProbe, readRailwayStaticImage } from "./docker-node";
import { githubRequest, githubUpdateToken, repositoryAllowed } from "./github";
import { minimalStaticProfile, publicBuildName, type MinimalStaticProfile } from "./minimal-static-profile";
import { officialNodeImageDigest } from "./node-catalog-state";
import { deployRailwayArchive, railwayUpdateRequest, readRailwayInstance, waitForDeployment } from "./providers";
import { railpackCaddyVersion } from "./railpack-caddy";
import { runCommand } from "./process";
import { parseTrivy } from "./security";
import type { SecurityFinding, UpdateTarget } from "./types";

const caddyCommit = "9ea3108377d2abec102866808133c40ac9582162";
const caddyArchiveHash = "5f71a0f071a4b80e52c8ed17b95b2dccc443c5e8468d39886b08dde78a7a90af";
export const minimalStaticDockerfile = `FROM golang:1.27.3-bookworm@sha256:025eefc1e8dbe63201734a72aaa0a55d7a077f2d8410432f8ae2f3e939f32871 AS caddy
ADD --checksum=sha256:${caddyArchiveHash} https://codeload.github.com/caddyserver/caddy/tar.gz/${caddyCommit} /caddy.tgz
RUN mkdir /src && tar -xzf /caddy.tgz -C /src --strip-components=1
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
RUN go get golang.org/x/crypto@v0.58.1-0.20261009181718-2f1f834330b2 && go build -trimpath -buildvcs=false -ldflags="-s -w" -o /caddy ./cmd/caddy
FROM node:26.13.0-bookworm-slim@sha256:51d24d08800f352afae68628d883e63db3f2c4dd807b7ddb6f805dc6b9ef8c0e AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm test && npm run build
FROM scratch
COPY --from=caddy /caddy /caddy
COPY --from=frontend /app/dist /dist
COPY Caddyfile /Caddyfile
USER 65532:65532
ENV HOME=/tmp PORT=8080
ENTRYPOINT ["/caddy","run","--config","/Caddyfile","--adapter","caddyfile"]
`;
const nodeStage = /^FROM node:(\d+\.\d+\.\d+)-bookworm-slim@(sha256:[0-9a-f]{64}) AS frontend$/m;
const caddyAssetLine = /^ADD --checksum=(sha256:[0-9a-f]{64}) https:\/\/github\.com\/caddyserver\/caddy\/releases\/download\/v(\d+\.\d+\.\d+)\/caddy_\2_linux_amd64\.tar\.gz \/caddy\.tgz$/m;
type CaddyAsset = { version: string; digest: string };
const buildArgLines = /^ARG [A-Z_0-9]+\n/gm;
export function minimalStaticRecipe(node: string, digest: string, caddy?: CaddyAsset, buildArguments: string[] = []) {
  const recipe = minimalStaticDockerfile.replace(nodeStage, `FROM node:${node}-bookworm-slim@${digest} AS frontend`)
    .replace(/^RUN npm test && npm run build$/m, command => buildArguments.map(name => `ARG ${name}\n`).join("") + command);
  if (!caddy) return recipe;
  return recipe.replace(/^ADD --checksum=[\s\S]*?(?=^FROM node:)/m,
    `ADD --checksum=${caddy.digest} https://github.com/caddyserver/caddy/releases/download/v${caddy.version}/caddy_${caddy.version}_linux_amd64.tar.gz /caddy.tgz\nRUN tar -xzf /caddy.tgz -C / caddy && chmod 0755 /caddy\n`);
}

export function minimalStaticPins(source: string) {
  const node = source.match(nodeStage), asset = source.match(caddyAssetLine);
  const caddy = asset ? { version: asset[2], digest: asset[1] } : undefined;
  const buildArguments = [...source.matchAll(buildArgLines)].map(([line]) => line.trim().slice(4));
  if (node && buildArguments.length <= 16 && new Set(buildArguments).size === buildArguments.length && buildArguments.every(name => publicBuildName.test(name)) &&
    source === minimalStaticRecipe(node[1], node[2], caddy, buildArguments)) return { node: node[1], digest: node[2], caddy, buildArguments };
}

export function minimalStaticBuildNode(source: string) {
  return minimalStaticPins(source)?.node;
}

export function minimalStaticCaddyCandidate(source: string, release: { version: string; linuxAmd64Digest?: string } | null) {
  const pins = minimalStaticPins(source);
  if (!pins || !release || !/^\d+\.\d+\.\d+$/.test(release.version) || !valid(release.version) ||
    !release.linuxAmd64Digest || !/^sha256:[a-f0-9]{64}$/.test(release.linuxAmd64Digest)) return;
  // The original build came from Caddy development. Never test a release older than the stable version at migration.
  const newer = pins.caddy ? gt(release.version, pins.caddy.version) : gte(release.version, "2.11.9");
  if (!newer || release.version.split(".")[0] !== "2") return;
  const caddy = { version: release.version, digest: release.linuxAmd64Digest };
  return { ...caddy, recipe: minimalStaticRecipe(pins.node, pins.digest, caddy, pins.buildArguments) };
}

const bundleDockerfile = `FROM scratch
COPY caddy /caddy
COPY dist /dist
COPY Caddyfile /Caddyfile
USER 65532:65532
ENV HOME=/tmp PORT=8080
ENTRYPOINT ["/caddy","run","--config","/Caddyfile","--adapter","caddyfile"]
`;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const uuid = z.string().uuid();
// Railway mounts runtime directories even when the uploaded image has no base layer.
const available = new Set(["caddy", "Caddyfile", "dist", "dev", "etc", "proc", "run", "sys", "tmp", ".dockerenv", ".railway"]);

export function assertMinimalListing(listing: string) {
  const entries = listing.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^(?:sftp>|Connected to )/.test(line)).map(line => line.replace(/^\/+|\/+$/g, ""));
  if (!["caddy", "Caddyfile", "dist"].every(name => entries.includes(name)) || entries.some(name => !available.has(name) && name !== "." && name !== "..")) {
    const names = entries.slice(0, 30).map(entry => /^[a-zA-Z0-9_.-]{1,64}$/.test(entry) ? entry : "[entrée non reconnue]");
    throw new ApiError(`Le système de fichiers déployé ne correspond pas à l’image minimale attendue (${names.join(", ")}).`, 422);
  }
}

export class MinimalStaticCandidateVulnerable extends ApiError {
  constructor(readonly findings: SecurityFinding[]) {
    super(`L’image minimale contient encore ${findings.length} signalement(s) Go. Candidate refusée.`, 422);
  }
}

async function scanBinary(directory: string, cache: string, requireClean = true) {
  const report = join(directory, "trivy.json");
  await runCommand("trivy", ["rootfs", "--scanners", "vuln", "--pkg-types", "library", "--list-all-pkgs", "--cache-dir", cache, "--quiet", "--format", "json", "--output", report, directory], {
    env: { NODE_ENV: "production", PATH: process.env.PATH, HOME: directory }, timeout: 150_000,
  });
  if ((await lstat(report)).size > 16_000_000) throw new ApiError("Rapport de l’image minimale trop volumineux.", 422);
  const raw = await readFile(report, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed.Results?.some((result: { Type?: string; Packages?: unknown[] }) => result.Type === "gobinary" && result.Packages?.length)) throw new ApiError("Inventaire Go du binaire Caddy absent du scan.", 422);
  const findings = parseTrivy(raw, false, "gobinary");
  if (requireClean && findings.length) throw new MinimalStaticCandidateVulnerable(findings);
  return findings;
}

export async function scanMinimalStaticImage(target: UpdateTarget, deploymentId: string, expectedHash?: string) {
  const directory = await mkdtemp(join(tmpdir(), "vigie-static-scan-"));
  try {
    const root = join(directory, "root");
    await mkdir(root);
    const findings = new Map<string, SecurityFinding>();
    const instances = await readRailwayStaticImage(target, deploymentId, async (binary, listing) => {
      assertMinimalListing(listing);
      if (expectedHash && await hashFile(binary) !== expectedHash) throw new ApiError("Le binaire déployé diffère de la candidate analysée.", 422);
      await cp(binary, join(root, "caddy"));
      for (const finding of await scanBinary(root, join(directory, "cache"), false)) {
        findings.set(JSON.stringify([finding.id, finding.package, finding.version]), finding);
      }
    });
    return { findings: [...findings.values()], instances: instances.length };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function hashFile(path: string, artifact = "Caddy") {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size < 1 || stat.size > 80_000_000) throw new ApiError(`Artefact ${artifact} invalide (${stat.size} octets).`, 422);
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export function staticBuildVariables(profile: MinimalStaticProfile, variables: Record<string, string>, declared?: string[]) {
  const entries = Object.entries(profile.publicBuild);
  if (entries.some(([name, value]) => variables[name] !== value || declared && !declared.includes(name)) ||
    declared?.some(name => variables[name] !== undefined && !Object.hasOwn(profile.publicBuild, name))) {
    throw new ApiError("Les valeurs publiques déclarées ne correspondent pas au build Railway ou à sa recette.", 422);
  }
  return profile.publicBuild;
}

export const minimalStaticProbeProgram = String.raw`
const http=require("node:http"), crypto=require("node:crypto");
const [base,origin,nonce,encoded]=process.argv.slice(1);
const {httpChecks,websockets}=JSON.parse(Buffer.from(encoded,"base64url").toString());
const transport=base.startsWith("https:")?require("node:https"):http;
async function httpProbe({path,status,contentType,contains}) {
 const response=await fetch(base+path,{redirect:"error",signal:AbortSignal.timeout(9000),headers:{Origin:origin}});
 try {
   if(response.status!==status||contentType&&response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!==contentType)throw Error("Contrôle HTTP "+path+" (statut "+response.status+")");
   if(contains){
     if(!response.body)throw Error("Corps HTTP absent "+path);
     const reader=response.body.getReader();
     let bytes=0, chunks=[];
     try {
       for(;;){
         const {done,value}=await reader.read();
         if(done)break;
         bytes+=value.length;
         if(bytes>262144)throw Error("Corps HTTP trop grand "+path);
         chunks.push(value);
       }
       if(!Buffer.concat(chunks).toString().includes(contains))throw Error("Contenu HTTP inattendu "+path);
     } finally {reader.releaseLock();}
   }
 } finally {await response.body?.cancel();}
}
function websocketProbe(path) {
 const key=crypto.randomBytes(16).toString("base64"), accept=crypto.createHash("sha1").update(key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
 return new Promise((resolve,reject)=>{
   const req=transport.get(base+path,{headers:{Connection:"Upgrade",Upgrade:"websocket","Sec-WebSocket-Version":"13","Sec-WebSocket-Key":key,Origin:origin},signal:AbortSignal.timeout(9000)});
   req.on("upgrade",(res,socket)=>{socket.destroy();if(res.statusCode===101&&res.headers["sec-websocket-accept"]===accept)resolve(101);else reject(Error("Upgrade"))});
   req.on("response",res=>{res.destroy();reject(Error("WebSocket "+path+" (statut "+res.statusCode+")"))});
   req.on("error",reject);
 });
}
Promise.all([...httpChecks.map(httpProbe),...websockets.map(websocketProbe)]).then(()=>{
 console.log(JSON.stringify({nonce,deployment:process.env.RAILWAY_DEPLOYMENT_ID,service:process.env.RAILWAY_SERVICE_ID,environment:process.env.RAILWAY_ENVIRONMENT_ID,http:httpChecks.length,websocket:websockets.length}));
}).catch(e=>{console.error(e.message);process.exitCode=1});
`;

export function minimalStaticProbeConfig(profile: MinimalStaticProfile) {
  return Buffer.from(JSON.stringify({
    httpChecks: [{ path: "/", status: 200, contentType: "text/html" }, ...profile.http],
    websockets: profile.websocket,
  })).toString("base64url");
}

function probeProof(nonce: string, profile: MinimalStaticProfile) {
  return z.object({ nonce: z.literal(nonce), http: z.literal(1 + profile.http.length), websocket: z.literal(profile.websocket.length) });
}

export async function checkPublicMinimalStatic(target: UpdateTarget, profile = minimalStaticProfile(target)) {
  const origin = new URL(target.url!).origin;
  if (origin !== target.url?.replace(/\/$/, "") || !/^https:\/\/[a-z0-9-]+\.up\.railway\.app$/.test(origin)) throw new ApiError("Domaine public Railway non qualifié.", 422);
  const nonce = randomUUID();
  const output = await runCommand(process.execPath, ["-e", minimalStaticProbeProgram, origin, origin, nonce, minimalStaticProbeConfig(profile)], {
    env: { NODE_ENV: "production", PATH: process.env.PATH }, timeout: 30_000,
  });
  return probeProof(nonce, profile).parse(JSON.parse(output));
}

export async function testMinimalStaticRailway(target: UpdateTarget, witness: UpdateTarget, commit: string, getSources: (repository: string, commit: string, archive: string, folder: string) => Promise<string[]>, log: (message: string) => void | Promise<void> = console.log, change?: { previousRecipe: string; recipe: string }, profile = minimalStaticProfile(target)) {
  sha.parse(commit);
  if (target.provider !== "railway" || target.mode !== "git" || !target.repository || !repositoryAllowed(target.repository) || !target.branch || !target.url ||
    !target.root || target.projectId !== witness.projectId || target.connectionId !== witness.connectionId || target.environmentId !== witness.environmentId ||
    witness.provider !== "railway" || witness.id === target.id || target.repository !== witness.repository) throw new ApiError("Frontend et témoin Railway non qualifiés.", 422);
  const origin = new URL(target.url).origin;
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw new ApiError("Origine WebSocket non qualifiée.", 422);
  const [original, witnessService] = await Promise.all([readRailwayInstance(target), readRailwayInstance(witness)]);
  const current = original.serviceInstance.activeDeployments, backend = witnessService.serviceInstance.activeDeployments;
  const live = deploymentEvidence(current?.[0]?.meta);
  if (original.service.projectId !== witnessService.service.projectId || current?.length !== 1 || current[0].status !== "SUCCESS" ||
    (change ? !!live?.railpackVersion : !railpackCaddyVersion(live)) || live?.commit !== commit || live.branch !== target.branch || live.repository !== target.repository ||
    backend?.length !== 1 || backend[0].status !== "SUCCESS") throw new ApiError("Le déploiement actif ou le témoin Railway a changé.", 409);
  const projectId = uuid.parse(original.service.projectId);
  const environmentId = uuid.parse(target.environmentId);
  const token = githubUpdateToken(target.repository);
  const head = await githubRequest(`/repos/${target.repository}/git/ref/heads/${encodeURIComponent(target.branch)}`, token);
  if (head.object.sha !== commit) throw new ApiError("Le commit du frontend n’est plus la tête de la branche.", 409);
  const { variables } = await railwayUpdateRequest(target, "query PreviewVariables($projectId:String!,$serviceId:String!,$environmentId:String!){variables(projectId:$projectId,serviceId:$serviceId,environmentId:$environmentId)}", { projectId, serviceId: target.remoteId, environmentId });
  const upstreams = Object.fromEntries(profile.upstreamVariables.map(name => {
    const upstream = variables[name];
    const match = upstream?.match(/^http:\/\/[a-z0-9-]+\.railway\.internal:(\d{1,5})\/?$/);
    if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new ApiError("Adresse interne Railway à qualifier pour " + name + ".", 422);
    return [name, upstream];
  }));
  const dir = await mkdtemp(join(tmpdir(), "vigie-minimal-"));
  const image = `vigie-validation:${randomUUID()}`;
  const name = `vigie-minimal-${randomUUID().slice(0, 12)}`;
  let container = "", preview: UpdateTarget | undefined;
  try {
    const sources = join(dir, "sources"), context = join(dir, "build"), bundle = join(dir, "deploy");
    const names = await getSources(target.repository, commit, join(dir, "source.zip"), sources);
    const prefix = target.root + "/";
    const path = prefix + "Dockerfile";
    if (!["package.json", "package-lock.json", "Caddyfile"].every(file => names.includes(prefix + file)) || names.includes(path) !== !!change) throw new ApiError("Sources non qualifiées pour le parcours statique.", 422);
    const pins = change && minimalStaticPins(change.recipe);
    if (change && (!pins || await readFile(join(sources, path), "utf8") !== change.previousRecipe)) throw new ApiError("La recette statique attendue a changé.", 409);
    const manifest = JSON.parse(await readFile(join(sources, target.root, "package.json"), "utf8"));
    const node = manifest.engines?.node;
    if (typeof node !== "string" || !/^\d+\.\d+\.\d+$/.test(node) || !valid(node) || pins && node !== pins.node ||
      !manifest.devDependencies?.vite || !manifest.scripts?.test || !manifest.scripts?.build || manifest.workspaces) throw new ApiError("Le profil de construction du frontend ne correspond pas au parcours validé.", 422);
    const buildVars = staticBuildVariables(profile, variables, pins ? pins.buildArguments : undefined);
    const recipe = change?.recipe || minimalStaticRecipe(node, await officialNodeImageDigest("node:" + node + "-bookworm-slim"), undefined, Object.keys(buildVars).sort());
    for (const file of names.filter(file => file.startsWith(prefix))) {
      const output = join(context, file.slice(prefix.length));
      await mkdir(dirname(output), { recursive: true });
      await cp(join(sources, file), output);
    }
    await writeFile(join(context, "Dockerfile"), recipe);
    const env = { NODE_ENV: "production" as const, PATH: process.env.PATH, HOME: dir, DOCKER_CONFIG: join(dir, ".docker"), ...buildVars };
    await mkdir(env.DOCKER_CONFIG);
    const candidate = join(dir, "candidate"), cache = join(dir, "trivy-cache");
    await mkdir(candidate);
    if (change && pins && pins.caddy) {
      await log(`Caddy ${pins.caddy.version} : contrôle Trivy du binaire officiel avant la construction du frontend.`);
      const stage = image + "-caddy";
      let stageContainer = "";
      try {
        await runCommand("docker", ["build", "--platform=linux/amd64", "--target", "caddy", "--tag", stage, context], { env, timeout: 240_000 });
        const actual = await runCommand("docker", ["run", "--rm", "--network", "none", "--entrypoint", "/caddy", stage, "version"], { env, timeout: 20_000 });
        if (actual.trim().split(/\s+/)[0] !== "v" + pins.caddy.version) throw new ApiError("La version du binaire Caddy ne correspond pas à la publication officielle.", 422);
        stageContainer = (await runCommand("docker", ["create", stage], { env })).trim();
        if (!/^[a-f0-9]{64}$/.test(stageContainer)) throw new ApiError("Conteneur Caddy candidat non identifiable.", 422);
        await runCommand("docker", ["cp", `${stageContainer}:/caddy`, join(candidate, "caddy")], { env });
        await scanBinary(candidate, cache);
      } finally {
        if (stageContainer) await runCommand("docker", ["rm", "--force", stageContainer], { env }).catch(() => {});
        await runCommand("docker", ["image", "rm", "--force", stage], { env }).catch(() => {});
      }
    }
    await log("Construction isolée de la candidate et exécution des tests frontend.");
    await runCommand("docker", ["build", "--platform=linux/amd64", "--tag", image, ...Object.keys(buildVars).flatMap(key => ["--build-arg", key]), context], { env, timeout: 900_000 });
    container = (await runCommand("docker", ["create", image], { env })).trim();
    if (!/^[a-f0-9]{64}$/.test(container)) throw new ApiError("Conteneur candidat non identifiable.", 422);
    await mkdir(bundle);
    for (const file of ["caddy", "dist", "Caddyfile"]) await runCommand("docker", ["cp", `${container}:/${file}`, join(bundle, file)], { env });
    const binaryHash = await hashFile(join(bundle, "caddy"));
    await hashFile(join(bundle, "dist", "index.html"), "index.html");
    await cp(join(bundle, "caddy"), join(candidate, "caddy"));
    await scanBinary(candidate, cache);
    await writeFile(join(bundle, "Dockerfile"), bundleDockerfile);
    const create = await railwayUpdateRequest(target, "mutation StaticPreview($input:ServiceCreateInput!){serviceCreate(input:$input){id name projectId}}", { input: { projectId, environmentId, name, variables: { PORT: "8080", ...upstreams } } });
    const created = z.object({ id: uuid, name: z.literal(name), projectId: z.literal(projectId) }).parse(create.serviceCreate);
    preview = { ...target, remoteId: created.id, id: created.id, name, mode: "archive", root: "", repository: null, branch: null };
    await log(`Service de test Railway créé (${name}).`);
    // Railway detects the Dockerfile at the root of an uploaded bundle.
    const deploymentId = await deployRailwayArchive(preview, bundle, randomUUID());
    await log(`Image minimale envoyée à Railway (${deploymentId}).`);
    await waitForDeployment(preview, { deploymentId, runId: deploymentId }, async () => {});
    const active = async () => {
      const instance = (await readRailwayInstance(preview!)).serviceInstance;
      const deployments = instance.activeDeployments;
      const digest = normalizeImageDigest(deploymentEvidence(deployments?.[0]?.meta)?.imageDigest);
      if (deployments?.length !== 1 || deployments[0].id !== deploymentId || deployments[0].status !== "SUCCESS" || !digest) throw new ApiError("Image active du service de test non confirmée.", 422);
      return digest;
    };
    const digest = await active();
    const deployed = join(dir, "deployed");
    await mkdir(deployed);
    const instances = await readRailwayStaticImage(preview, deploymentId, async (binary, listing) => {
      assertMinimalListing(listing);
      if (await hashFile(binary) !== binaryHash) throw new ApiError("Le binaire déployé diffère de la candidate analysée.", 422);
      await cp(binary, join(deployed, "caddy"));
      await scanBinary(deployed, cache);
    });
    await log(`Scan de l’image Railway ${digest} terminé : zéro signalement sur ${instances.length} instance(s).`);
    const backendId = uuid.parse(backend[0].id);
    const routes = await readRailwayProbe(witness, backendId, {
      command: nonce => "env -u NODE_OPTIONS -u NODE_PATH node -e '" + minimalStaticProbeProgram.replace(/'/g, "'\\''") + `' 'http://${name}.railway.internal:8080' '${origin}' '${nonce}' '${minimalStaticProbeConfig(profile)}'`,
      parse: (output, nonce) => probeProof(nonce, profile).extend({ deployment: z.literal(backendId), service: z.literal(witness.remoteId), environment: z.literal(environmentId) }).parse(JSON.parse(output)),
    });
    if (await active() !== digest) throw new ApiError("L’image active a changé pendant les contrôles.", 409);
    return { commit, caddyCommit, recipe, binaryHash, previousDeploymentId: current[0].id as string, witnessDeploymentId: backendId, deploymentId, digest, scannedInstances: instances.length, witnesses: routes.length, imageFindings: 0, http: 1 + profile.http.length, websocket: profile.websocket.length };
  } finally {
    try {
      if (preview) {
        const removed = await railwayUpdateRequest(preview, "mutation StaticPreviewCleanup($id:String!){serviceDelete(id:$id)}", { id: preview.remoteId });
        if (removed.serviceDelete !== true) throw new ApiError(`Suppression du service de test à vérifier (${name}).`, 502);
        await log(`Service de test Railway supprimé (${name}).`);
      }
    } finally {
      if (container) await runCommand("docker", ["rm", "--force", container]).catch(() => {});
      await runCommand("docker", ["image", "rm", "--force", image]).catch(() => {});
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}
