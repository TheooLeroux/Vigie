import { createHash } from "node:crypto";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { ApiError } from "./http";
import type { ConnectionAccess, ConnectionProvider } from "./connection-types";

type Credential = { id: string; secret_cipher: string | null };
type AccessRecord = ConnectionAccess & { credential: string };
const fingerprint = (cipher: string) => createHash("sha256").update(cipher).digest("hex");
const key = (provider: ConnectionProvider, id: string) => `hosting:access:1:${provider}:${id}`;

export async function readConnectionAccess(provider: ConnectionProvider, rows: Credential[]) {
  const reports = await readCatalogReports<AccessRecord>(rows.filter(row => row.secret_cipher).map(row => key(provider, row.id)));
  const result = new Map<string, ConnectionAccess>();
  for (const row of rows) {
    const report = reports.get(key(provider, row.id));
    if (row.secret_cipher && report && report.credential === fingerprint(row.secret_cipher))
      result.set(row.id, { checkedAt: report.checkedAt, error: report.error });
  }
  return result;
}

export async function testConnectionAccess(
  provider: ConnectionProvider, stored: Credential, readCurrent: () => Promise<Credential>, probe: () => Promise<void>,
) {
  if (!stored.secret_cipher) throw new ApiError("Configurez l’accès avant de le tester.", 409);
  const reportKey = key(provider, stored.id);
  const release = await claimHostingObservation(reportKey, 30_000);
  if (!release) throw new ApiError("Un test d’accès est déjà en cours.", 409);
  try {
    const previous = (await readConnectionAccess(provider, [stored])).get(stored.id);
    if (previous && Date.now() - Date.parse(previous.checkedAt) < 10_000)
      throw new ApiError("Attendez quelques secondes avant de retester l’accès.", 429);
    let error: string | null = null;
    try { await probe(); }
    catch (failure) {
      error = failure instanceof ApiError ? failure.message : "Le service n’a pas répondu au test d’accès. Réessayez.";
    }
    if ((await readCurrent()).secret_cipher !== stored.secret_cipher)
      throw new ApiError("L’accès a changé pendant le test. Relancez-le.", 409);
    const record = { checkedAt: new Date().toISOString(), error, credential: fingerprint(stored.secret_cipher) };
    await (await hostingStorage()).prepare(`INSERT INTO wordpress_catalog (cache_key,data,expires_at) VALUES (?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at`)
      .run(reportKey, JSON.stringify(record), new Date(Date.now() + 365 * 86_400_000).toISOString());
    const { checkedAt } = record;
    return { checkedAt, error };
  } finally { await release(); }
}
