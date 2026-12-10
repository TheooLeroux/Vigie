import type { Ref } from "react";
import { Box, CircleAlert, CircleHelp, FileCode, ShieldAlert, ShieldCheck } from "lucide-react";
import { projectRemediation, type RemediationReason } from "@/lib/project-remediation";
import { coverageLabels, projectSecurity, type ProjectVulnerability, type ServiceCoverage } from "@/lib/project-security";
import type { ProjectHealth } from "@/lib/project-health";
import type { ProjectDetail } from "@/lib/types";
import type { UpdateState } from "@/lib/updates/types";
import { DatabaseOverviewBlock } from "./project-databases";

const severityLabels = { critical: "Critique", high: "Élevée", moderate: "Modérée", low: "Faible", unknown: "Non classée" };
const usageLabels = { runtime: "Dépendance de production", build: "Développement / construction", unknown: "Usage à qualifier" };
const date = (value: string) => new Date(value).toLocaleString("fr-FR", { timeZone: "Europe/Paris" });

type ExplainRemediation = (item: ProjectVulnerability) => RemediationReason | undefined;

function sourceDescription(evidence: NonNullable<ServiceCoverage["evidence"]>) {
  switch (evidence.source) {
    case "vercel": return evidence.npmAudit ? "audit npm du build Vercel" : "fichiers du déploiement Vercel";
    case "railway": return {
      runtime: "dépendances du conteneur Railway actif",
      build: "inventaire des paquets installés pendant le build Railway",
      "release-lock": "verrou conservé lors de la publication Vigie",
    }[evidence.railwayNpm ?? "runtime"];
    case "hosting": return "fichiers de l’hébergement";
    default: return "sources GitHub";
  }
}

