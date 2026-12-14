import { useState } from "react";
import type { ProjectObservationDetail } from "@/lib/types";
import { automaticControlFresh, controlMatches } from "@/lib/automatic-control-state";
import type { UpdateState } from "@/lib/updates/types";
import { productionVersions } from "@/lib/production-observation";
import { projectCollection } from "@/lib/project-collection";
import { formatDate } from "./ui";
import type { SecurityCoverageDetails } from "@/lib/automatic-control-state";

type Locked = NonNullable<SecurityCoverageDetails["lockVersions"]>;

function LockList({ items, title, source }: { items: Locked; title: string; source: string }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{title}</summary><p>{source}</p>
    {open && <ul>{items.map(item => <li key={item.name + "@" + item.version}>{item.name} <strong>{item.version}</strong></li>)}</ul>}
  </details>;
}

function BundleVersions({ coverage, site, shared }: { shared?: boolean; coverage: SecurityCoverageDetails; site: NonNullable<SecurityCoverageDetails["viteSite"] | SecurityCoverageDetails["craSite"]> }) {
  const observed = site.components;
  const lock = coverage.lockVersions ?? coverage.inventory?.filter(item => item.origin === "package-lock.json" || item.origin === "npm-shrinkwrap.json") ?? [];
  const key = (item: { name: string; version: string }) => item.name + "@" + item.version;
  const lockedKeys = new Set(lock.map(key));
  const observedKeys = new Set(observed.map(key));
  const lockOnly = lock.filter(item => !observedKeys.has(key(item)));
  const label = (name: string) => ({ vite: "Vite", react: "React", "react-dom": "React DOM", tailwindcss: "Tailwind CSS" }[name] ?? name);
  const groups = [
    { title: "Build de production", items: observed.filter(item => item.origin === "build") },
    { title: "Fichiers servis au navigateur", items: observed.filter(item => item.origin !== "build") },
  ];
  return <div>
    <p>{site.host} · {site.files.length} fichiers vérifiés</p>
    {"unverified" in site && <p>Build de production · <code>react-scripts build</code></p>}
    {groups.filter(group => group.items.length > 0).map(group => <div key={group.title}>
      <p><strong>{group.title}</strong></p>
      <ul>{group.items.map(item => <li key={key(item)}>
        {label(item.name)} <strong>{item.version}</strong>
        {item.origin === "css" ? " · Générateur du CSS servi" : item.origin === "build" ? " · Journal du build actif" : ""}
        {item.asset && <> · <code>{item.asset}</code></>}
        {"proof" in item && item.proof === "lock-and-map" ? " · Carte de sources et archive du verrou recoupées" :
          lockedKeys.has(key(item)) && " · Version également présente dans le verrou"}
        {item.advisories === null ? " · Avis OSV indisponibles" : " · " + item.advisories + " avis OSV"}
      </li>)}</ul>
    </div>)}
    {!!lock.length && <LockList items={lockOnly} title={`Verrou du déploiement${shared ? " partagé" : ""} · ${coverage.packages ?? lock.length} paquets analysés`}
      source={coverage.source === "vercel" ? "Verrou des sources du déploiement Vercel" : "Versions relevées dans le verrou Git au commit déployé"} />}
    {"unverified" in site && site.unverified.length > 0 && <details>
      <summary>Modules mappés de version à confirmer</summary><p>{site.unverified.join(", ")}</p>
    </details>}
    {site.limitations.map(item => <p key={item}>{item}</p>)}
  </div>;
}

