import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ApiError } from "../http";
import type { HostingConnection } from "../types";

export const agentProtocol = "vigie-local-v1" as const;
export type LocalAgentSettings = {
  protocol: typeof agentProtocol;
  directory: string;
  secret: string;
  phpBinary: string;
  wpBinary: string;
  environment: "production" | "staging";
  ready: boolean;
  /** Last persisted confirmation for agents created before the health cache. */
  lastVerifiedAt?: string;
  bundleVersion?: string;
  fileHashes?: Record<string, string>;
  previousFileHashes?: Record<string, string>;
  previousPhpBinary?: string;
};
export type AgentOperation = "inspect" | "backup" | "update" | "restore";
export function agentDirectory(root: string, username: string) {
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(username) || !root.startsWith(`/home/${username}/`) || posix.normalize(root) !== root || /[\x00-\x1f]/.test(root)) throw new ApiError("Répertoire WordPress non autorisé.");
  const directory = `/home/${username}/.vigie-agent/${createHash("sha256").update(root).digest("hex").slice(0, 16)}`;
  if (directory.startsWith(root + "/") || root.startsWith(`/home/${username}/.vigie-agent/`)) throw new ApiError("L’agent doit rester hors de la racine du site.");
  return directory;
}
export function signAgentPayload(value: unknown, secret: string) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new ApiError("Clé d’agent invalide.");
  const payload = Buffer.from(JSON.stringify(value)).toString("base64");
  return { payload, signature: createHmac("sha256", Buffer.from(secret, "hex")).update(`vigie-agent-v1\n${payload}`).digest("hex") };
}
export function openAgentPayload(raw: unknown, secret: string): unknown {
  const value = z.object({ payload: z.string().max(700_000), signature: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(raw);
  const expected = createHmac("sha256", Buffer.from(secret, "hex")).update(`vigie-agent-v1\n${value.payload}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(value.signature, "hex"))) throw new ApiError("Signature de l’agent local invalide.");
  return JSON.parse(Buffer.from(value.payload, "base64").toString("utf8"));
}
const resultSchema = z.object({ id: z.string().uuid(), runId: z.string().uuid(), operation: z.enum(["inspect", "backup", "update", "restore"]), root: z.string(), stage: z.enum(["running", "completed", "failed"]), startedAt: z.number().int(), finishedAt: z.number().int().optional(), error: z.string().regex(/^[a-z_]{1,80}$/).optional(), result: z.record(z.string(), z.unknown()).optional() });
export interface AgentFiles {
  read(file: string): Promise<string | null>;
}
// A caller supplies a trusted installation; neither HTTP clients nor jobs choose API paths.
export function cpanelAgentFiles(connection: Pick<HostingConnection, "id" | "endpoint" | "username" | "authMode"> & { secret: string }, directory: string, transport: typeof fetch = fetch) {
  const allowedDirectory = `/home/${connection.username}/.vigie-agent/`;
  if (!directory.startsWith(allowedDirectory) || !/^[a-f0-9]{16}$/.test(directory.slice(allowedDirectory.length))) throw new ApiError("Dossier d’agent invalide.");
  const authorization = connection.authMode === "token" ? `cpanel ${connection.username}:${connection.secret}` : `Basic ${Buffer.from(`${connection.username}:${connection.secret}`).toString("base64")}`;
  async function call(path: string, body?: FormData) {
    const response = await transport(connection.endpoint + path, { method: body ? "POST" : "GET", body, headers: { Authorization: authorization }, redirect: "error", signal: AbortSignal.timeout(30_000), cache: "no-store" });
    if (!response.ok) throw new ApiError("L’accès cPanel de l’agent local a échoué.", 502);
    const raw = await response.text();
    if (Buffer.byteLength(raw) > 2_000_000) throw new ApiError("Réponse cPanel trop volumineuse.", 502);
    const data = JSON.parse(raw), envelope = data.cpanelresult || data.result || data;
    if (envelope.status === 0 || envelope.event?.result === 0 || (Array.isArray(envelope.errors) && envelope.errors.length)) throw new ApiError("cPanel a refusé l’opération de l’agent local.", 502);
    return envelope.data;
  }
  function fileParts(file: string) {
    if (file === "heartbeat.json" || file === "backup-readiness.json") return { dir: directory, name: file };
    if (!/^(?:(?:jobs|results)\/[a-f0-9-]{36}\.json)$/.test(file)) throw new ApiError("Fichier d’agent non autorisé.");
    return { dir: posix.dirname(directory + "/" + file), name: posix.basename(file) };
  }
  return {
    async submit(id: string, signedJob: string) {
      const { dir, name } = fileParts("jobs/" + z.string().uuid().parse(id) + ".json");
      const form = new FormData();
      form.set("dir", dir);
      form.set("overwrite", "0");
      form.set("file-1", new Blob([signedJob]), name);
      await call("/execute/Fileman/upload_files", form);
    },
    async read(file: string) {
      const { dir, name } = fileParts(file);
      const listing = await call("/execute/Fileman/list_files?" + new URLSearchParams({ dir, include_mime: "0", include_hash: "0", include_permissions: "0", show_hidden: "1" }));
      const entries = z.array(z.object({ file: z.string(), type: z.string() })).parse(Array.isArray(listing) ? listing : listing?.files);
      const entry = entries.find(item => item.file === name);
      if (!entry) return null;
      if (entry.type !== "file") throw new ApiError("Le fichier d’agent ne doit pas être un lien.");
      const data = await call("/execute/Fileman/get_file_content?" + new URLSearchParams({ dir, file: name, charset: "utf-8" }));
      const content = typeof data === "string" ? data : data?.content;
      if (typeof content !== "string") throw new ApiError("Fichier d’agent illisible.");
      return content;
    },
  };
}
export function agentRequestId(runId: string, operation: AgentOperation) {
  z.string().uuid().parse(runId);
  const bytes = createHash("sha256").update(`${runId}:${operation}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
// Read a signed terminal backup receipt without submitting or repeating a job.
export async function timedOutBackup(files: AgentFiles, settings: LocalAgentSettings, root: string, runId: string) {
  const id = agentRequestId(runId, "backup");
  const raw = await files.read("results/" + id + ".json");
  if (!raw) return false;
  const value = resultSchema.parse(openAgentPayload(JSON.parse(raw), settings.secret));
  return value.id === id && value.runId === runId && value.root === root && value.operation === "backup" &&
    value.stage === "failed" && value.error === "process_limit" && !!value.finishedAt &&
    value.finishedAt - value.startedAt >= 300 && !value.result?.manifest;
}
// The same hosting account also runs the scheduled full backups.
export async function accountWordPressBackup(accountId: string, backup: () => Promise<unknown>,
  stopped: () => Promise<void>, claim = async (id: string) => (await import("../backups")).claimBackupAccount(id),
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  const deadline = Date.now() + 30 * 60_000;
  let release = await claim(accountId);
  while (!release && Date.now() < deadline) {
    await wait(10_000);
    release = await claim(accountId);
  }
  if (!release) throw new ApiError("Une autre sauvegarde occupe toujours ce compte d’hébergement.", 409);
  try {
    await backup();
  } catch (error) {
    // A disconnected runner cannot assume the remote backup has stopped.
    // The existing lease expires if the signed terminal receipt is unavailable.
    await stopped().then(release, () => undefined);
    throw error;
  }
  await release();
}
export function checkAgentHeartbeat(raw: string, settings: LocalAgentSettings, root: string, now = Date.now()) {
  const signal = z.object({ protocol: z.literal(agentProtocol), root: z.literal(root), time: z.number().int().positive() })
    .safeParse(openAgentPayload(JSON.parse(raw), settings.secret));
  if (!signal.success || signal.data.time * 1000 > now + 60_000)
    throw new ApiError("Signal WordPress non concordant. Vérifiez la configuration et l’heure de l’agent.", 409);
  if (now - signal.data.time * 1000 > 10 * 60_000)
    throw new ApiError("Agent WordPress sans signal depuis plus de dix minutes. Vérifiez la tâche cron PHP et les opérations en cours avant de relancer.", 409);
}
export class WordPressOperationError extends ApiError {
  constructor(readonly code: string, operation: AgentOperation, elapsed?: number) {
    const label = { inspect: "inspection", backup: "sauvegarde", update: "mise à jour", restore: "restauration" }[operation];
    const duration = elapsed !== undefined && elapsed >= 0 ? ` après ${elapsed} s` : "";
    super(`Échec du contrôle WordPress : ${code} · ${label}${duration}.`);
  }
}
export function requireLocalBackup(value: unknown, directory:string, root:string, runId:string, now=Date.now()) {
  const hash=z.string().regex(/^[0-9a-f]{64}$/);
  const receipt=z.object({backup:z.literal(directory+"/backups/"+runId),manifest:z.object({
    root:z.literal(root),runId:z.literal(runId),files:hash,database:hash,createdAt:z.number().int().positive(),
  })}).safeParse(value);
  if (!receipt.success || receipt.data.manifest.createdAt*1000 < now-15*60000 ||
      receipt.data.manifest.createdAt*1000 > now+60000 || receipt.data.manifest.files===receipt.data.manifest.database)
    throw new ApiError("La sauvegarde locale signée des fichiers et de la base ne correspond pas à cette installation.",409);
}
export async function confirmedAgentOperation(files: ReturnType<typeof cpanelAgentFiles>, settings: LocalAgentSettings, root: string, runId: string,
  operation: "inspect" | "backup" | "update", extra: { webPhp?: string; plan?: import("./wordpress-security").WordPressUpdatePlan } = {}) {
  const id = agentRequestId(runId, operation);
  const job = { id, runId, root, operation, ...extra };
  const previous = await files.read(`jobs/${id}.json`);
  if (previous) {
    const { issuedAt: _, ...recorded } = openAgentPayload(JSON.parse(previous), settings.secret) as typeof job & { issuedAt: number };
    if (!isDeepStrictEqual(recorded, job)) throw new ApiError("Une autre opération utilise cette référence.");
  } else {
    if (operation === "inspect") {
      const signal = await files.read("heartbeat.json");
      if (signal) checkAgentHeartbeat(signal, settings, root);
    }
    await files.submit(id, JSON.stringify(signAgentPayload({ ...job, issuedAt: Math.floor(Date.now()/1000) }, settings.secret)));
  }
  const until = Date.now() + (operation==="backup" && settings.bundleVersion==="wordpress-official-v11" ? 48 : 15) * 60_000;
  while (Date.now() < until) {
    const raw = await files.read(`results/${id}.json`).catch(error => {
      if (error instanceof TypeError && error.message === "fetch failed" || error instanceof Error && error.name === "TimeoutError") return null;
      throw error;
    });
    if (raw) {
      const value = resultSchema.parse(openAgentPayload(JSON.parse(raw), settings.secret));
      if (value.id !== id || value.runId !== runId || value.root !== root || value.operation !== operation) throw new ApiError("Résultat WordPress non concordant.");
      if (value.stage === "failed") throw new WordPressOperationError(value.error || "unknown", operation,
        value.finishedAt === undefined ? undefined : value.finishedAt - value.startedAt);
      if (value.stage === "completed") return value.result || {};
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new ApiError("Réponse de l’agent WordPress en attente après 15 min · " + operation + ".");
}
export async function assertAgentRunStopped(files: AgentFiles, settings: LocalAgentSettings, root: string, runId: string) {
  for (const operation of ["inspect", "backup", "update", "restore"] as const) {
    const id = agentRequestId(runId, operation);
    if (!await files.read(`jobs/${id}.json`)) continue;
    const raw = await files.read(`results/${id}.json`);
    if (!raw) throw new ApiError("Une demande de l’agent local reste en attente. Vérifiez son arrêt avant de clôturer.", 409);
    const result = resultSchema.parse(openAgentPayload(JSON.parse(raw), settings.secret));
    if (result.id !== id || result.runId !== runId || result.root !== root || result.operation !== operation || result.stage === "running") throw new ApiError("L’arrêt de l’agent local n’est pas confirmé. Le verrou est conservé.", 409);
  }
}