function FindingRows({ rows }: { rows: { item: ProjectVulnerability; reason?: RemediationReason }[] }) {
  return <ul className="security-findings">
    {rows.map(({ item, reason }) => <li key={item.key}>
      <details className="security-finding">
        <summary>
          <span className={`security-severity ${item.severity}`}>{severityLabels[item.severity]}</span>
          <span className="security-finding-content">
            <strong>
              {item.title || `${item.kind === "vulnerability" ? "Vulnérabilité signalée" : "Signalement à confirmer"} dans ${item.package}`}
              {reason && !reason.manual && <span className="security-finding-reason" title="Voir pourquoi la faille persiste">
                <CircleAlert size={13} aria-hidden="true" />
                <span className="sr-only"> · Motif disponible</span>
              </span>}
            </strong>
            <span>
              <span className="security-version">{item.version}</span>
              {reason?.manual && <span className="security-finding-reason">
                <CircleAlert size={13} aria-hidden="true" /> {reason.label}
              </span>}
            </span>
          </span>
          <span className="security-finding-reference">{item.id}</span>
        </summary>
        <div className="security-finding-body">
          {reason && <div><p><strong>{reason.label}</strong></p>{reason.detail && <p>{reason.detail}</p>}</div>}
          {item.explanation && item.explanation !== reason?.detail && <p>{item.explanation}</p>}
          <p><strong>Correction :</strong> {item.fixedVersions?.length ? <>version(s) correctrice(s) indiquée(s) dans le rapport : {item.fixedVersions.join(", ")}.</> : "aucune version correctrice indiquée dans ce rapport."}</p>
          <small>{usageLabels[item.usage]} · Signalement relevé le {date(item.checkedAt)}</small>
          {!!item.scanners?.length && <small>{item.scanners.map(scan => `${scan.tool}${scan.tool === "Trivy" ? item.railpackImage ? " · image Railpack" : item.minimalStaticImage ? " · image statique" : "" : ""} · ${date(scan.checkedAt)}`).join(" / ")}</small>}
          <small>Références : {item.aliases.join(" · ") || item.id}</small>
          {item.url && /^https?:\/\//i.test(item.url) && <a href={item.url} target="_blank" rel="noreferrer">Consulter le signalement ↗</a>}
        </div>
      </details>
    </li>)}
  </ul>;
}

function Findings({ items, explain, services = [], databases, loading = false }: {
  items: ProjectVulnerability[];
  explain?: ExplainRemediation;
  services?: ServiceCoverage[];
  databases?: ProjectDetail["databaseBlocks"];
  loading?: boolean;
}) {
  const blocks = new Map<string, ProjectVulnerability[]>();
  for (const item of items) {
    const entries = blocks.get(item.targetId) || [];
    entries.push(item);
    blocks.set(item.targetId, entries);
  }
  return <div className={explain ? "security-findings-group security-current-findings" : "security-findings-group"}>{[...blocks].map(([targetId, entries]) => {
    const packages = new Map<string, ProjectVulnerability[]>();
    for (const item of entries) {
      const findings = packages.get(item.package) || [];
      findings.push(item);
      packages.set(item.package, findings);
    }
    return <details className="security-findings-block" open key={targetId}>
      <summary className="security-group-heading">{explain && <Box className="project-block-icon" size={16} aria-hidden="true" />}<span className="security-group-name">Bloc : <strong>{entries[0].service}</strong></span><small>{entries.length} signalement{entries.length > 1 ? "s" : ""}</small></summary>
      {[...packages].map(([name, findings]) => {
        const severity = findings[0].severity; // Les signalements sont déjà triés par gravité.
        const rows = findings.map(item => ({ item, reason: explain?.(item) }));
        const needsManualAction = rows.some(({ reason }) => reason?.manual);
        return <details className="security-findings-package" key={name}>
          <summary className="security-group-heading">
            <strong className="security-group-name">{name}</strong>
            <span className="security-package-meta">
              {needsManualAction && <span className="badge warning">Intervention manuelle requise</span>}
              <span className={`security-severity ${severity}`}><span className="sr-only">Gravité maximale : </span>{severityLabels[severity]}</span>
              <small>{findings.length} signalement{findings.length > 1 ? "s" : ""}</small>
            </span>
          </summary>
          <FindingRows rows={rows} />
        </details>;
      })}
    </details>;
  })}
    {services.filter(service => !blocks.has(service.id)).map(service =>
      <details className="security-findings-block" key={service.id}>
        <summary className="security-group-heading security-block-status">
          <Box className="project-block-icon" size={16} aria-hidden="true" />
          <span className="security-group-name">Bloc : <strong>{service.name}</strong></span>
          <span className={`badge ${service.status === "covered" ? "sage" : "neutral"}`}>
            {loading ? "Chargement du contrôle" : service.statusLabel ?? (service.status === "covered" ? "Aucune faille connue" : coverageLabels[service.status])}
          </span>
        </summary>
        <div className="security-block-coverage">
          <p>{service.scope}</p>
          {!loading && <p>{service.reason}</p>}
        </div>
      </details>
    )}
    {databases?.map(block => <DatabaseOverviewBlock key={block.id} block={block} />)}
  </div>;
}

export function ProjectSecurityPanel({ detail, updates, health, unavailable = false, updateActionRef }: { detail: ProjectDetail; updates?: UpdateState | null; health: ProjectHealth; unavailable?: boolean; updateActionRef?: Ref<HTMLDivElement> }) {
  const security = projectSecurity(detail, updates, health);
  const explain = projectRemediation(detail, updates);
  const historical = security.lastKnown;
  const hasAlerts = security.count > 0 || security.signals.length > 0 || security.alerts.length > 0 || security.buildAudits.some(({ audit }) => audit.counts.total);
  const waitingForPublication = security.status === "pending" && security.services.some(service => service.waitingForPublication);
  const loading = updates === undefined;
  const staticSites = security.services.flatMap(service => {
    const evidence = service.evidence;
    return (service.status === "covered" || service.status === "partial") && evidence?.staticSite ? [{ service, evidence, site: evidence.staticSite }] : [];
  });
  const staticOnly = staticSites.length > 0 && staticSites.length === security.totalServices && !detail.unavailableProviders?.length;
  const secondarySummary = [security.signals.length > 0 ? `${security.signals.length} signalement(s) à confirmer` : "", security.alerts.length > 0 ? `${security.alerts.length} autre(s) alerte(s)` : ""].filter(Boolean).join(" · ");
  const Icon = hasAlerts ? ShieldAlert : staticOnly ? FileCode : security.known ? ShieldCheck : CircleHelp;
  const title = security.count > 0 ? `${security.count} faille${security.count > 1 ? "s" : ""} connue${security.count > 1 ? "s" : ""}` : hasAlerts ? "Alertes de sécurité" :
    staticOnly ? staticSites.length === 1 ? "Site HTML statique" : "Sites HTML statiques" :
    security.status === "error" && !loading ? "Contrôle de sécurité indisponible" : security.known ?
      security.services.length === 1 && security.services[0].statusLabel ? "Sources vérifiées" : "Aucune vulnérabilité connue" :
    waitingForPublication ? "Contrôle en attente de publication" : security.partial ? "Résultats partiels" : "Sécurité à vérifier";
  return <article className={`project-health-card project-security-card ${hasAlerts ? "danger" : "neutral"}`}>
    <div className="security-panel-heading"><div className="project-health-title"><Icon size={20} aria-hidden="true" /><div><span>Sécurité</span><h2>{title}</h2></div></div>
      <div className="security-panel-actions">
        {staticOnly ? <span className="badge sage">Fichiers servis vérifiés</span> : <>
          <div className="security-coverage-summary"><span className={`badge ${security.known ? "sage" : "neutral"}`}>{loading ? "Chargement des contrôles" : security.label}</span><small>{security.coveredServices}/{security.totalServices} service(s) au périmètre couvert</small></div>
          {updateActionRef && <div className="security-update-action" ref={updateActionRef} />}
        </>}
      </div>
    </div>
    {security.count > 0 && <div className="security-severities" aria-label="Répartition par gravité">{Object.entries(security.severityCounts).filter(([, count]) => count > 0).map(([severity, count]) => <span className={`security-severity ${severity}`} key={severity}>{count} {severityLabels[severity as keyof typeof severityLabels].toLowerCase()}{count > 1 ? "s" : ""}</span>)}</div>}
    {security.buildAudits.map(({ name, audit }) => <p key={audit.lockDigest + name} className="security-coverage-note">
      <strong>{audit.counts.total} alerte{audit.counts.total > 1 ? "s" : ""} npm à la publication</strong> · {name} · {date(audit.checkedAt)}.
      {audit.counts.total > 0 && ` ${audit.counts.critical} critique(s) et ${audit.counts.high} élevée(s).`}
    </p>)}
    {!!detail.unavailableProviders?.length && <p className="security-coverage-note">Relevés indisponibles pour {detail.unavailableProviders.map(provider => ({ vercel: "Vercel", railway: "Railway", o2switch: "o2switch" }[provider])).join(", ")}.</p>}
    {!security.known && !staticOnly && <p className="security-coverage-note">Couverture partielle ou indisponible : les composants non analysés restent à vérifier.</p>}
    {staticSites.map(({ service, evidence, site }) => <section key={service.id} className="security-static-site" aria-label={`Fichiers HTML vérifiés · ${service.name}`}>
      <div className="security-static-heading">
        {(!staticOnly || staticSites.length > 1 || hasAlerts) && <h3>Site HTML statique · {service.name}</h3>}
        <small>{evidence.files ? `${evidence.files} fichier${evidence.files > 1 ? "s" : ""} vérifié${evidence.files > 1 ? "s" : ""}` : null}
          {evidence.files && service.checkedAt ? " · " : null}
          {service.checkedAt && <time dateTime={service.checkedAt}>Contrôlé le {date(service.checkedAt)}</time>}
        </small>
      </div>
      <dl>
        <div><dt>Langages servis</dt><dd>{site.languages.join(" · ")}</dd></div>
        <div><dt>Dépendances et avis</dt><dd>
          {site.resourceWarnings.length === 0 && evidence.packages === 0 ? "Aucune dépendance versionnée détectée dans les fichiers vérifiés." : site.packageStatus}
          {!!evidence.inventory?.length && <ul>{evidence.inventory.map(item => <li key={`${item.name}@${item.version}`}>{item.name} {item.version}</li>)}</ul>}
        </dd></div>
      </dl>
      {!!site.resourceWarnings.length && <ul className="security-coverage-note">{site.resourceWarnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      <p className="security-coverage-note">Le code personnalisé et les scripts chargés dynamiquement restent à vérifier.</p>
    </section>)}
    {(security.services.length > 0 || security.vulnerabilities.length > 0 || !!detail.databaseBlocks?.length) &&
      <Findings items={security.vulnerabilities} explain={explain} services={security.services} databases={detail.databaseBlocks} loading={loading && !unavailable} />}
    {historical && <div className="security-history"><p><strong>{historical.count} vulnérabilité(s)</strong> relevée(s) lors des derniers contrôles enregistrés.</p><small>Contrôles du {date(historical.checkedAt)}{historical.latestCheckedAt !== historical.checkedAt ? ` au ${date(historical.latestCheckedAt)}` : ""} · {historical.analyzedServices}/{historical.totalServices} service(s) analysé(s){historical.partial ? " · périmètre partiel" : ""}.</small><p>Ces résultats restent consultables, mais ne confirment pas l’état actuel.</p><details className="health-details"><summary>Voir le dernier rapport enregistré</summary>{historical.vulnerabilities.length > 0 ? <Findings items={historical.vulnerabilities} /> : <p>Aucune vulnérabilité n’avait été signalée dans le périmètre de ces contrôles.</p>}{historical.signals.length > 0 && <><h3>Signalements à confirmer dans ce rapport</h3><Findings items={historical.signals} /></>}</details></div>}
    {(security.signals.length > 0 || security.alerts.length > 0) && <details className="health-details security-secondary">
      <summary>{secondarySummary} · hors compteur de vulnérabilités</summary>
      {security.signals.length > 0 && <><h3>Signalements à confirmer</h3><Findings items={security.signals} /></>}
      {security.alerts.length > 0 && <><h3>Support et autres alertes</h3><ul>{security.alerts.map(item => <li key={item}>{item}</li>)}</ul></>}
    </details>}
    <details className="health-details security-secondary">
      <summary>Couverture et actions par service</summary>
      {!security.services.length && <p>Aucun service rattaché ne fournit de périmètre analysable. Relier le projet à son hébergement et identifier ses sources ou son inventaire.</p>}
      <div className="security-service-list">{security.services.map(service => <section className="security-service" key={service.id}>
        <div><strong>{service.name}</strong><span className={`badge ${service.status === "covered" ? "sage" : "neutral"}`}>{service.statusLabel ?? coverageLabels[service.status]}</span></div>
        <p>{service.scope}{service.packages !== undefined ? ` · ${service.packages} composant(s) identifié(s)` : ""}</p>
        <p>{service.reason}</p>
        {service.evidence?.source && <small>Lecture : {sourceDescription(service.evidence)}{service.evidence.files !== undefined ? ` · ${service.evidence.files} fichier(s)` : ""}{service.evidence.deploymentId ? ` · ${service.evidence.deploymentId}` : ""}</small>}
        {!!service.evidence?.inventory?.length && <details><summary>Composants identifiés ({service.evidence.inventory.length})</summary><ul>{service.evidence.inventory.map(item => <li key={`${item.name}@${item.version}:${item.origin}`}>{item.name} {item.version} · {item.origin}</li>)}</ul></details>}
        {!!service.evidence?.filesRead?.length && <details><summary>Fichiers consultés ({service.evidence.filesRead.length})</summary><ul>{service.evidence.filesRead.map(path => <li key={path}>{path}</li>)}</ul></details>}
        {service.limitations.length > 0 && <ul>{service.limitations.map(item => <li key={item}>{item}</li>)}</ul>}
        {service.action && <p><strong>À faire :</strong> {service.action}</p>}
        {service.repository && <small>Source : {service.repository}{service.commit ? ` · commit ${service.commit.slice(0, 12)}` : ""}</small>}
        {service.checkedAt && <small>Dernier rapport enregistré : {date(service.checkedAt)}. {!["covered", "partial"].includes(service.status) ? "Ce rapport ne valide pas l’état actuel." : ""}</small>}
        {service.railpackImageCheckedAt && <small>Trivy · {service.minimalStaticImage ? "Image statique déployée" : "Paquets de l’image Railpack"} contrôlés le {date(service.railpackImageCheckedAt)}.</small>}
      </section>)}</div>
      <p>Le périmètre couvert concerne les composants identifiés ci-dessus. Le code métier, les secrets, la configuration et les couches d’hébergement non inventoriées demandent des contrôles complémentaires.</p>
      <p>Le compteur compte chaque vulnérabilité une seule fois par projet, même si plusieurs blocs sont concernés. Ses références CVE et GHSA sont regroupées. Une dépendance vulnérable ne prouve pas que le site a été compromis.</p>
      <p>Contrôle automatique toutes les heures et après détection d’un nouveau déploiement. Les erreurs techniques sont réessayées après cinq minutes.</p>
      {security.checkedAt && <p>Tous les services sont couverts ; le plus ancien contrôle date du {date(security.checkedAt)}.</p>}
      {unavailable && <p>Contrôle à actualiser ou indisponible. Les informations déjà connues restent affichées.</p>}
    </details>
  </article>;
}