function NextVersions({ site, lock, packages, shared }: { site: NonNullable<SecurityCoverageDetails["nextSite"]>; lock: NonNullable<SecurityCoverageDetails["lockVersions"]>; packages?: number; shared?: boolean }) {
  const name = (pkg: string) => pkg === "next" ? "Next.js" : pkg === "react" ? "React" : pkg === "react-dom" ? "React DOM" : "TypeScript";
  const { configured, build, runtime } = site.node;
  const sameVersion = (a: { name: string; version: string }, b: { name: string; version: string }) => a.name === b.name && a.version === b.version;
  const lockOnly = lock.filter(item => !site.components.some(component => sameVersion(component, item)));
  return <div>
    <p>{site.host}{site.path} · Versions confirmées</p>
    <ul>{site.components.map(item => <li key={item.name + "@" + item.version}>
      {name(item.name)} <strong>{item.version}</strong> · {item.origin === "build" ? "Journal du build actif" : "JavaScript servi"}
      {lock.some(pkg => sameVersion(pkg, item)) && (shared ? " · Verrou Git partagé" : " · Verrou Git")}
      {item.advisories === null ? " · Avis OSV indisponibles" : " · " + item.advisories + " avis OSV"}
    </li>)}</ul>
    {configured && <p>Node.js · Branche configurée sur le déploiement <strong>{configured}</strong></p>}
    {build && <p>Node.js · Branche sélectionnée au build <strong>{build}</strong></p>}
    {runtime ? <p>Node.js · Version mesurée <strong>{runtime.version}</strong> · {runtime.region} · {formatDate(runtime.checkedAt)}
      {runtime.securityUpdate && runtime.latestVersion && <> · Mise à jour de sécurité disponible (branche {runtime.latestVersion})</>}
    </p> : <p>Node.js · Version exacte en exécution non confirmée</p>}
    {packages !== undefined && <LockList items={lockOnly} title={`Verrou du commit${shared ? " partagé" : ""} · ${packages} paquets analysés`}
      source="Composants résolus dans le verrou Git au commit déployé." />}
    {site.trace && <details><summary>Traces du build Next.js · {site.trace.routes.length} routes</summary>
      {site.trace.routes.map(route => <LockList key={route.route} items={route.packages}
        title={`${route.route} · ${route.packages.length} couples paquet/version`}
        source={`Fichiers référencés par Next.js au build et versions recoupées avec le verrou. Empreintes sans correspondance dans le verrou · ${route.unmatched}.`} />)}
    </details>}
    {site.limitations.map(item => <p key={item}>{item}</p>)}
  </div>;
}

