import { z } from "zod";

const counts=z.array(z.number().int().nonnegative()).min(1).max(10);
export const archiveMetadata=z.object({
  imageDigest:z.string().regex(/^sha256:[0-9a-f]{64}$/),
  volumeId:z.uuid(), deploymentId:z.uuid(), tables:counts
});
export const recoveryEvidence=archiveMetadata.extend({
  verified:z.object({
    major:z.enum(["16","17","18"]), restarted:z.literal(true),
    readable:counts, populated:counts,
  })
}).refine(({tables,verified:v})=>tables.length===v.readable.length && tables.length===v.populated.length &&
  tables.every((n,i)=>n===v.readable[i] && v.populated[i]<=n));

export function verifyRestore(output:string,expected:number) {
  const match=/^verified (\d+) (\d+) (\d+)$/.exec(output.trim());
  if (!match || Number(match[1])!==expected || Number(match[2])!==expected || Number(match[3])>expected)
    throw new Error("Le manifeste, la liste de l’export et les tables restaurées ne concordent pas.");
  return {readable:Number(match[2]),populated:Number(match[3])};
}

// Only aggregate counts leave the isolated container. Compare per-table OIDs
// and row counts across a real stop/start on the same throwaway cluster.
export const postgresRestore=String.raw`set -eu
  export PGDATA=/tmp/cluster PGHOST=/tmp
  initdb -A trust --no-locale -E UTF8 >/dev/null
  start() { pg_ctl -l /tmp/server.log -o "-c listen_addresses='' -k /tmp" start >/dev/null; }
  scan() {
    PGOPTIONS="-c default_transaction_read_only=on" psql -X -qAt -v ON_ERROR_STOP=1 -d trial <<'SQL'
SELECT format('SELECT %s, count(*) FROM ONLY %I.%I', c.oid, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY c.oid
\gexec
SQL
  }
  start
  createdb trial
  pg_restore --list /backup.dump >/tmp/list
  pg_restore --no-owner --no-privileges --exit-on-error --single-transaction -d trial /backup.dump
  scan >/tmp/before
  pg_ctl -m fast stop >/dev/null
  start
  scan >/tmp/after
  test "$(cat /tmp/before)" = "$(cat /tmp/after)"
  entries=$(awk '$4=="TABLE" && $5=="DATA" && $1 ~ /^[0-9]+;$/ {n++} END{print n+0}' /tmp/list)
  awk -F'|' -v entries="$entries" '
    $0 !~ /^[0-9]+[|][0-9]+$/ {exit 1}
    $2>0 {n++}
    END{print "verified", entries, NR, n+0}
  ' /tmp/after
`;
