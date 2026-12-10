import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../http";
import {
  installedChallenge, installedDigest, installedManifest, installedRoute, matchesInstalledDeployment,
  maxInstalledBytes, vigieInstalledTarget, type InstalledDeployment, type InstalledManifest,
} from "../vercel-installed-packages";

const origin = vigieInstalledTarget.origin;
const attestation = z.object({
  nonce: installedDigest, manifest: installedManifest, digest: installedDigest,
  timestamp: z.string().regex(/^\d{10}$/), signature: installedDigest,
}).strict();

function signature(purpose: "request" | "response", projectId: string, timestamp: string, body: string) {
  const secret = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY ?? "";
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new ApiError("Clé d’inventaire Vercel indisponible.", 503);
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(secret, "hex"), Buffer.alloc(0), `vigie:vercel-installed:v1:${projectId}`, 32));
  return createHmac("sha256", key).update(`${purpose}\n${installedRoute}\n${timestamp}\n${body}`).digest("hex");
}

function verifySignature(purpose: "request" | "response", projectId: string, timestamp: string, body: string, provided: string) {
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 90 || !installedDigest.safeParse(provided).success ||
    !timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(signature(purpose, projectId, timestamp, body), "hex"))) {
    throw new ApiError("Signature d’inventaire Vercel invalide ou expirée.", 401);
  }
}

const digestOf = (manifest: InstalledManifest) => createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
const signedResponse = (nonce: string, digest: string) => JSON.stringify([nonce, digest]);

export async function readInstalledBody(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw new ApiError("Corps d’inventaire Vercel indisponible.", 400);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new ApiError("Inventaire Vercel trop volumineux.", 413);
    }
    chunks.push(value);
  }
}

export function installedRequest(expected: InstalledDeployment) {
  const challenge = installedChallenge.parse({ ...expected, nonce: randomBytes(32).toString("hex") });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(challenge);
  return { challenge, body, headers: { "Content-Type": "application/json", "X-Vigie-Time": timestamp,
    "X-Vigie-Signature": signature("request", challenge.projectId, timestamp, body) } };
}

export async function answerInstalledRequest(raw: string, timestamp: string, mac: string, load: () => Promise<string>, env = process.env) {
  const projectId = env.VERCEL_PROJECT_ID ?? "";
  if (env.VERCEL !== "1" || env.VERCEL_ENV !== "production" || projectId !== vigieInstalledTarget.remoteId) {
    throw new ApiError("Inventaire limité au déploiement Vercel de production de Vigie.", 503);
  }
  verifySignature("request", projectId, timestamp, raw, mac);
  const challenge = installedChallenge.parse(JSON.parse(raw));
  const current = { projectId, deploymentId: env.VERCEL_DEPLOYMENT_ID ?? "", commit: env.VERCEL_GIT_COMMIT_SHA ?? "" };
  if (!matchesInstalledDeployment(challenge, current)) throw new ApiError("Le déploiement servi ne correspond pas à l’inventaire demandé.", 409);
  const file = await load();
  if (Buffer.byteLength(file) > maxInstalledBytes) throw new ApiError("Inventaire du build trop volumineux.", 413);
  const manifest = installedManifest.parse(JSON.parse(file));
  if (!matchesInstalledDeployment(manifest, current)) throw new ApiError("L’inventaire a été produit par un autre déploiement.", 409);
  const digest = digestOf(manifest);
  const at = String(Math.floor(Date.now() / 1000));
  return { nonce: challenge.nonce, digest, manifest, timestamp: at,
    signature: signature("response", projectId, at, signedResponse(challenge.nonce, digest)) };
}

export function verifyInstalledResponse(raw: unknown, expected: InstalledDeployment, nonce: string) {
  const proof = attestation.parse(raw);
  if (!matchesInstalledDeployment(proof.manifest, expected)) throw new ApiError("Ancien relevé Vercel rejeté.", 409);
  if (proof.nonce !== nonce || proof.digest !== digestOf(proof.manifest)) throw new ApiError("Empreinte ou demande d’inventaire incohérente.", 409);
  verifySignature("response", expected.projectId, proof.timestamp, signedResponse(proof.nonce, proof.digest), proof.signature);
  return { manifest: proof.manifest, digest: proof.digest };
}

export async function readInstalledFromProduction(expected: InstalledDeployment, transport: typeof fetch = fetch) {
  const req = installedRequest(expected);
  const response = await transport(origin + installedRoute, {
    method: "POST", headers: req.headers, body: req.body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiError("Lecture de l’inventaire Vercel refusée.", response.status);
  }
  const raw = await readInstalledBody(response.body, maxInstalledBytes);
  return verifyInstalledResponse(JSON.parse(raw), expected, req.challenge.nonce);
}