export function ProjectVersions({ detail, updates }: { detail: ProjectObservationDetail; updates?: UpdateState | null }) {
  const services = productionVersions(detail);
  const collection = projectCollection(detail, updates);
  const reports = new Map(updates?.automaticControls?.map(report => [report.targetId, report]));
  const inventories = new Map((updates?.targets || []).flatMap(target => {
    const report = reports.get(target.id);
    const coverage = report?.securityCoverage;
    if (!report || (!coverage?.inventory?.length && !coverage?.lockVersions?.length && !coverage?.functionPackages?.length && !coverage?.staticSite && !coverage?.astroSite && !coverage?.nextSite && !coverage?.viteSite && !coverage?.craSite) || !automaticControlFresh(report) || !controlMatches(report, target, detail)) return [];
    const id = target.provider === "o2switch" ? `o2switch:${target.remoteId}` : target.id;
    return [[id, { checkedAt: report.checkedAt, coverage, shared: report.sourceQualification?.sharedLock }] as const];
  }));
  if (!services.length) return null;
  return <details className="panel project-section">
    <summary>Versions relevées · Collecte technique {collection.collected}/{collection.total}</summary>
    {!!collection.held && <p>{collection.held} destination(s) hors production, exclue(s) du décompte.</p>}
    {collection.gaps.map(gap => <p key={gap}>{gap}</p>)}
    <div className="project-hosting-list">{services.map(service => {
      const report = inventories.get(service.id);
      const inventory = report?.coverage;
      const astro = inventory?.astroSite;
      const bundle = inventory?.viteSite ?? inventory?.craSite;
      const output = inventory?.staticSite || astro || inventory?.nextSite || bundle;
      return <section key={service.id} className="project-hosting-item">
      <div>
        <strong>{service.name}</strong> · {service.provider}
        {service.at && <small> · Relevé du {formatDate(service.at)}</small>}
      </div>
      {inventory?.nextSite && <NextVersions site={inventory.nextSite} lock={inventory.lockVersions ?? []} packages={inventory.packages} shared={report?.shared} />}
      {inventory && bundle && <BundleVersions coverage={inventory} site={bundle} shared={report?.shared} />}
      {astro && <div>
        <p>{astro.host} · {astro.pages === 1 ? "1 page vérifiée" : astro.pages + " pages vérifiées"} · {astro.languages.join(", ")}</p>
        <ul>{astro.components.map(pkg => <li key={pkg.name + "@" + pkg.version}>
          {pkg.name === "astro" ? "Astro" : pkg.name === "tailwindcss" ? "Tailwind CSS" : pkg.name} <strong>{pkg.version}</strong> · {pkg.origin} · {pkg.advisories} avis de sécurité sur l’outil de construction
        </li>)}</ul>
        <p>Feuilles de style locales · {astro.stylesheets}. Fichiers JavaScript locaux · {astro.scripts}.</p>
        <p>Aucune fonction serveur Vercel sur ce déploiement.</p>
        {astro.resources.map(resource => <p key={resource}>{resource}</p>)}
      </div>}
      {inventory?.staticSite && <div>
        <p>Langages servis · {inventory.staticSite.languages.join(", ")}</p>
        {inventory.staticSite.verifiedFiles && <details>
          <summary>{inventory.staticSite.verifiedFiles.length} fichiers HTML, CSS et JavaScript vérifiés sur le domaine</summary>
          <p>Références locales vérifiées · {inventory.staticSite.localReferences}. Références externes examinées hors polices Google · {inventory.staticSite.externalReferences}.</p>
          <ul>{inventory.staticSite.verifiedFiles.map(f => <li key={f.path}>{f.path} · {f.bytes} octets · <code title={f.sha256}>SHA-256 {f.sha256.slice(0,12)}</code></li>)}</ul>
        </details>}
        <p>Aucune fonction serveur Vercel sur ce déploiement.</p>
        <p>{inventory.staticSite.packageStatus}</p>
        {inventory.staticSite.resourceWarnings.map(warning => <p key={warning}>{warning}</p>)}
      </div>}
      {service.components.length && !output ? <ul>
        {service.components.map(component => <li key={JSON.stringify(component)}>
          {component.name} <strong>{component.version ?? "Version non confirmée"}</strong> · {component.source}
        </li>)}
      </ul> : !output && <p>Aucune version d’exécution confirmée.</p>}
      {inventory?.workspaceLock && <LockList items={inventory.workspaceLock.packages}
        title={`Verrou du workspace ${inventory.workspaceLock.root} · ${inventory.workspaceLock.packages.length} couples paquet/version`}
        source={`Dépendances directes, facultatives, paires et transitives résolues dans le verrou du commit, hors dépendances de développement. ${inventory.workspaceLock.direct.length} directes.`} />}
      {inventory?.functionAudit && <p>OSV · {inventory.functionAudit.versions} versions publiques du livrable analysées.
        {" "}{inventory.functionAudit.sharedOnly} signalement(s) du verrou partagé portent sur des versions absentes de cet inventaire.</p>}
      {inventory?.functionPackages?.map(fn => <div key={fn.route}><LockList items={fn.packages}
        title={`Fonction /${fn.route} · ${fn.packages.length} couples paquet/version`}
        source={`Manifestes npm du livrable publié sur Vercel · ${fn.runtime}.`} />
        {fn.javascript && <details><summary>JavaScript de la fonction · {fn.javascript.files} fichiers</summary>
          <p>{fn.javascript.identical} fichiers identiques aux dépendances installées, {fn.javascript.mapped} reliés aux sources par une carte vérifiée, {fn.javascript.unidentified} sans origine confirmée.</p>
          {!!fn.javascript.reproduced?.length && <ul>{fn.javascript.reproduced.map(file => <li key={file.path}>
            {file.path} · {file.modules} modules de {file.name}@{file.version}, distribution reproduite à l’identique après normalisation des fins de ligne.</li>)}</ul>}
          {!!fn.javascript.bundled.length && <LockList items={fn.javascript.bundled} title="Paquets identifiés dans les cartes de sources" source="Contenu des sources recoupé avec le build et son verrou npm." />}
          {!!fn.javascript.opaque.length && <><p>Fichiers susceptibles de regrouper plusieurs modules sans carte vérifiée</p><ul>{fn.javascript.opaque.map(path => <li key={path}>{path}</li>)}</ul></>}
        </details>}
      </div>)}
      {!bundle && !inventory?.nextSite && !!inventory?.lockVersions?.length && <LockList items={inventory.lockVersions}
        title={`Verrou du commit${report?.shared ? " partagé" : ""} · ${inventory.packages ?? inventory.lockVersions.length} paquets analysés`}
        source="Versions relevées dans le verrou Git au commit déployé." />}
      {inventory?.vercelBuild && !!inventory.inventory?.length && <LockList items={inventory.inventory}
        title={`Build Vercel · ${inventory.inventory.length} couples paquet/version`}
        source={`${inventory.vercelBuild.instances} installations avec ${inventory.vercelBuild.manager} et Node ${inventory.vercelBuild.node}. Le contenu livré peut différer.`} />}
      {inventory?.reproducedLock && <p>Verrou npm reproduit à l’identique · {inventory.reproducedLock.entries} entrées · <code title={inventory.reproducedLock.digest}>SHA-256 {inventory.reproducedLock.digest.slice(0,12)}</code>. Les paquets physiquement installés lors du build initial restent à confirmer.</p>}
      {!bundle && !inventory?.vercelBuild && !!inventory?.inventory?.length && <details><summary>{inventory.inventory.length} dépendance(s) identifiée(s)</summary>
        {report?.checkedAt && <small>Analysées le {formatDate(report.checkedAt)}</small>}
        <ul>{inventory.inventory.map(component => <li key={JSON.stringify(component)}>{component.name} <strong>{component.version}</strong> · {component.origin}</li>)}</ul>
      </details>}
    </section>;
    })}</div>
  </details>;
}
