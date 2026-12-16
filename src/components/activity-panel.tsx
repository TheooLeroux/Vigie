"use client";

import type { AssessmentCounts, IncidentPeriod } from "@/lib/incident-history";
import { FollowUpFilters, IncidentPeriods, WatchList, type FollowUps } from "./incident-monitoring";
import type { IncidentWatch } from "@/lib/incident-watch";
import type { Activity } from "@/lib/types";
import {
  Activity as ActivityIcon,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  CircleAlert,
  ClipboardList,
  ListChecks,
  PackagePlus,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { RecordLink } from "./record-link";
import { useProjectRealtime } from "./project-realtime";
import { EmptyState, formatDate, Modal } from "./ui";

import {
  activityCategory as category,
  activityDay,
  activityEntries,
  activityKinds,
  activityOutcome,
  activityTitle,
  automaticControlActivity,
  type ActivityView,
} from "@/lib/activity-model";
const weekdayFormat = new Intl.DateTimeFormat("fr-FR", {
  weekday: "long",
  timeZone: "Europe/Paris",
});
const dateFormat = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  timeZone: "Europe/Paris",
});
const timeFormat = new Intl.DateTimeFormat("fr-FR", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Paris",
});
const countFormat = new Intl.NumberFormat("fr-FR");
const pageSize = 25;

function ActivityTime({ date }: { date: string }) {
  return (
    <time dateTime={date} title={formatDate(date)}>
      {timeFormat.format(new Date(date))}
    </time>
  );
}

function ActivityDetail({ item }: { item: Activity }) {
  const counts = item.action === "updates.failed" && /^(\d+) service\(s\) terminé\(s\), (\d+) service\(s\) non confirmé\(s\)\./.exec(item.detail);
  if (!counts) return <p>{item.detail}</p>;
  const finished = Number(counts[1]), pending = Number(counts[2]);
  const firstReason = item.detail.slice(counts[0].length).trim().split(/(?<=\.)\s+/, 1)[0]
    .replace(/(\d+) alerte\(s\) bloquante\(s\)/g, (_, n: string) =>
      Number(n) > 1 ? `${n} alertes bloquantes` : `${n} alerte bloquante`);
  return <>
    {firstReason && <p>{firstReason}</p>}
    <details className="activity-report">
      <summary>
        <span>{finished} service{finished > 1 ? "s" : ""} terminé{finished > 1 ? "s" : ""} · {pending} à vérifier</span>
        <span className="activity-report-link">Détails <ChevronDown size={14} aria-hidden="true" /></span>
      </summary>
      <p>{item.detail}</p>
    </details>
  </>;
}

const incidentLabels = { recovered: "Rétabli", open: "À vérifier", unverified: "Reprise non confirmée" };
function IncidentDetails({ item }: { item: Activity }) {
  const info = item.incident!;
  const elapsed = info.recoveredAt ? Math.max(1, Math.round((Date.parse(info.recoveredAt) - Date.parse(item.createdAt)) / 60000)) : 0;
  const duration = elapsed >= 60 ? Math.floor(elapsed / 60) + " h " + String(elapsed % 60).padStart(2, "0") : elapsed + " min";
  return <div className="incident-info">
    <div><strong data-state={info.state}>{info.recoveredRead ? "Lecture rétablie" : incidentLabels[info.state]}</strong>
      <span>{info.area && info.area !== "À préciser" && info.area + " · "}{info.origin}</span>
      {!!info.relapses && <span className="incident-delay">{info.relapses === 1 ? "1 récidive" : info.relapses + " récidives"}</span>}
      {info.count > 1 && <span>{info.count} occurrences depuis le {formatDate(info.firstAt)}</span>}
      {item.focusClearedAt && <span>Acquitté</span>}
      {info.delayed && <span className="incident-delay">Sans reprise depuis plus d’une heure</span>}
    </div>
    {info.followUp && <p className="incident-recent">
      <strong>{({blocked:"Blocage constaté", partial:"Contrôle partiel", checked:"Contrôle réussi", unknown:"Bilan à actualiser"})[info.followUp.status]}</strong>
      {info.followUp.at && " · " + formatDate(info.followUp.at)}{" "}
      {info.followUp.note || (info.followUp.status === "unknown" ? "Aucun bilan récent exploitable pour les services concernés."
        : info.followUp.status === "partial" ? "La vérification reste incomplète." : "Les services concernés ont passé le contrôle. La reprise de l’opération reste à confirmer.")}
    </p>}
    {info.recoveredAt
      ? <p>Reprise le {formatDate(info.recoveredAt)} · {duration} après le dernier échec.
        {info.recoveredWithWarnings && " Le bilan a abouti avec des réserves. Aucune installation confirmée."}
        {info.verifiedPublication && " Publication Vercel vérifiée sur le même service."}
        {info.recoveredRead && ` ${({vercel: "Inventaire Vercel vérifié", tailscale: "Catalogue Tailscale consulté", npm: "Catalogue npm consulté pour le paquet concerné"})[info.recoveredRead]}. Ce contrôle ne confirme aucune installation.`}</p>
      : !info.followUp || info.followUp.status === "unknown" ? <p>{info.advice}</p>
      : <details><summary>Conseil lié à l’échec initial</summary><p>{info.advice}</p></details>}
  </div>;
}

