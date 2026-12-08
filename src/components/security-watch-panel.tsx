"use client";

import { ArrowDownWideNarrow, CircleCheck, CircleAlert, RefreshCw, ScanLine, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createRefreshQueue } from "@/lib/project-realtime";
import { currentWatch, filterSecurityWatch, severityLabels, type SecurityWatch, type SecurityWatchSnapshot, type WatchItem } from "@/lib/security-watch";
import { useProjectRealtime } from "./project-realtime";
import { formatDate, OutLink } from "./ui";
import "./security-watch.css";
import { ActionsAvailability } from "./actions-availability";
import { WordPressWatchSummary } from "./wordpress-watch-summary";

const visibleFindings = 10;
const visibleServices = 3;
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
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const remaining = locations.length - visibleServices;
  const Icon = fixed ? CircleCheck : CircleAlert;
  return <div className={`watch-affected ${fixed ? "watch-fixed" : "watch-active"}`}>
        <strong><Icon size={14} aria-hidden="true" />{fixed ? "Réglée sur" : "Active sur"} · {locations.length}</strong>
        <ul id={listId}>{(expanded ? locations : locations.slice(0, visibleServices)).map(({ project, targetId, service, resolvedAt }) => <li key={JSON.stringify([project.id, targetId])}>
          <a href={`/?project=${encodeURIComponent(project.id)}`} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onProject(project.id);
          }}>{project.name}{service && service !== project.name ? ` · ${service}` : ""}</a>
          {resolvedAt && <time dateTime={resolvedAt}> · {formatDate(resolvedAt, true)}</time>}
        </li>)}</ul>
        {remaining > 0 && <button type="button" className="watch-more" aria-controls={listId} aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? "Réduire" : remaining === 1 ? "Voir le dernier" : `Voir les ${remaining} autres`}</button>}
  </div>;
}

function AdvisoryHeading({ item, resolved }: { item: WatchItem; resolved: boolean }) {
  const { title } = item;
  const parts = title.match(/^(.+?) — (.+)$/u) ?? title.match(/^((?:@[\w.-]+\/)?[\w.-]+):\s+(.+)$/u);
  return <>
    <div className="watch-row">
      <h3>{parts?.[1] ?? title}</h3>
      {resolved ? <span className="watch-fixed-badge"><CircleCheck size={14} aria-hidden="true" /> Réglée</span>
        : <span className={`security-severity ${item.severity}`}>{severityLabels[item.severity]}</span>}
      <span className="watch-meta">{[item.id, ...item.aliases].join(" · ")}</span>
    </div>
    {parts && <p className="watch-subtitle">{parts[2]}</p>}
  </>;
}

function AdvisoryList({ items, resolved = false, onProject }: { items: WatchItem[]; resolved?: boolean; onProject: (id: string) => void }) {
  return <ul className="watch-list">
    {items.map(item => <li className="watch-advisory" key={item.id}>
      <AdvisoryHeading item={item} resolved={resolved} />
      {item.packages.length > 0 && <p>{item.packages.join(" · ")}</p>}
      {item.publishedAt && <p className="watch-meta">Publié le <time dateTime={item.publishedAt}>{formatDate(item.publishedAt)}</time></p>}
      {item.affected.length > 0 && <AffectedProjects locations={item.affected} onProject={onProject} />}
      {!!item.fixedOn?.length && <AffectedProjects locations={item.fixedOn} fixed onProject={onProject} />}
      {item.url && <OutLink href={item.url} className="watch-link">Consulter l’avis<span className="sr-only"> {item.id}</span></OutLink>}
    </li>)}
  </ul>;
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
        <header className="watch-list-heading">
          <h2 id="watch-detected">Failles actives {(searching || watch.detected.length > 0 || !!watch.coverage) && <span className="count-pill" aria-live="polite">{matches.detected.length}</span>}</h2>
          <span className="watch-order"><ArrowDownWideNarrow size={15} aria-hidden="true" /> Gravité puis date</span>
        </header>
        {matches.detected.length > 0
          ? <>
            <AdvisoryList items={showAllFindings ? matches.detected : matches.detected.slice(0, visibleFindings)} onProject={onProject} />
            {matches.detected.length > visibleFindings && <div className="watch-list-footer">
              <button type="button" className="button secondary" aria-expanded={showAllFindings} onClick={() => setShowAllFindings(!showAllFindings)}>
                {showAllFindings ? "Afficher les dix premières failles" : `Afficher toutes les failles (${matches.detected.length})`}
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
      <section className="panel watch-panel watch-resolved" aria-labelledby="watch-resolved">
        <header><h2 id="watch-resolved"><CircleCheck size={19} aria-hidden="true" /> Failles réglées <span className="count-pill">{matches.resolved.length}</span></h2></header>
        {matches.resolved.length ? <>
          <AdvisoryList items={showAllResolved ? matches.resolved : matches.resolved.slice(0, visibleFindings)} resolved onProject={onProject} />
          {matches.resolved.length > visibleFindings && <div className="watch-list-footer">
            <button type="button" className="button secondary" aria-expanded={showAllResolved} onClick={() => setShowAllResolved(!showAllResolved)}>
              {showAllResolved ? "Réduire la liste" : `Afficher les ${matches.resolved.length} failles réglées`}
            </button>
          </div>}
        </> : <p className="watch-empty">{searching ? "Aucune faille réglée ne correspond à cette recherche." : "Aucune correction confirmée dans l’historique suivi."}</p>}
      </section>
      {watch.actionsAvailability && <section className="panel watch-panel"><header>
        <h2>Disponibilité de Vigie</h2>
        <ActionsAvailability report={watch.actionsAvailability} />
      </header></section>}
      {!!watch.wordpressProjects?.length && <details className="panel watch-panel watch-wordpress">
        <summary>Surveillance WordPress · {watch.wordpressProjects.length} projet(s)</summary>
        {watch.wordpressProjects.map(report => <section key={report.project.id}>
          <h3><a href={`/?project=${encodeURIComponent(report.project.id)}`}>{report.project.name}</a></h3>
          <WordPressWatchSummary report={report} />
        </section>)}
      </details>}
      <section className="panel watch-panel" aria-labelledby="watch-recent">
        <header>
          <h2 id="watch-recent">Derniers avis publics</h2>
          <p>Les avis récents de <OutLink href="https://github.com/advisories">GitHub Advisory Database</OutLink> sans correspondance dans les relevés affichés ci-dessus.</p>
          {watch.feedCheckedAt && <p className="watch-meta">Dernière collecte réussie le <time dateTime={watch.feedCheckedAt}>{formatDate(watch.feedCheckedAt)}</time>.
            {Date.now() - Date.parse(watch.feedCheckedAt) >= 30 * 60_000 && " Le renouvellement est en retard."}</p>}
        </header>
        {matches.recent.length > 0
          ? <AdvisoryList items={matches.recent} onProject={onProject} />
          : <p className="watch-empty" role="status">{watch.feedCheckedAt
            ? searching ? "Aucun avis public ne correspond à cette recherche." : "Aucun autre avis dans les résultats du flux."
            : "Le flux public est indisponible pour le moment."}</p>}
      </section>
    </>}
  </div>;
}
