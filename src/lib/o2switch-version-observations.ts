import { cpanelReadClient } from "./connectors/cpanel-read";
import { isAddableInstallation } from "./connectors/o2switch-discovery";
import { readO2switchVersions } from "./connectors/o2switch-versions";
import { collectWordPressFiles } from "./connectors/wordpress-files";
import { get, list } from "./db";
import { withHostingCredentials } from "./hosting-connections";
import { hostingInstallation, projectHostingInstallationsByProject } from "./hosting-discovery";
import { claimHostingObservation, hostingStorage, readCatalogReports } from "./hosting-storage";
import { wordpressInventoryIsFresh } from "./observation-freshness";
import { readProjectRouting, readProjectRoutings } from "./production-routing";
import { productionTargetHeld } from "./production-observation";
import type { HostingInstallationView, Project, SiteInventory } from "./types";
import { mapConcurrent } from "./updates/planning";

const keyPrefix = "production:versions:o2switch:1:";
const lifetime = 60 * 60_000;
const reportVersion = 2;

function isProductionApplication(site: HostingInstallationView): site is HostingInstallationView & { project: NonNullable<HostingInstallationView["project"]> } {
  return site.project?.lifecycle === "active" && isAddableInstallation(site.kind) &&
    site.suggestedEnvironment === "production" && !site.ignored &&
    !site.missingSince && !site.inspectionError;
}

export async function collectO2switchProductionVersions(projectId?: string) {
  const projects = (await list<Project>("projects", "live"))
    .filter(project => project.lifecycle === "active" && (!projectId || project.id === projectId));
  const [byProject, routing] = await Promise.all([
    projectHostingInstallationsByProject(new Set(projects.map(project => project.id)), projects, false),
    readProjectRoutings(projects),
  ]);
  const sites = projects.flatMap(project => (byProject.get(project.id) ?? []).filter(isProductionApplication).filter(site =>
    !productionTargetHeld({ routing: routing.get(project.id) }, "o2switch", site.id)));
  const result = await mapConcurrent(sites, 3, async site => {
    if (!isProductionApplication(site)) return "deferred";
    try {
      const key = keyPrefix + site.id;
      const release = await claimHostingObservation(key);
      if (!release) return "deferred";
      try {
        const fresh = await readCatalogReports<{ version: number; projectId: string; documentRoot: string; application: { version: string } | null }>([key], new Date().toISOString());
        const previous = fresh.get(key);
        if (previous?.version === reportVersion && previous.projectId === site.project.id && previous.documentRoot === site.documentRoot &&
          (previous.application?.version ?? null) === site.version) return "deferred";
        const checkedAt = new Date().toISOString();
        const collection = await withHostingCredentials(site.connectionId, async credentials => {
          const client = cpanelReadClient(credentials);
          if (site.kind === "wordpress") {
            return { wordpress: await collectWordPressFiles(client, site.documentRoot, null) };
          }
          return await readO2switchVersions(client, site.documentRoot, site.kind === "dolibarr");
        });

        const current = await hostingInstallation(site.id);
        if (!isProductionApplication(current) || current.connectionId !== site.connectionId ||
          current.documentRoot !== site.documentRoot || current.project.id !== site.project.id ||
          current.kind !== site.kind || current.version !== site.version) return "deferred";
        const project = await get<Project>("projects", current.project.id, "live");
        const currentRouting = project && await readProjectRouting(project.id, project.url);
        if (project?.lifecycle !== "active" || productionTargetHeld({ routing: currentRouting }, "o2switch", site.id)) return "deferred";

        const application = site.version && site.observedAt
          ? { kind: site.kind, version: site.version, observedAt: site.observedAt }
          : null;
        const versions = "wordpress" in collection
          ? wordpressVersions(collection.wordpress, current)
          : { application, ...collection };
        const report = {
          version: reportVersion, installationId: site.id, projectId: project.id, documentRoot: site.documentRoot,
          checkedAt, ...versions,
        };
        await (await hostingStorage()).prepare(`INSERT INTO wordpress_catalog(cache_key,data,expires_at) VALUES(?,?,?)
          ON CONFLICT(cache_key) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at
          WHERE wordpress_catalog.expires_at<excluded.expires_at`).run(
          key, JSON.stringify(report), new Date(Date.parse(checkedAt) + lifetime).toISOString(),
        );
        return versions.issues.length || (!report.application && !versions.evidence.length) ? "limited" : "checked";
      } finally {
        await release();
      }
    } catch {
      return "failed";
    }
  });
  return {
    checked: result.filter(status => status === "checked" || status === "limited").length,
    known: 0,
    failed: result.filter(status => status === "failed").length,
    deferred: result.filter(status => status === "deferred").length,
    limited: result.filter(status => status === "limited").length,
  };
}

function wordpressVersions(files: SiteInventory, site: HostingInstallationView) {
  const issues = [...files.warnings];
  const existing = site.inventory;
  const runtime = existing?.source === "wordpress-observer" && existing.collectionMode !== "early" &&
    wordpressInventoryIsFresh(site) && files.wordpress?.version &&
    existing.wordpress?.version === files.wordpress.version ? {
      source: existing.source, observedAt: existing.observedAt,
      php: existing.php?.version ?? null, database: existing.database?.version ?? null,
    } : null;
  const summarize = (components: SiteInventory["plugins"]) =>
    components.map(({ file, name, version }) => ({ file, name, version }));
  const plugins = summarize(files.plugins), themes = summarize(files.themes);
  for (const component of [...plugins, ...themes]) {
    if (!component.version) issues.push(`${component.file} : version non déclarée.`);
  }
  if (!runtime?.php) issues.push("Version exacte de PHP web indisponible.");
  if (!runtime?.database) issues.push("Version du moteur de la base utilisée par WordPress indisponible.");
  return {
    application: files.wordpress && { kind: "wordpress", version: files.wordpress.version, observedAt: files.observedAt },
    wordpress: { source: "cpanel-files", observedAt: files.observedAt, plugins, themes, runtime },
    evidence: [],
    issues,
  };
}
