import { z } from "zod";
import { ApiError } from "../http";
import { readRailwayProbe } from "./docker-node";
import type { UpdateTarget } from "./types";

export type TailscaleProof = { version: string; device: string; addresses: string[]; onlinePeers: string[] };
const probeErrors = {
  socks_unverifiable: "Les tables TCP du conteneur Tailscale sont indisponibles.",
  socks_not_listening: "Le port du proxy SOCKS Tailscale n’écoute pas encore.",
  tailscale_peer_unreachable: "Le pair Tailscale de vérification est injoignable.",
};
const tailscaleNotConnected = "Le client Tailscale n’est pas connecté";
export function tailscaleProbePending(error: unknown) {
  return error instanceof ApiError && (error.message.startsWith(tailscaleNotConnected) ||
    [probeErrors.socks_not_listening, probeErrors.tailscale_peer_unreachable].includes(error.message));
}
export const tailnetIPv4 = (value: string) => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3})\.(?:\d{1,3})$/.test(value) && value.split(".").every(part => Number(part) <= 255);
export function tailscaleProbeCommand(nonce: string, port: number, peer?: string) {
  if (!z.uuid().safeParse(nonce).success || !Number.isInteger(port) || port < 1 || port > 65535 || peer && !tailnetIPv4(peer)) throw new ApiError("Paramètres de sonde réseau invalides.", 422);
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const script = `set -eu
set --
for table in /proc/net/tcp /proc/net/tcp6; do if test -r "$table"; then set -- "$@" "$table"; fi; done
if [ "$#" -eq 0 ]; then printf '%s\\n' VIGIE_ERROR=socks_unverifiable; exit 1; fi
if ! awk 'NR>1 && $2 ~ /:${hex}$/ && $4=="0A" {found=1} END {exit !found}' "$@"; then printf '%s\\n' VIGIE_ERROR=socks_not_listening; exit 1; fi
${peer ? `if ! tailscale ping --c=1 --timeout=5s ${peer} >/dev/null 2>&1; then printf '%s\\n' VIGIE_ERROR=tailscale_peer_unreachable; exit 1; fi\n` : ""}printf '%s\\n' 'VIGIE:${nonce}' "$RAILWAY_DEPLOYMENT_ID" "$RAILWAY_SERVICE_ID" "$RAILWAY_ENVIRONMENT_ID"
uname -m
exec tailscale status --json`;
  return "env -u ENV -u BASH_ENV /bin/sh -c '" + script.replace(/'/g, "'\\''") + "'";
}
export function parseTailscaleProbe(output: string, nonce: string, target: UpdateTarget, deployment: string): TailscaleProof {
  if (Buffer.byteLength(output) > 256_000) throw new ApiError("Réponse Tailscale trop volumineuse.", 422);
  const lines = output.trim().split(/\r?\n/);
  if (lines[0] !== `VIGIE:${nonce}` || lines[1] !== deployment || lines[2] !== target.remoteId || lines[3] !== target.environmentId) throw new ApiError("La sonde Tailscale ne correspond pas au déploiement attendu.", 422);
  if (lines[4] !== "x86_64") throw new ApiError("La plateforme du proxy Tailscale doit être qualifiée avant sa maintenance.", 422);
  let raw: unknown; try { raw = JSON.parse(lines.slice(5).join("\n")); } catch { throw new ApiError("État Tailscale non vérifiable.", 422); }
  // Keep the same proof requirements, but distinguish a disconnected client
  // from a malformed attestation. Never echo device, peer or raw status data.
  const status = z.object({ BackendState: z.string() }).safeParse(raw);
  if (!status.success) throw new ApiError("Tailscale · état du client non vérifiable.", 422);
  if (status.data.BackendState !== "Running") throw new ApiError(tailscaleNotConnected + " · service non démarré.", 422);
  const local = z.object({ Self: z.object({ Online: z.boolean() }) }).safeParse(raw);
  if (!local.success) throw new ApiError("Tailscale · état de connexion non vérifiable.", 422);
  if (!local.data.Self.Online) throw new ApiError(tailscaleNotConnected + " · instance hors ligne.", 422);
  const binary = z.object({ Version: z.string().max(200) }).safeParse(raw);
  const version = binary.success && binary.data.Version.match(/^\d+\.\d+\.\d+(?=-|$)/)?.[0];
  if (!version) throw new ApiError("Tailscale · version du client non attestée.", 422);
  const addresses = z.array(z.string().max(100)).max(10);
  const parsed = z.object({
    Self: z.object({ ID: z.string().min(1).max(150), TailscaleIPs: addresses.min(1) }),
    Peer: z.record(z.string(), z.object({ Online: z.boolean(), TailscaleIPs: addresses })).optional(),
  }).safeParse(raw);
  if (!parsed.success) throw new ApiError(parsed.error.issues.some(i => i.path[0] === "Self")
    ? "Tailscale · identité ou adresses du client non vérifiables."
    : "Tailscale · état des pairs non vérifiable.", 422);
  return { version, device: parsed.data.Self.ID, addresses: parsed.data.Self.TailscaleIPs, onlinePeers: [...new Set(Object.values(parsed.data.Peer || {}).filter(peer => peer.Online).flatMap(peer => peer.TailscaleIPs).filter(tailnetIPv4))].sort() };
}
export async function readTailscale(target: UpdateTarget, deployment: string, port: number, peer?: string): Promise<TailscaleProof> {
  const results = await readRailwayProbe(target, deployment, { command: nonce => tailscaleProbeCommand(nonce, port, peer), parse: (output, nonce) => parseTailscaleProbe(output, nonce, target, deployment), errorMessages: probeErrors });
  if (results.length !== 1) throw new ApiError("Le proxy Tailscale doit avoir une seule instance active.", 422);
  return results[0];
}