function ActivityEvent({ item, onProject }: { item: Activity; onProject: (id: string) => void }) {
  const itemCategory = category(item.action);
  const outcome = activityOutcome(item);
  const title = outcome === "failure" && item.action === automaticControlActivity
    ? "Échec lors d’un contrôle automatique"
    : activityTitle(item.action);
  const routine = itemCategory === "Connexions & relevés" || item.action === "hosting.discovered";
  const tone = item.incident?.state === "recovered" ? "change" : outcome || (routine ? "routine" : "default");
  const Icon = item.incident?.state === "recovered" ? ListChecks : outcome === "failure" ? CircleAlert : outcome === "change" ? PackagePlus : routine ? ClipboardList : ActivityIcon;
  return (
    <article className={`activity-event activity-event--${tone}`}>
      <ActivityTime date={item.createdAt} />
      <span className="activity-event-icon" aria-hidden="true"><Icon size={16} /></span>
      <div className="activity-event-body">
        <div className="activity-event-title">
          {outcome && <span className="sr-only">{outcome === "failure" ? "Échec. " : "Changement détecté. "}</span>}
          <strong>{title || item.detail || itemCategory}</strong>
        </div>
        <div className="activity-event-meta">
          {item.projectId ? (
            <RecordLink
              href={`/?project=${encodeURIComponent(item.projectId)}`}
              onNavigate={() => onProject(item.projectId!)}
            >
              {item.projectName}
            </RecordLink>
          ) : item.projectName && item.projectName !== "Espace de travail" ? <span>{item.projectName}</span> : null}
          {item.actorName && <span>{item.actorName}</span>}
        </div>
        {title && item.detail && <ActivityDetail item={item} />}
        {item.incident && <IncidentDetails item={item} />}
      </div>
    </article>
  );
}

function ActivityGroup({ events, view, expanded, onProject }: {
  events: Activity[];
  view: ActivityView;
  expanded: boolean;
  onProject: (id: string) => void;
}) {
  const latest = events[0];
  const incident = view === "focus";
  const automatic = latest.action === automaticControlActivity;
  const Icon = incident ? CircleAlert : ClipboardList;
  const count = countFormat.format(events.length);
  const title = automatic
    ? "Échecs lors des contrôles automatiques"
    : activityTitle(latest.action);
  return (
    <details className="activity-collection" open={expanded || undefined}>
      <summary className={`activity-event activity-event--${incident ? "failure" : "routine"}`}>
        <ActivityTime date={latest.createdAt} />
        <span className="activity-event-icon" aria-hidden="true"><Icon size={16} /></span>
        <span className="activity-event-body">
          {incident && latest.projectId && <span className="activity-event-meta">{latest.projectName}</span>}
          <span className="activity-event-title">
            <strong>{incident ? title : `${count} inventaires WordPress relevés`}</strong>
            {incident && <span className="activity-event-tag">{count} {automatic ? "passages" : "tentatives"}</span>}
          </span>
          {incident && !automatic && <span className="activity-event-description">{latest.detail}</span>}
        </span>
        <ChevronDown className="activity-collection-chevron" size={16} aria-hidden="true" />
      </summary>
      <ul className="activity-collection-items">
        {events.map(item => <li key={item.id}><ActivityEvent item={item} onProject={onProject} /></li>)}
      </ul>
    </details>
  );
}

