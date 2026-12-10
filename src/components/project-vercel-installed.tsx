import { formatDate } from "./ui";
import { type InstalledReport } from "@/lib/vercel-installed-packages";

export function ProjectVercelInstalled({ report }: { report: InstalledReport | null }) {
  const manifest = report?.manifest;
  const manager = manifest?.schema === "vigie-build-installed-v2" ? manifest.manager + " " + manifest.managerVersion
    : manifest ? "npm " + manifest.npmVersion : "";
  return <section className="panel project-section" aria-label="Paquets installés sur Vercel" data-service="vercel-installed-packages">
    <div className="panel-heading"><h3>Paquets installés sur Vercel</h3></div>
    {!manifest ? <p>Inventaire du déploiement actif non confirmé.</p> : <>
      <p><strong>{manifest.packages.length} couples nom/version vérifiés</strong> · {manifest.installedCount} paquets installés pendant le build</p>
      <p>Node.js du build {manifest.nodeVersion} · {manager}</p>
      <small>Relevé vérifié le {formatDate(report.checkedAt)}</small>
      <details className="health-details">
        <summary>Voir les versions installées</summary>
        <ul>{manifest.packages.map(pkg => <li key={pkg.name + "@" + pkg.version}>
          {pkg.name} {pkg.version}{pkg.instances > 1 && ` · ${pkg.instances} installations`}
        </li>)}</ul>
      </details>
    </>}
  </section>;
}
