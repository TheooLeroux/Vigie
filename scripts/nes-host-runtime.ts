import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { hashBackupStream } from "../src/lib/backup-store";
import { withRailwayInstances } from "../src/lib/updates/docker-node";
import { runCommand } from "../src/lib/updates/process";
import { transferRailwayArchive } from "./backup-railway-linked";
import { platformBackupInventory } from "./platform-backup-inventory";
import { nesRailway } from "./platform-backup-targets";

type Deployment = { serviceId: string; deploymentId: string; root: string | null };
const maxArchiveBytes = 1024 ** 3;
const layouts = {
  "/backend": { name: "backend", base: "/app", paths: ["assets", "dist", "package-lock.json", "package.json", "scripts", "src", "tsconfig.json", "uploads"] },
  "/docs-site": { name: "docs", base: "/app", paths: ["build", "package-lock.json", "package.json", "server.js"] },
  "/frontend": { name: "frontend", base: "/", paths: ["dist", "Caddyfile", "caddy"] },
} as const;

export async function nesRuntime(folder: string, services: Deployment[], environmentId: string) {
  const known = process.env.VIGIE_BACKUP_RAILWAY_KNOWN_HOST?.trim() ?? "";
  if (!/^ssh\.railway\.com ssh-ed25519 [A-Za-z0-9+/=]+$/.test(known)) throw new Error("Clé d’hôte Railway manquante.");
  const matches = (await platformBackupInventory()).filter(({ pilot, blocked, outOfScope }) =>
    pilot?.remoteId === nesRailway.remoteId && !blocked && !outOfScope);
  if (matches.length !== 1) throw new Error("Rattachement de NES à Railway indisponible.");
  const target = { provider: "railway" as const, connectionId: matches[0].row.connectionId };
  const archives = [];
  for (const [root, layout] of Object.entries(layouts)) {
    const service = services.find(item => item.root === root);
    if (!service) throw new Error("Service Railway requis absent.");
    const file = layout.name + ".tar.gz";
    const archive = join(folder, file);
    await withRailwayInstances(target, service.deploymentId, 1, async (id, args, options) => {
      const remote = id + "@ssh.railway.com";
      if (layout.name === "frontend") {
        const dir = join(folder, "frontend");
        await mkdir(dir, { mode: 0o700 });
        try {
          await runCommand("sftp", ["-q", "-b", "-", ...args, remote], { ...options, cwd: dir, timeout: 5 * 60_000,
            input: "@get -r /dist dist\n@get /Caddyfile Caddyfile\n@get /caddy caddy\n" });
          await runCommand("tar", ["-czf", archive, "-C", dir, ...layout.paths], { timeout: 180000 });
        } finally { await rm(dir, { recursive: true, force: true }); }
      } else {
        const command = 'test "$RAILWAY_SERVICE_ID" = ' + z.uuid().parse(service.serviceId) +
          ' && test "$RAILWAY_ENVIRONMENT_ID" = ' + z.uuid().parse(environmentId) +
          ' && test "$RAILWAY_DEPLOYMENT_ID" = ' + z.uuid().parse(service.deploymentId) +
          " && exec tar -czf - -C /app " + layout.paths.join(" ");
        await transferRailwayArchive(["-T", "-a", "-x", ...args, remote, command], archive, options, maxArchiveBytes);
      }
      return {};
    }, undefined, known);
    const size = (await stat(archive)).size;
    if (!size || size > maxArchiveBytes) throw new Error("Archive Railway hors limite.");
    const { digest } = await hashBackupStream(createReadStream(archive), size);
    archives.push({ file, serviceId: service.serviceId, deploymentId: service.deploymentId, base: layout.base, paths: layout.paths, bytes: size, sha256: digest });
  }
  return archives;
}