export function ActivityPanel({
  items,
  onProject,
  scoped = false,
  request,
  projectId,
  allProjects,
}: {
  items: Activity[];
  onProject: (id: string) => void;
  scoped?: boolean;
  request?: (path: string, method?: string, payload?: unknown, options?: { signal?: AbortSignal }) => Promise<any>;
  projectId?: string;
  allProjects?: { id: string; name: string }[];
}) {
  const [view, setView] = useState<ActivityView>("focus");
  const [showFilters, setShowFilters] = useState(false);
  const filtersId = useId();
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [kind, setKind] = useState("");
  const [incidentState, setIncidentState] = useState("");
  const [since, setSince] = useState("");
  const [page, setPage] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [confirmation, setConfirmation] = useState<{ seenAt: string; total: number } | null>(null);
  const [clearError, setClearError] = useState("");
  const projects = (allProjects ? allProjects.map(item => [item.id, item.name]) : [
    ...new Map(
      items
        .filter((i) => i.projectId)
        .map((i) => [i.projectId!, i.projectName]),
    ).entries(),
  ]).sort((a, b) => a[1].localeCompare(b[1], "fr"));
  const filtered = request ? [] : items
    .filter(
      (item) =>
        (view === "complete" || (!item.focusClearedAt && activityOutcome(item))) &&
        (!(projectId || project) || item.projectId === (projectId || project)) &&
        (!kind || category(item.action) === kind) &&
        (!since || activityDay(item.createdAt) >= since) &&
        `${item.projectName} ${item.detail} ${item.actorName || ""} ${item.action}`
          .toLocaleLowerCase("fr")
          .includes(query.trim().toLocaleLowerCase("fr")),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const params = new URLSearchParams({ query, page: String(page), view });
  if (projectId || project) params.set("projectId", projectId || project);
  if (view === "incidents" && incidentState) params.set("incidentState", incidentState);
  if (kind) params.set("kind", kind);
  if (since) params.set("since", since);
  const queryKey = params.toString();
  const [result, setResult] = useState<{ key: string; items: Activity[]; total: number; page: number; seenAt: string;
    counts?: { open: number; recovered: number; unverified: number; delayed: number }; assessments?: AssessmentCounts; periods?: IncidentPeriod[]; followUps?: FollowUps; watch?: IncidentWatch } | null>(null);
  const remote = result?.key === queryKey ? result : null;
  const [loading, setLoading] = useState(!!request), [error, setError] = useState(""), [attempt, setAttempt] = useState(0);
  const { subscribe } = useProjectRealtime();
  useEffect(() => subscribe(change => {
    const selectedProject = projectId || project;
    if (change.activity || (selectedProject ? change.activityProjects.includes(selectedProject) : change.activityProjects.length > 0)) setAttempt(value => value + 1);
  }), [subscribe, projectId, project]);
  // No event is emitted when a heartbeat stops or an observation expires.
  useEffect(() => {
    if (!request || view !== "incidents") return;
    const refresh = () => {
      if (document.visibilityState === "visible") setAttempt(value => value + 1);
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [request, view]);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timer = setTimeout(() => {
      request("activity?" + queryKey, "GET", undefined, { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setResult({ ...data, key: queryKey }); })
        .catch(error => { if (!controller.signal.aborted) setError(error.message); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, queryKey, attempt]);
  const localEntries = activityEntries(filtered, view);
  const total = request ? remote?.total || 0 : localEntries.length;
  const currentPage = request ? remote?.page ?? page : Math.min(page, Math.max(0, Math.ceil(total / pageSize) - 1));
  const visible = request ? activityEntries(remote?.items || [], view) : localEntries.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const days = new Map<string, typeof visible>();
  for (const entry of visible) {
    const date = activityDay(entry.latest.createdAt);
    const day = days.get(date);
    if (day) day.push(entry);
    else days.set(date, [entry]);
  }
  const pending = !!request && (loading || (!remote && !error));
  const resultLabel = total === 1 ? "entrée" : "entrées";
  const filterCount = [project, kind, since].filter(Boolean).length;
  const hasFilters = !!(query || filterCount || (view === "incidents" && incidentState));
  async function clearFocus() {
    if (!request || !confirmation || clearing) return;
    setClearing(true);
    setClearError("");
    try {
      await request("activity/clear-focus", "POST", {
        seenAt: confirmation.seenAt, projectId: projectId || project || undefined, query, kind: kind || undefined, since: since || undefined,
      });
      setConfirmation(null);
      setResult(null);
      setPage(0);
      setAttempt(value => value + 1);
    } catch (error) {
      setClearError(error instanceof Error ? error.message : "Le journal n’a pas pu être actualisé.");
    } finally {
      setClearing(false);
    }
  }
  function reset() {
    setQuery("");
    setProject("");
    setKind("");
    setIncidentState("");
    setSince("");
    setPage(0);
  }
  function selectView(next: ActivityView) {
    setIncidentState("");
    setView(next);
    setPage(0);
  }

  return (
    <section className="activity-panel" aria-label="Journal d’activité">
      <div className="activity-toolbar">
        <div className="activity-view-switch" role="group" aria-label="Vue du journal">
          <button type="button" aria-pressed={view === "focus"} onClick={() => selectView("focus")}>À suivre</button>
          {request && <button type="button" aria-pressed={view === "incidents"} onClick={() => selectView("incidents")}>Incidents</button>}
          <button type="button" aria-pressed={view === "complete"} onClick={() => selectView("complete")}>Journal complet</button>
        </div>
        <div className="activity-tools">
          <div className="activity-search">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="Rechercher dans l’activité"
              placeholder="Projet, action ou personne…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
            {query && (
              <button
                className="icon-button"
                aria-label="Effacer la recherche d’activité"
                onClick={() => {
                  setQuery("");
                  setPage(0);
                }}
              >
                <X size={15} />
              </button>
            )}
          </div>
          <button
            className="activity-filter-button"
            type="button"
            aria-expanded={showFilters}
            aria-controls={filtersId}
            onClick={() => setShowFilters(open => !open)}
          >
            <SlidersHorizontal size={16} aria-hidden="true" /> Filtres
            {!!filterCount && <span>{filterCount}</span>}
          </button>
        </div>
      </div>
      <div className="activity-filters" id={filtersId} hidden={!showFilters}>
        {!scoped && (
          <label>
            Projet
            <select
              aria-label="Projet"
              value={project}
              onChange={(e) => {
                setProject(e.target.value);
                setPage(0);
              }}
            >
              <option value="">Tous les projets</option>
              {projects.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Type d’action
          <select
            aria-label="Type d’action"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setPage(0);
            }}
          >
            <option value="">Toutes les actions</option>
            {activityKinds.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label>
          Depuis le
          <input
            type="date"
            value={since}
            onChange={(e) => {
              setSince(e.target.value);
              setPage(0);
            }}
          />
        </label>
        {hasFilters && (
          <button className="text-button" onClick={reset}>
            Réinitialiser <X size={13} />
          </button>
        )}
      </div>
      {view === "incidents" && remote?.counts && <div className="incident-summary">
        <div className="incident-states" role="group" aria-label="État des incidents">
          {([["", "Tous"], ["open", "À vérifier"], ["unverified", "Reprise non confirmée"], ["recovered", "Rétablis"], ["delayed", "En attente depuis 1 h ou plus"]] as const)
            .map(([value,label]) => <button key={value} type="button" aria-pressed={incidentState === value}
              onClick={() => {setIncidentState(value); setPage(0);}}>
              {label} <b>{countFormat.format(value ? remote.counts![value] : remote.counts!.open + remote.counts!.unverified + remote.counts!.recovered)}</b>
            </button>)}
        </div>
        <p>Les erreurs identiques sont regroupées par projet et par service identifié. Une alerte acquittée reste visible ici.</p>
        {remote.followUps && <>
          <p>Dernier bilan des services à vérifier. Les récidives incluent aussi les incidents rétablis.</p>
          <FollowUpFilters counts={remote.followUps} selected={incidentState} select={value => { setIncidentState(value); setPage(0); }} />
        </>}
        {remote.watch && <WatchList watch={remote.watch} onProject={onProject} />}
        {remote.periods && <IncidentPeriods periods={remote.periods} />}
        {remote.assessments && <details>
          <summary>Bilans de maintenance · {countFormat.format(Object.values(remote.assessments).reduce((a,b) => a+b, 0))} tentatives</summary>
          <div>{([["complete","Terminés sans réserve"],["limited","Partiels ou avec réserves"],["blocked","Bloqués"],["empty","Sans résultat"],["failed","En échec"]] as const)
            .map(([key,label]) => <span key={key}><b>{remote.assessments![key]}</b>{label}</span>)}</div>
          <p>Chaque tentative terminée compte une fois. Les simulations et précontrôles sont partiels. Un bilan ne confirme aucune installation.</p>
        </details>}
      </div>}
      <div className="activity-results">
        <span role="status" className="activity-count">
          {pending && !remote ? "Recherche dans l’historique…" : !error || remote ? <><b>{countFormat.format(total)}</b> {resultLabel}{view === "focus" ? " à suivre" : ""}</> : null}
          {loading && remote && <span className="activity-limit">Actualisation…</span>}
        </span>
        {view === "focus" && remote?.seenAt && total > 0 && (
          <button type="button" className="activity-clear" disabled={clearing || pending} onClick={() => {
            setClearError("");
            setConfirmation({ seenAt: remote.seenAt, total });
          }}>
            <ListChecks size={16} aria-hidden="true" /> Vider À suivre
          </button>
        )}
      </div>
      {confirmation && <Modal title="Vider la vue « À suivre » ?" onClose={() => { if (!clearing) setConfirmation(null); }}
        description={`${countFormat.format(confirmation.total)} ${confirmation.total === 1 ? "entrée" : "entrées"} ${hasFilters || projectId ? "dans cette sélection" : "dans tout l’espace"}. Le journal complet conserve ces événements pour toute l’équipe.`}>
        {clearError && <p className="form-error" role="alert">{clearError}</p>}
        <div className="modal-actions"><button type="button" className="button secondary" disabled={clearing} onClick={() => setConfirmation(null)}>Annuler</button>
          <button type="button" className="button primary" disabled={clearing} onClick={clearFocus}>{clearing ? "En cours…" : "Vider pour l’équipe"}</button></div>
      </Modal>}
      {error && <p className="activity-error" role="alert">{error} <button className="text-button" onClick={() => setAttempt(value => value + 1)}>Réessayer</button></p>}
      {(pending || error) && !remote ? null : !visible.length ? (
        <EmptyState
          icon={ActivityIcon}
          title={
            hasFilters
              ? "Aucun événement ne correspond"
              : view === "incidents" ? "Aucun incident enregistré" : view === "focus" ? "Aucun événement à suivre" : "Aucune activité pour le moment"
          }
          description={
            hasFilters
              ? "Modifiez la recherche ou réinitialisez les filtres."
              : view === "incidents" ? "Les échecs et leurs reprises apparaîtront ici." : view === "focus"
                ? "Les prochains échecs et changements détectés apparaîtront ici."
                : "Les prochaines modifications apparaîtront ici."
          }
          action={
            hasFilters ? (
              <button className="button secondary" onClick={reset}>
                Réinitialiser les filtres
              </button>
            ) : view === "focus" ? (
              <button className="button secondary" onClick={() => selectView("complete")}>Ouvrir le journal complet</button>
            ) : undefined
          }
        />
      ) : (
        <div className="activity-timeline">
          {[...days].map(([day, entries]) => {
            const date = new Date(entries[0].latest.createdAt);
            return (
              <section key={day} className="activity-day-group">
                <h2 className="activity-day">
                  <time dateTime={day}>
                    <span>{weekdayFormat.format(date)}</span>
                    <strong>{dateFormat.format(date)}</strong>
                    <span>{day.slice(0, 4)}</span>
                  </time>
                </h2>
                <ol className="activity-day-events">
                  {entries.map(({ key, events, latest }) => (
                    <li key={key}>
                      {events.length === 1 ? (
                        <ActivityEvent item={latest} onProject={onProject} />
                      ) : (
                        <ActivityGroup events={events} view={view} expanded={!!query.trim()} onProject={onProject} />
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
      )}
      {total > pageSize && (
        <div className="activity-pagination">
          <span>
            {countFormat.format(currentPage * pageSize + 1)}–
            {countFormat.format(Math.min((currentPage + 1) * pageSize, total))} sur{" "}
            {countFormat.format(total)}
          </span>
          <div>
            <button
              className="button secondary"
              disabled={pending || currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              <ArrowLeft size={14} />
              Précédent
            </button>
            <span>
              Page {currentPage + 1} / {Math.ceil(total / pageSize)}
            </span>
            <button
              className="button secondary"
              disabled={pending || (currentPage + 1) * pageSize >= total}
              onClick={() => setPage(currentPage + 1)}
            >
              Suivant
              <ArrowRight size={14} />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
