"use client";

import { ChevronDown, CircleCheck, Folder, RefreshCw, ScanLine, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { displayAdvisoryTitle } from "@/lib/advisory-title";
import { severityOrder } from "@/lib/vulnerability-references";
import { createRefreshQueue } from "@/lib/project-realtime";
import { currentWatch, filterSecurityWatch, severityLabels, type SecurityWatch, type SecurityWatchSnapshot, type WatchItem } from "@/lib/security-watch";
import { useProjectRealtime } from "./project-realtime";
import { formatDate, OutLink } from "./ui";
import "./security-watch.css";
import { FleetObservations } from "./fleet-observations";

const visibleFindings = 6;
export const securityWatchCacheKey = "vigie.security-watch.v1";
type WatchSnapshot = SecurityWatchSnapshot & { sessionId: string; version: 2 };

function readWatchSnapshot(sessionId: string): WatchSnapshot | null {
  try {
    const snapshot = JSON.parse(sessionStorage.getItem(securityWatchCacheKey) || "null") as WatchSnapshot | null;
    if (snapshot?.version === 2 && snapshot.sessionId === sessionId && Number.isFinite(Date.parse(snapshot.savedAt)) &&
      Array.isArray(snapshot.watch?.detected) && Array.isArray(snapshot.watch?.recent)) return snapshot;
    sessionStorage.removeItem(securityWatchCacheKey);
  } catch { /* Storage may be disabled. */ }
  return null;
}

function AffectedProjects({ locations, fixed = false, onProject }: { locations: WatchItem["affected"]; fixed?: boolean; onProject: (id: string) => void }) {
  return <div className={`watch-affected ${fixed ? "watch-fixed" : "watch-active"}`}>
    <strong>{fixed ? "Réglée sur" : "Active sur"} · {locations.length}</strong>
    <ul>{locations.map(({ project, targetId, service, resolvedAt }) => <li key={JSON.stringify([project.id, targetId])}>
      <a href={`/?project=${encodeURIComponent(project.id)}`} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onProject(project.id);
      }}>{project.name}{service && service !== project.name ? ` · ${service}` : ""}</a>
      {resolvedAt && <time dateTime={resolvedAt}> · {formatDate(resolvedAt, true)}</time>}
    </li>)}</ul>
  </div>;
}

function ProjectPreview({ locations, fixed = false }: { locations: WatchItem["affected"]; fixed?: boolean }) {
  if (!locations.length) return null;
  const first = locations[0].project.name;
  const remaining = new Set(locations.map(location => location.project.id)).size - 1;
  const Icon = fixed ? CircleCheck : Folder;
  return <span className={`watch-project-preview${fixed ? " watch-cleared" : ""}`}>
    <Icon size={15} aria-hidden="true" />
    <span className="sr-only">{fixed ? "Réglée sur" : "Active sur"} </span>
    <span className="watch-project-name">{first}</span>
    {remaining > 0 && <span className="watch-project-extra">+{remaining}<span className="sr-only"> autre{remaining > 1 ? "s" : ""} projet{remaining > 1 ? "s" : ""}</span></span>}
  </span>;
}

function AdvisoryList({ items, resolved = false, publicFeed = false, onProject }: {
  items: WatchItem[]; resolved?: boolean; publicFeed?: boolean; onProject: (id: string) => void;
}) {
  return <ul className="watch-list">{items.map(item => {
      const title = displayAdvisoryTitle(item.title);
      const parts = title.match(/^(.+?) — (.+)$/u) ?? title.match(/^((?:@[\w.-]+\/)?[\w.-]+):\s+(.+)$/u);
      return <li className="watch-advisory" key={item.id}>
        <details>
          <summary className="watch-summary">
            <span className="watch-copy">
              <strong>{parts?.[1] ?? title}</strong>
              {parts && <span className="watch-subtitle">{parts[2]}</span>}
            </span>
            <span className="watch-impact">
              {publicFeed ? <>
                <span className={`security-severity ${item.severity}`}>{severityLabels[item.severity]}</span>
                {item.publishedAt && <time dateTime={item.publishedAt}>{formatDate(item.publishedAt, true)}</time>}
              </> : <>
                <ProjectPreview locations={resolved ? item.fixedOn ?? [] : item.affected} fixed={resolved} />
                {!resolved && !!item.fixedOn?.length && <span className="watch-fix-count watch-cleared"
                  title={`Réglée sur ${item.fixedOn.length} service${item.fixedOn.length > 1 ? "s" : ""}`}>
                  <CircleCheck size={14} aria-hidden="true" /><span className="sr-only">Réglée sur </span>
                  {item.fixedOn.length}<span className="sr-only"> service{item.fixedOn.length > 1 ? "s" : ""}</span>
                </span>}
              </>}
              <ChevronDown className="watch-chevron" size={15} aria-hidden="true" />
            </span>
          </summary>
          <div className="watch-details">
            {item.affected.length > 0 && <AffectedProjects locations={item.affected} onProject={onProject} />}
            {!!item.fixedOn?.length && <AffectedProjects locations={item.fixedOn} fixed onProject={onProject} />}
            <p className="watch-meta">{[item.id, ...item.aliases].join(" · ")}</p>
            {item.packages.length > 0 && <p>{item.packages.join(" · ")}</p>}
            {item.publishedAt && <p>Publié le <time dateTime={item.publishedAt}>{formatDate(item.publishedAt)}</time></p>}
            {item.url && <OutLink href={item.url} className="watch-link">Consulter l’avis<span className="sr-only"> {item.id}</span></OutLink>}
          </div>
        </details>
      </li>;
    })}</ul>;
}

