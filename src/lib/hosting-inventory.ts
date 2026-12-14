import { randomBytes, createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { clearWatchAlert, queueWatchAlert } from "./watch-alerts";
import { recordWatchFailure } from "./watch-incident";
import { wordpressInventoryRetryAt } from "./observation-freshness";
import { claimHostingObservation, hostingStorage } from "./hosting-storage";
import {
  withHostingCredentials,
} from "./hosting-connections";
import { hostingDiscovery, hostingInstallation } from "./hosting-discovery";
import { transaction, log, get } from "./db";
import { ApiError } from "./http";
import { sealConnectorSecret, openConnectorSecret } from "./connector-secrets";
import { cpanelReadClient } from "./connectors/cpanel-read";
import { collectMissingMetadata, collectWordPressFiles } from "./connectors/wordpress-files";
import { collectObserver } from "./connectors/wordpress-observer";
import { refreshExpiredWordPressCatalogs } from "./connectors/wordpress-catalog";
import { enrichPhpRelease } from "./connectors/php-releases";
import type { HostingInstallationView, SiteInventory, Project } from "./types";
const running = new Set<string>();
type ObserverRow = { secret_cipher: string; data: string };
async function observerRow(id: string) {
  return (await (await hostingStorage())
    .prepare(
      "SELECT secret_cipher,data FROM hosting_observers WHERE installation_id=?",
    )
    .get(id)) as ObserverRow | undefined;
}
function observerContext(item: HostingInstallationView) {
  return `vigie:wordpress-observer:v1:${item.id}:${item.connectionId}:${item.documentRoot}`;
}
async function writeInventory(id: string, inventory: SiteInventory) {
  (await (await hostingStorage())
    .prepare(
      "INSERT INTO hosting_site_inventories VALUES (?,?) ON CONFLICT(installation_id) DO UPDATE SET data=excluded.data",
    )
    .run(id, JSON.stringify(inventory)));
}
async function assertCurrent(original: HostingInstallationView) {
  const current = (await hostingInstallation(original.id));
  if (current.missingSince || current.ignored || current.documentRoot !== original.documentRoot || current.connectionId !== original.connectionId || current.project?.id !== original.project?.id || (original.project?.lifecycle === "active" && current.project?.lifecycle !== "active"))
    throw new ApiError(
      "L’installation a changé pendant la collecte. Relancez la synchronisation.",
      409,
    );
  return current;
}
export async function inventoryUrl(item: HostingInstallationView) {
  const project = item.project
    ? (await get<Project>("projects", item.project.id, "live"))
    : null;
  if (project?.url) {
    try {
      const url = new URL(project.url);
      if (
        [...item.domains, ...item.aliases].includes(url.hostname.toLowerCase())
      )
        return url.href;
    } catch {
      /* Use a discovered domain instead. */
    }
  }
  if (!item.domains[0])
    throw new ApiError("Aucun domaine n’est associé à ce site.");
  return `https://${item.domains[0]}/`;
}

export async function withWordPressObserver<T>(
  item: HostingInstallationView,
  read: (url: string, secret: string) => Promise<T> | T,
) {
  const observer = await observerRow(item.id);
  if (!item.observerConfigured || !observer || JSON.parse(observer.data).status !== "installed") return null;
  return read(await inventoryUrl(item), openConnectorSecret(observer.secret_cipher, observerContext(item)));
}
export async function collectHostingInventories(
  connectionId: string,
  transport: typeof fetch = fetch,
  catalogTransport: typeof fetch = fetch,
  installationId?: string,
  resolveDns = lookup,
  options: { readOnlyProjectId?: string; origin?: "workflow" | "background"; directWorker?: boolean } = {},
) {
  const scope = options.readOnlyProjectId && installationId ? installationId : connectionId;
  const discovery = await hostingDiscovery(connectionId);
  const deferredResult = { success: 0, failed: 0, opened: 0, deferred: 1, discovery };
  let installations = discovery.installations.filter(
    (i) =>
      i.kind === "wordpress" &&
      !i.ignored &&
      !i.missingSince &&
      (!options.readOnlyProjectId || (i.observerConfigured && i.project?.id === options.readOnlyProjectId && i.project.lifecycle === "active")) &&
      (!installationId || i.id === installationId),
  );
  if (installationId && !installations.length)
    throw new ApiError(
      "Cette installation WordPress ne peut pas être collectée.",
    );
  if (
    installationId &&
    installations.some(
      (i) =>
        i.inventory &&
        Date.now() - Date.parse(i.inventory.lastAttemptAt) < 10_000,
    )
  ) {
    if (options.origin) return deferredResult;
    throw new ApiError(
      "Attendez quelques secondes avant de relancer la collecte.",
      429,
    );
  }
  installations = installations.filter(
    (i) =>
      !i.inventory ||
      Date.now() - Date.parse(i.inventory.lastAttemptAt) >= 10_000,
  );
  if (running.has(scope)) {
    if (options.origin) return deferredResult;
    throw new ApiError("Une collecte est déjà en cours sur ce compte.", 409);
  }
  running.add(scope);
  const collectionId = randomUUID();
  try {
    return await withHostingCredentials(connectionId, async (input) => {
      const client = cpanelReadClient(input, transport);
      let cursor = 0, success = 0, failed = 0, opened = 0, deferred = 0;
      async function worker() {
        while (cursor < installations.length) {
          const item = installations[cursor++];
          const release = await claimHostingObservation(`wordpress:${item.id}`);
          if (!release) {
            if (options.origin) { deferred++; continue; }
            if (installationId) throw new ApiError("Une collecte est déjà en cours pour ce site.", 409);
            failed++;
            continue;
          }
          try {
            const latest = await assertCurrent(item);
            if (options.origin && (wordpressInventoryRetryAt(latest.inventory) > Date.now() || latest.inventory?.lastAttemptAt !== item.inventory?.lastAttemptAt)) { deferred++; continue; }
            const observer = await observerRow(item.id);
            const url = observer ? await inventoryUrl(item) : null;
            const secret = observer ? openConnectorSecret(observer.secret_cipher, observerContext(item)) : null;
            let snapshot: SiteInventory;
            try {
              if (observer) {
                try {
                  snapshot = await collectObserver(url!, item.documentRoot, secret!, transport, resolveDns, false,
                    options.directWorker ? { refresh: false, signal: AbortSignal.timeout(45_000) } : undefined);
                  if (options.directWorker && snapshot.collectionMode === "early") {
                    throw new ApiError("Inventaire direct incomplet.");
                  }
                } catch (error) {
                  if (error instanceof ApiError && (error.status === 429 || error.status === 503)) throw error;
                  // A database registration does not prove that a restored site still has our file.
                  // Repair only linked active sites; ownership/hash checks still apply before writing.
                  if (options.readOnlyProjectId || !item.project || item.project.lifecycle !== "active") throw error;
                  const repaired = await installObserverOnAccount(await observerPlan(item.id), item, transport, resolveDns, true);
                  snapshot = repaired.installation.inventory!;
                }
              } else if (options.readOnlyProjectId) {
                throw new ApiError("Connecteur WordPress indisponible.", 409);
              } else if (item.project?.lifecycle === "active") {
                const installed = await installObserverOnAccount(await observerPlan(item.id), item, transport, resolveDns, true);
                snapshot = installed.installation.inventory!;
              } else {
                snapshot = await collectWordPressFiles(client, item.documentRoot, catalogTransport);
              }
              if (latest.inventory?.error && (!snapshot.observedAt || snapshot.collectionMode === "early"))
                throw new ApiError("Le connecteur répond, mais l’inventaire WordPress complet reste indisponible.", 502);
              if (snapshot.source === "wordpress-observer") {
                await collectMissingMetadata(client, item.documentRoot, snapshot);
                snapshot = await refreshExpiredWordPressCatalogs(snapshot, catalogTransport);
              }
              snapshot = await enrichPhpRelease(snapshot, catalogTransport);
            } catch (e) {
              // The relay owns the failure record when a direct attempt can still be recovered.
              if (options.directWorker) throw e;
              const message = e instanceof ApiError ? e.message : "La collecte a échoué. Le dernier inventaire est conservé.";
              await transaction(async () => {
                const current = await assertCurrent(item);
                if (await persistInventoryFailure(current, message, options.origin === "workflow", e instanceof ApiError ? e.retryAfter : undefined)) opened++;
              });
              failed++;
              continue;
            }
            await transaction(async () => {
              const current = await assertCurrent(item);
              if (current.inventory?.error) await clearWatchAlert("wordpress", item.id);
              (await writeInventory(item.id, snapshot));
              (await log(
                "live",
                current.inventory?.error ? "hosting.inventory_recovered" : "hosting.inventory",
                `Inventaire ${snapshot.source === "wordpress-observer" ? "WordPress" : "des fichiers WordPress"} relevé sur ${item.domains[0]} : ${snapshot.plugins.length} extensions, ${snapshot.themes.length} thèmes.`,
                item.project?.id || null,
                collectionId,
              ));
            });
            success++;
          } finally { await release(); }
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      return { success, failed, opened, deferred, discovery: (await hostingDiscovery(connectionId)) };
    });
  } finally {
    running.delete(scope);
  }
}
const observerFile = "vigie-observer.php";
async function persistInventoryFailure(item: HostingInstallationView, reason: string, workflow: boolean, retryAfter?: number) {
  const { incident, opened } = recordWatchFailure(item.inventory, reason, Date.now(), retryAfter);
  const previous = item.inventory ?? {
    source: "cpanel-files" as const, observedAt: null, wordpress: null, php: null, site: null,
    configuration: null, database: null, plugins: [], themes: [], warnings: [],
  };
  await writeInventory(item.id, { ...previous, lastAttemptAt: incident.lastAttemptAt, error: reason, incident });
  if (opened) {
    await log("live", "hosting.inventory_failed", `Collecte impossible sur ${item.domains[0]} : ${reason}`, item.project?.id || null);
    if (!workflow && item.project?.id) await queueWatchAlert("wordpress", item.id, item.project.id);
  }
  return opened;
}

async function recordObserverFailure(id: string, error: unknown) {
  const reason = error instanceof ApiError ? error.message : "Installation du connecteur impossible.";
  await transaction(async () => {
    await persistInventoryFailure(await hostingInstallation(id), `Connecteur : ${reason}`, false);
  });
}
export async function provisionLinkedObservers(
  connectionId: string,
  transport: typeof fetch = fetch,
  resolveDns = lookup,
) {
  const issues: { installationId: string; message: string }[] = [];
  for (const site of (await hostingDiscovery(connectionId)).installations.filter(
    (i) =>
      i.kind === "wordpress" &&
      i.project?.lifecycle === "active" &&
      !i.ignored &&
      !i.missingSince,
  )) {
    try {
      await installObserver(site.id, true, transport, resolveDns);
    } catch (error) {
      (await recordObserverFailure(site.id, error));
      issues.push({
        installationId: site.id,
        message:
          error instanceof ApiError
            ? error.message
            : "Installation impossible.",
      });
    }
  }
  return { discovery: (await hostingDiscovery(connectionId)), issues };
}
export async function provisionLinkedObserver(
  id: string,
  transport: typeof fetch = fetch,
  resolveDns = lookup,
) {
  const item = (await hostingInstallation(id));
  if (
    item.kind !== "wordpress" ||
    item.project?.lifecycle !== "active" ||
    item.ignored ||
    item.missingSince
  )
    return;
  try {
    await installObserver(id, true, transport, resolveDns);
  } catch (error) {
    (await recordObserverFailure(id, error));
  }
}
export async function observerPlan(id: string) {
  const item = (await hostingInstallation(id));
  if (item.kind !== "wordpress" || item.missingSince || !item.project)
    throw new ApiError(
      "Le connecteur nécessite un WordPress rattaché et retrouvé.",
    );
  const source = readFileSync(
    join(process.cwd(), "connectors/wordpress", observerFile),
    "utf8",
  );
  return {
    installationId: id,
    domain: item.domains[0],
    project: item.project.name,
    path: posix.join(item.documentRoot, "wp-content/mu-plugins", observerFile),
    url: (await inventoryUrl(item)),
    version: "1.0.5",
    sourceSha256: createHash("sha256").update(source).digest("hex"),
    installed: Boolean((await observerRow(id))),
    source,
  };
}
// Remote writes are limited to the confirmed installation and authorized automatic repair paths.
export async function installObserver(
  id: string,
  confirmed: boolean,
  transport: typeof fetch = fetch,
  resolveDns = lookup,
) {
  if (confirmed !== true)
    throw new ApiError(
      "Confirmez l’installation du connecteur de lecture sur ce WordPress.",
    );
  const plan = (await observerPlan(id)),
    item = (await hostingInstallation(id));
  if (running.has(item.connectionId))
    throw new ApiError("Une collecte est déjà en cours sur ce compte.", 409);
  running.add(item.connectionId);
  try {
    return await installObserverOnAccount(plan, item, transport, resolveDns);
  } finally {
    running.delete(item.connectionId);
  }
}
// Caller owns the account collection lock; never reacquire it during a repair.
async function installObserverOnAccount(
  plan: Awaited<ReturnType<typeof observerPlan>>,
  item: HostingInstallationView,
  transport: typeof fetch,
  resolveDns: typeof lookup,
  collecting = false,
) {
  const id = item.id;
  return withHostingCredentials(item.connectionId, async (input) => {
      const root = posix.normalize(item.documentRoot);
      if (!root.startsWith(`/home/${input.username}/`) || root.includes("\0"))
        throw new ApiError("Répertoire hors du compte o2switch.");
      const client = cpanelReadClient(input, transport),
        contentDir = posix.join(root, "wp-content"),
        dir = posix.join(contentDir, "mu-plugins");
      const contents = await client.list(contentDir, ["mu-plugins"]),
        mu = contents.find((f) => f.file === "mu-plugins");
      if (mu && mu.type !== "dir")
        throw new ApiError(
          "Le dossier mu-plugins n’est pas un répertoire utilisable.",
        );
      const files = mu ? await client.list(dir) : [];
      const existing = files.find((f) => f.file === observerFile);
      let row = (await observerRow(id));
      if (existing && existing.type !== "file")
        throw new ApiError("Le connecteur existant n’est pas un fichier utilisable.", 409);
      if (existing && !row)
        throw new ApiError(
          "Un fichier vigie-observer.php existe déjà. Il ne sera pas écrasé.",
          409,
        );
      let secret = row
        ? openConnectorSecret(row.secret_cipher, observerContext(item))
        : randomBytes(32).toString("hex");
      const source = plan.source.replace("__VIGIE_SECRET_HEX__", secret),
        hash = createHash("sha256").update(source).digest("hex");
      let needsUpgrade = false;
      if (existing) {
        const current = await client.read(dir, observerFile);
        const currentHash = createHash("sha256").update(current).digest("hex");
        if (
          currentHash !== hash &&
          currentHash !== JSON.parse(row!.data).sourceSha256
        )
          throw new ApiError(
            "Le connecteur existant diffère du fichier prévu. Aucun écrasement automatique.",
            409,
          );
        needsUpgrade = currentHash !== hash;
      }
      (await transaction(async () => {
        (await assertCurrent(item));
        (await (await hostingStorage())
          .prepare(
            "INSERT INTO hosting_observers VALUES (?,?,?) ON CONFLICT(installation_id) DO NOTHING",
          )
          .run(
            id,
            sealConnectorSecret(secret, observerContext(item)),
            JSON.stringify({
              status: "pending",
              sourceSha256: hash,
              createdAt: new Date().toISOString(),
            }),
          ));
      }));
      const owner = await observerRow(id);
      if (!owner || openConnectorSecret(owner.secret_cipher, observerContext(item)) !== secret)
        throw new ApiError("Une autre installation du connecteur est en cours. Le prochain contrôle réessaiera.", 409);
      const authorization =
        input.authMode === "token"
          ? `cpanel ${input.username}:${input.secret}`
          : `Basic ${Buffer.from(input.username + ":" + input.secret).toString("base64")}`;
      if (!mu) {
        const params = new URLSearchParams({
          cpanel_jsonapi_user: input.username,
          cpanel_jsonapi_apiversion: "2",
          cpanel_jsonapi_module: "Fileman",
          cpanel_jsonapi_func: "mkdir",
          path: contentDir,
          name: "mu-plugins",
          permissions: "0755",
        });
        const response = await transport(input.endpoint + "/json-api/cpanel", {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params,
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok)
          throw new ApiError(
            "Le dossier du connecteur n’a pas pu être créé.",
            502,
          );
        // Verify actual filesystem state rather than trusting the API2 event flag.
        if (
          !(await client.list(contentDir, ["mu-plugins"])).some(
            (f) => f.file === "mu-plugins" && f.type === "dir",
          )
        )
          throw new ApiError(
            "Le dossier du connecteur n’a pas pu être créé.",
            502,
          );
      }
      if (!existing || needsUpgrade) {
        const form = new FormData();
        form.set("dir", dir);
        form.set("overwrite", needsUpgrade ? "1" : "0");
        form.set(
          "file-1",
          new Blob([source], { type: "application/x-httpd-php" }),
          observerFile,
        );
        const response = await transport(
          input.endpoint + "/execute/Fileman/upload_files",
          {
            method: "POST",
            headers: { Authorization: authorization },
            body: form,
            redirect: "manual",
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (!response.ok)
          throw new ApiError(
            "Le connecteur n’a pas pu être déposé sur le site.",
            502,
          );
        const saved = await client.read(dir, observerFile);
        if (createHash("sha256").update(saved).digest("hex") !== hash)
          throw new ApiError("Le fichier déposé n’a pas pu être vérifié.", 502);
      }
      (await transaction(async () => {
        (await assertCurrent(item));
        const current = await observerRow(id);
        if (!current) throw new ApiError("Le rattachement du connecteur a changé pendant son installation.", 409);
        (await (await hostingStorage())
          .prepare(
            "UPDATE hosting_observers SET data=? WHERE installation_id=?",
          )
          .run(JSON.stringify({ ...JSON.parse(current.data), sourceSha256: hash }), id));
      }));
      const snapshot = await enrichPhpRelease(
        await collectObserver(plan.url, root, secret, transport, resolveDns),
        transport,
      );
      (await transaction(async () => {
        const current = await assertCurrent(item);
        if (!collecting && !(current.inventory?.error && snapshot.collectionMode === "early")) {
          await writeInventory(id, snapshot);
          if (current.inventory?.error) {
            await clearWatchAlert("wordpress", id);
            await log("live", "hosting.inventory_recovered", `Inventaire WordPress rétabli sur ${item.domains[0]}.`, item.project!.id);
          }
        }
        (await (await hostingStorage())
          .prepare(
            "UPDATE hosting_observers SET data=? WHERE installation_id=?",
          )
          .run(
            JSON.stringify({
              status: "installed",
              sourceSha256: hash,
              installedAt: new Date().toISOString(),
            }),
            id,
          ));
        (await log(
          "live",
          "hosting.observer_installed",
          `Connecteur d’inventaire WordPress 1.0.5 installé et vérifié sur ${item.domains[0]}.`,
          item.project!.id,
        ));
      }));
      return {
        installation: collecting ? { ...await hostingInstallation(id), inventory: snapshot } : await hostingInstallation(id),
        discovery: (await hostingDiscovery(item.connectionId)),
      };
    });
}