export function SecurityWatchPanel({ sessionId, initialWatch, request, onProject }: {
  sessionId: string;
  initialWatch: SecurityWatchSnapshot | null;
  request: (path: string, method?: string, payload?: unknown, options?: { signal?: AbortSignal }) => Promise<SecurityWatch & { savedAt: string }>;
  onProject: (id: string) => void;
}) {
  const { subscribe } = useProjectRealtime();
  const [snapshot, setSnapshot] = useState(() => {
    const local = readWatchSnapshot(sessionId);
    return local && (!initialWatch || local.savedAt >= initialWatch.savedAt) ? local : initialWatch;
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const watch = useMemo(() => snapshot && currentWatch(snapshot.watch, Math.max(now, Date.parse(snapshot.savedAt))), [snapshot, now]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const [showAllFindings, setShowAllFindings] = useState(false);
  const [showAllResolved, setShowAllResolved] = useState(false);
  const [query, setQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const searching = !!query.trim();
  const matches = useMemo(() => watch && {
    detected: filterSecurityWatch(watch.detected, query),
    resolved: filterSecurityWatch(watch.resolved ?? [], query),
    recent: filterSecurityWatch(watch.recent, query),
  }, [watch, query]);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    let watchRevision: string | null | undefined;
    const queue = createRefreshQueue(async () => {
      setBusy(true);
      setError(false);
      try {
        const path = watchRevision === undefined ? "security-watch"
          : `security-watch?revision=${encodeURIComponent(watchRevision ?? "missing")}`;
        const { savedAt, ...watch } = await request(path, "GET", undefined, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const next = { savedAt, watch };
        setSnapshot(next);
        try {
          const stored: WatchSnapshot = { ...next, sessionId, version: 2 };
          sessionStorage.setItem(securityWatchCacheKey, JSON.stringify(stored));
        } catch { /* The view remains available if storage is disabled or full. */ }
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = (error as { status?: number } | null)?.status;
        if (status === 401 || status === 403) {
          setSnapshot(null);
          try { sessionStorage.removeItem(securityWatchCacheKey); } catch { /* Storage may be disabled. */ }
        }
        setError(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    });
    refresh.current = () => queue.invalidate(["watch"]);
    refresh.current();
    const unsubscribe = subscribe(change => {
      if (change.watch) {
        watchRevision = change.watchRevision;
        refresh.current();
      }
    });
    window.addEventListener("online", refresh.current);
    return () => {
      controller.abort();
      queue.dispose();
      unsubscribe();
      window.removeEventListener("online", refresh.current);
    };
  }, [request, sessionId, subscribe]);

  return <div className="security-watch">
    <header className="watch-toolbar">
      <h1>Sécurité du parc</h1>
      <div className="watch-sync">
      <p aria-live="polite">{snapshot ? <>Relevé du <time dateTime={snapshot.savedAt}>{formatDate(snapshot.savedAt)}</time></> : busy ? "Chargement de la veille…" : "Veille des vulnérabilités"}</p>
      <button type="button" className="button secondary" disabled={busy} onClick={() => refresh.current()}>
        <RefreshCw size={15} className={busy ? "spin" : undefined} aria-hidden="true" /> Actualiser
      </button>
      </div>
    </header>
    {error && <p className="error-banner" role="alert">{watch ? "Actualisation indisponible. Le dernier relevé reste affiché." : "La veille est indisponible. Utilisez « Actualiser » pour réessayer."}</p>}
    {watch && matches && <>
      <FleetObservations health={watch.fleetAvailability} versions={watch.fleetVersions} />
      <div className="watch-coverage">
        <ScanLine size={16} aria-hidden="true" />
        {watch.coverage && watch.coverage.projects > 0 ? <>
          <span><strong>{watch.coverage.fullyCovered} sur {watch.coverage.projects}</strong> projets entièrement contrôlés au dernier relevé</span>
          <meter min={0} max={watch.coverage.projects} value={watch.coverage.fullyCovered} aria-label="Projets entièrement contrôlés" />
        </> : <span>{watch.coverage ? "Aucun projet actif au dernier relevé." : "Les contrôles du parc sont indisponibles."}</span>}
      </div>
      <div className="search-input watch-search" role="search">
        <Search size={17} aria-hidden="true" />
        <input
          ref={searchInput}
          aria-label="Rechercher une faille, un hébergeur, un client, un projet, une technologie ou une dépendance"
          placeholder="Rechercher une faille, un projet, un service…"
          value={query}
          onChange={event => { setQuery(event.target.value); setShowAllFindings(false); setShowAllResolved(false); }}
        />
        {query && <button type="button" className="icon-button" aria-label="Effacer la recherche" onClick={() => { setQuery(""); setShowAllFindings(false); searchInput.current?.focus(); }}>
          <X size={15} aria-hidden="true" />
        </button>}
      </div>
      <section className="panel watch-panel" aria-labelledby="watch-detected">
        <header>
          <h2 id="watch-detected">Failles actives {(searching || watch.detected.length > 0 || !!watch.coverage) && <span className="count-pill" aria-live="polite">{matches.detected.length}</span>}</h2>
        </header>
        {matches.detected.length > 0
          ? <>
            {severityOrder.map(severity => {
              const visible = showAllFindings ? matches.detected : matches.detected.slice(0, visibleFindings);
              const items = visible.filter(item => item.severity === severity);
              return items.length > 0 && <div className="watch-group" key={severity}>
                <h3 className="watch-level">Gravité {severityLabels[severity].toLocaleLowerCase("fr")}</h3>
                <AdvisoryList items={items} onProject={onProject} />
              </div>;
            })}
            {matches.detected.length > visibleFindings && <div className="watch-list-footer">
              <button type="button" className="button secondary" aria-expanded={showAllFindings} onClick={() => setShowAllFindings(!showAllFindings)}>
                {showAllFindings ? "Afficher les six premières failles" : `Afficher toutes les failles (${matches.detected.length})`}
              </button>
            </div>}
          </>
          : searching ? <p className="watch-empty">Aucune faille du parc ne correspond à cette recherche.</p>
          : !!watch.coverage?.projects && <p className="watch-empty">{watch.expiredDetections
            ? "Les dernières détections ont expiré. Un nouveau contrôle doit confirmer l’état des services concernés."
            : watch.coverage.fullyCovered === watch.coverage.projects
            ? "Aucune faille dans les contrôles pris en compte lors du relevé."
            : "Les relevés disponibles ne permettent pas d’établir le nombre de failles sur tout le parc."}</p>}
      </section>
      <details className="panel watch-panel watch-resolved" open={searching && matches.resolved.length > 0}>
        <summary className="watch-archive-heading"><CircleCheck size={18} aria-hidden="true" /> Failles réglées <span className="count-pill">{matches.resolved.length}</span><ChevronDown size={16} aria-hidden="true" /></summary>
        {matches.resolved.length ? <>
          <AdvisoryList items={showAllResolved ? matches.resolved : matches.resolved.slice(0, visibleFindings)} resolved onProject={onProject} />
          {matches.resolved.length > visibleFindings && <div className="watch-list-footer">
            <button type="button" className="button secondary" aria-expanded={showAllResolved} onClick={() => setShowAllResolved(!showAllResolved)}>
              {showAllResolved ? "Réduire la liste" : `Afficher les ${matches.resolved.length} failles réglées`}
            </button>
          </div>}
        </> : <p className="watch-empty">{searching ? "Aucune faille réglée ne correspond à cette recherche." : "Aucune correction confirmée dans l’historique suivi."}</p>}
      </details>
      <section className="panel watch-panel" aria-labelledby="watch-recent">
        <header>
          <h2 id="watch-recent">Derniers avis publics</h2>
          <p>Les avis récents de <OutLink href="https://github.com/advisories">GitHub Advisory Database</OutLink> sans correspondance dans les relevés affichés ci-dessus.</p>
          {watch.feedCheckedAt && <p className="watch-meta">Dernière collecte réussie le <time dateTime={watch.feedCheckedAt}>{formatDate(watch.feedCheckedAt)}</time>.
            {Date.now() - Date.parse(watch.feedCheckedAt) >= 30 * 60_000 && " Le renouvellement est en retard."}</p>}
        </header>
        {matches.recent.length > 0
          ? <AdvisoryList items={matches.recent} publicFeed onProject={onProject} />
          : <p className="watch-empty" role="status">{watch.feedCheckedAt
            ? searching ? "Aucun avis public ne correspond à cette recherche." : "Aucun autre avis dans les résultats du flux."
            : "Le flux public est indisponible pour le moment."}</p>}
      </section>
    </>}
  </div>;
}
