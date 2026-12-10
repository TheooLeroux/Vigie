"use client";
import { authClient } from "@/lib/auth-client";
import type {
  Client,
  Project,
  ProjectDetail,
  Service,
  Workspace,
  WorkspaceData,
} from "@/lib/types";
import {
  Activity as ActivityIcon,
  ArrowLeft,
  Building2,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Database,
  Globe2,
  LayoutGrid,
  Link2,
  List,
  Loader2,
  LogOut,
  Menu,
  Pencil,
  Plus,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  UserRound,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ProjectSummaries, useProjectSummary } from "./project-summaries";
import { ProjectRealtime, ProjectRealtimeStatus, useProjectRealtime } from "./project-realtime";
import { createRefreshQueue } from "@/lib/project-realtime";
import { projectHostingLabels, publicHosting, productionTargetHeld } from "@/lib/production-observation";
import { BackupsPanel } from "./backups-panel";
import { ActivityPanel } from "./activity-panel";
import { SecurityWatchPanel, securityWatchCacheKey } from "./security-watch-panel";
import type { SecurityWatchSnapshot } from "@/lib/security-watch";
import { ClientsPanel, isActiveUnassignedProject, unassignedClientFilter, unassignedProjectsHref } from "./clients-panel";
import { ConnectionsPanel } from "./connections-panel";
import { ExistingProjectForm } from "./existing-project-form";
import {
  ClientForm,
  EnvironmentForm,
  LinkClientProjectForm,
  ProjectForm,
  ServiceForm,
} from "./forms";
import { installationLabels } from "./hosting-discovery-panel";
import { RailwayInventoryPanel } from "./railway-panel";
import { RailwayMoves } from "./railway-moves";
import { RecordLink } from "./record-link";
import { ThemeToggle } from "./theme-toggle";
import {
  domain,
  EmptyState,
  formatDate,
  Modal,
  OutLink,
  ProviderBadge,
  TechIcon,
} from "./ui";
import { ProjectVersions } from "./project-versions";
import { ProjectSupabase } from "./project-supabase";
import { ProjectNeon } from "./project-neon";
import { ProjectRailwayPostgres } from "./project-railway-postgres";
import { ProjectConvex } from "./project-convex";
import { ProjectVercelInstalled } from "./project-vercel-installed";
import { ProjectRouting } from "./project-routing";
import { ProjectAvailability } from "./fleet-observations";
import { VercelInventoryPanel } from "./vercel-panel";
import { WordPressInventoryPanel } from "./wordpress-inventory-panel";
import { ProjectUpdates } from "./project-updates";
import { ProjectHealthSummary, ProjectMaintenanceSummary } from "./project-health-summary";
import { ProjectListActions } from "./project-list-actions";
import { compareProjectSeverity } from "@/lib/project-severity";
import type { UpdateState } from "@/lib/updates/types";

type View = "sites" | "security" | "clients" | "connections" | "backup" | "activity";
const defaultView = "security";
const projectTabs = [
  { id: "overview", label: "Vue d’ensemble" },
  { id: "technical", label: "Technique" },
  { id: "history", label: "Historique" },
] as const;
type ProjectTab = (typeof projectTabs)[number]["id"];
type Dialog =
  | "project"
  | "manualProject"
  | "existingProject"
  | "editProject"
  | "client"
  | "editClient"
  | "linkClientProject"
  | "service"
  | "editService"
  | "environment"
  | null;
const navigation = [
  { id: "security", label: "Dashboard", icon: ShieldAlert },
  { id: "sites", label: "Sites & projets", icon: Globe2 },
  { id: "clients", label: "Clients", icon: Building2 },
  { id: "connections", label: "Connexions", icon: Link2 },
  { id: "backup", label: "Backup", icon: Database },
  { id: "activity", label: "Activité", icon: ActivityIcon },
] as const;
const titles: Record<
  View,
  { title: string; description: string; kicker: string }
> = {
  connections: {
    title: "Connexions",
    description: "Comptes d’hébergement et accès vérifiés.",
    kicker: "HÉBERGEMENTS",
  },
  clients: {
    title: "Clients",
    description: "Coordonnées et sites rattachés à chaque client.",
    kicker: "VOS CLIENTS",
  },
  sites: {
    title: "Sites & projets",
    description: "Sites, versions connues et hébergements.",
    kicker: "VOTRE PARC WEB",
  },
  security: {
    title: "Dashboard",
    description: "Les failles détectées sur votre parc et les derniers avis publics.",
    kicker: "SÉCURITÉ DU PARC",
  },
  backup: { title: "Backup", description: "", kicker: "SAUVEGARDES" },
  activity: {
    title: "Activité",
    description:
      "Retrouvez les changements et les derniers relevés de votre parc.",
    kicker: "JOURNAL D’ACTIVITÉ",
  },
};
function Logo() {
  return (
    <div className="brand">
      <span className="brand-mark">
        <svg viewBox="0 0 40 40" aria-hidden="true">
          <path d="M8 12l12 19 12-19M14 12l6 10 6-10" />
        </svg>
      </span>
      <span>
        vigie<span className="brand-dot">.</span>
      </span>
    </div>
  );
}
function initial(name: string) {
  return name
    .split(" ")
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}
function needsInfo(p: Project, services: Service[]) {
  const s = services.filter((s) => s.projectId === p.id);
  return (
    !p.url ||
    !s.length ||
    s.some((s) => !s.technology || !s.provider || (!!s.runtime && !s.version))
  );
}
function Status({ project, data }: { project: Project; data: WorkspaceData }) {
  const { summary, loading } = useProjectSummary(project.id);
  if (summary?.observed) return <span className="badge sage">Relevé technique enregistré</span>;
  if (loading) return <span className="badge neutral">Inventaire en cours…</span>;
  if (!summary?.inventoryKnown) return <span className="badge neutral">Inventaire non vérifiable</span>;
  const serviceIds = new Set(
    data.services.filter((s) => s.projectId === project.id).map((s) => s.id),
  );
  const inventories = data.inventories.filter((i) =>
    serviceIds.has(i.serviceId),
  );
  if (needsInfo(project, data.services))
    return (
      <span className="badge warning">
        <span className="status-dot" />À compléter
      </span>
    );
  if (inventories.length)
    return (
      <span className="badge sage">
        <span className="status-dot" />
        Déclaré
      </span>
    );
  return (
    <span className="badge neutral">
      <span className="status-dot" />
      Non inventorié
    </span>
  );
}
type WorkspaceProps = {
  user: { name: string; email: string };
  sessionId: string;
  initialWatch: SecurityWatchSnapshot | null;
};
export function WorkspaceApp(props: WorkspaceProps) {
  return <ProjectRealtime><WorkspaceContent {...props} /></ProjectRealtime>;
}
function WorkspaceContent({ user, sessionId, initialWatch }: WorkspaceProps) {
  const workspace: Workspace = "live";
  const { subscribe } = useProjectRealtime();
  const [ready, setReady] = useState(false),
    [data, setData] = useState<WorkspaceData | null>(null),
    [error, setError] = useState("");
  const [view, setView] = useState<View>(defaultView),
    [query, setQuery] = useState(""),
    [provider, setProvider] = useState(""),
    [clientFilter, setClientFilter] = useState(""),
    [selectedClient, setSelectedClient] = useState<string | null>(null),
    [editClient, setEditClient] = useState<Client | undefined>(),
    [technology, setTechnology] = useState(""),
    [sort, setSort] = useState("severity"),
    [layout, setLayout] = useState<"list" | "grid">("list"),
    [incompleteOnly, setIncompleteOnly] = useState(false);
  const [selected, setSelected] = useState<string | null>(null),
    [detail, setDetail] = useState<ProjectDetail | null>(null);
  const [observationTime, setObservationTime] = useState(Date.now);
  const selectedRef = useRef(selected), workspaceRead = useRef(0), detailRead = useRef(0);
  selectedRef.current = selected;
  const [projectTab, setProjectTab] = useState<ProjectTab>("overview");
  const [overviewUpdateTarget, setOverviewUpdateTarget] = useState<HTMLDivElement | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null),
    [editService, setEditService] = useState<Service | undefined>(),
    [mobileNav, setMobileNav] = useState(false),
    [toast, setToast] = useState(""),
    [actionBusy, setActionBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [projectUpdateState, setProjectUpdateState] = useState<{ projectId: string; state: UpdateState | null; unavailable: boolean } | null>(null);
  const onProjectUpdateState = useCallback((projectId: string, state: UpdateState | null) => setProjectUpdateState(previous => ({ projectId, state: state || (previous?.projectId === projectId ? previous.state : null), unavailable: state === null })), []);
  function notify(message: string) {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 4500);
  }
  useEffect(() => {
    const restoreLocation = () => {
      const params = new URLSearchParams(window.location.search);
      setSelected(params.get("project"));
      setSelectedClient(params.get("project") ? null : params.get("client"));
      setView(params.get("project") ? "sites" : params.get("client") ? "clients" : navigation.find(n => n.id === params.get("view"))?.id || defaultView);
      const unassigned = !params.has("project") && !params.has("client") &&
        params.get("view") === "sites" && params.get("clientFilter") === unassignedClientFilter;
      if (unassigned) {
        setQuery("");
        setProvider("");
        setTechnology("");
        setIncompleteOnly(false);
        setClientFilter(unassignedClientFilter);
      } else {
        setClientFilter(previous => previous === unassignedClientFilter ? "" : previous);
      }
      setProjectTab(projectTabs.find(tab => tab.id === params.get("tab"))?.id || "overview");
      setDialog(null); setMobileNav(false); setError("");
    };
    localStorage.removeItem("vigie.workspace");
    restoreLocation(); setReady(true);
    window.addEventListener("popstate", restoreLocation);
    return () => {
      window.removeEventListener("popstate", restoreLocation);
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);
  const api = useCallback(
    async (path: string, method = "GET", payload?: unknown, options?: { signal?: AbortSignal }) => {
      const response = await fetch(
        `/api/${path}${path.includes("?") ? "&" : "?"}workspace=${workspace}`,
        {
          method,
          signal: options?.signal,
          headers: payload ? { "Content-Type": "application/json" } : undefined,
          body: payload ? JSON.stringify(payload) : undefined,
          cache: "no-store",
        },
      );
      let json;
      try {
        json = await response.json();
      } catch {
        throw new Error("Le serveur n’a pas renvoyé une réponse valide.");
      }
      if (!response.ok) throw Object.assign(new Error(json.error || "L’opération a échoué."), { status: response.status });
      return json;
    },
    [workspace],
  );
  const readWorkspace = useCallback(async (signal?: AbortSignal) => {
    const revision = ++workspaceRead.current;
    const next: WorkspaceData = await api("workspace", "GET", undefined, { signal });
    if (!signal?.aborted && revision === workspaceRead.current) {
      setData(next);
      setSelected(current => current && !next.projects.some(project => project.id === current) ? null : current);
    }
  }, [api]);
  const readDetail = useCallback(async (id: string, signal?: AbortSignal) => {
    const revision = ++detailRead.current;
    const next = await api(`projects/${id}`, "GET", undefined, { signal });
    if (!signal?.aborted && revision === detailRead.current && selectedRef.current === id) setDetail(next);
  }, [api]);
  const refresh = useCallback(async () => {
    await Promise.all([readWorkspace(), selected ? readDetail(selected) : Promise.resolve()]);
  }, [readWorkspace, readDetail, selected]);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    setError("");
    const queue = createRefreshQueue(() => readWorkspace(controller.signal), error => { if (!controller.signal.aborted) setError((error as Error).message); });
    const unsubscribe = subscribe(change => { if (change.workspace) queue.invalidate(["workspace"]); });
    queue.invalidate(["workspace"]);
    return () => { controller.abort(); queue.dispose(); unsubscribe(); };
  }, [readWorkspace, ready, subscribe]);
  useEffect(() => {
    if (!ready || !selected) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setDetail(null);
    setError("");
    const queue = createRefreshQueue(() => readDetail(selected, controller.signal), error => {
      if (controller.signal.aborted) return;
      if ((error as { status?: number }).status === 404) { setSelected(null); setDetail(null); }
      else setError((error as Error).message);
    });
    const unsubscribe = subscribe(change => { if (change.all || change.projects.includes(selected)) queue.invalidate([selected]); });
    const tick = () => { if (document.visibilityState === "visible") setObservationTime(Date.now()); };
    const online = () => { tick(); queue.invalidate([selected]); };
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("online", online);
    tick();
    queue.invalidate([selected]);
    return () => {
      controller.abort(); queue.dispose(); unsubscribe(); window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("online", online);
    };
  }, [readDetail, selected, ready, subscribe]);
  useEffect(() => {
    const keyboard = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (
        e.key === "/" &&
        !/INPUT|TEXTAREA|SELECT/.test(el.tagName) &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, []);
  function go(v: View, updateHistory = true) {
    setView(v);
    if (v === "sites") setClientFilter(previous => previous === unassignedClientFilter ? "" : previous);
    setSelected(null);
    setSelectedClient(null);
    setDialog(null);
    setMobileNav(false);
    setQuery("");
    setError("");
    if (updateHistory && window.location.search !== `?view=${v}`) window.history.pushState({}, "", `/?view=${v}`);
  }
  function openClient(id: string | null) {
    go("clients", false);
    setSelectedClient(id);
    const href = id ? `?client=${encodeURIComponent(id)}` : "?view=clients";
    if (window.location.search !== href) window.history.pushState({}, "", "/" + href);
  }
  function openUnassignedProjects() {
    go("sites", false);
    resetFilters();
    setClientFilter(unassignedClientFilter);
    window.history.pushState({}, "", unassignedProjectsHref);
  }
  function openProject(id: string) {
    setProjectTab("overview");
    setSelected(id);
    setView("sites");
    setError("");
    window.history.pushState(
      {},
      "",
      `/?workspace=${workspace}&project=${id}`,
    );
  }
  function navigateProjectTab(tab: ProjectTab) {
    setProjectTab(tab);
    const params = new URLSearchParams(window.location.search);
    params.set("tab", tab);
    window.history.replaceState({}, "", "/?" + params.toString());
  }
  function changeClientFilter(value: string) {
    setClientFilter(value);
    const params = new URLSearchParams(window.location.search);
    if (value === unassignedClientFilter) {
      window.history.replaceState({}, "", unassignedProjectsHref);
    } else if (params.get("clientFilter") === unassignedClientFilter) {
      params.delete("clientFilter");
      window.history.replaceState({}, "", `/?${params}`);
    }
  }
  function resetFilters() {
    setQuery("");
    setProvider("");
    changeClientFilter("");
    setTechnology("");
    setIncompleteOnly(false);
  }
  async function mutate(
    path: string,
    method: string,
    payload?: unknown,
    message = "Modifications enregistrées.",
  ) {
    await api(path, method, payload);
    await refresh();
    setDialog(null);
    notify(message);
  }
  const projects = data?.projects || [];
  const currentClient = view === "clients" ? data?.clients.find(client => client.id === selectedClient) : undefined;
  const unassignedOnly = clientFilter === unassignedClientFilter;
  const hostingLabels = new Map(projects.map(project => [project.id,
    projectHostingLabels(data?.services.filter(service => service.projectId === project.id) ?? [], data?.publicHosting?.[project.id]),
  ]));
  const providers = [...new Set([...hostingLabels.values()].flatMap(labels => labels.providers))].sort();
  const technologies = [...new Set([...hostingLabels.values()].flatMap(labels => labels.technologies))].sort();
  const filtered = (data?.projects || [])
    .filter((p) => {
      const labels = hostingLabels.get(p.id)!;
      return (
        (!provider || labels.providers.includes(provider)) &&
        (!technology || labels.technologies.includes(technology)) &&
        (!clientFilter ||
          (unassignedOnly
            ? isActiveUnassignedProject(p)
            : p.clientId === clientFilter)) &&
        (!incompleteOnly || needsInfo(p, data!.services)) &&
        [
          p.name,
          p.url,
          p.client,
          p.description,
          ...p.tags,
          ...labels.providers,
          ...labels.technologies,
        ]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase())
      );
    })
    .sort((a, b) =>
      sort === "updated"
        ? b.updatedAt.localeCompare(a.updatedAt)
        : a.name.localeCompare(b.name, "fr"),
    );
  const filterCount =
    Number(!!provider) +
    Number(!!technology) +
    Number(!!clientFilter) +
    Number(incompleteOnly);

  function renderProjectProviders(projectId: string) {
    const providers = hostingLabels.get(projectId)?.providers ?? [];
    return <span className="project-provider-list">{providers.length ? providers.map(name => <ProviderBadge key={name} name={name} />) : <ProviderBadge name="" />}</span>;
  }
  function renderProjects(rows: Project[]) {
    return <ProjectSummaries ids={rows.map(row => row.id)} request={api}>{summaries => {
      const ordered = sort === "severity" ? rows.toSorted((a, b) => compareProjectSeverity(summaries[a.id], summaries[b.id])) : rows;
      return renderProjectsContent(ordered);
    }}</ProjectSummaries>;
  }
  function renderProjectsContent(rows: Project[]) {
    if (!rows.length)
      return (
        <EmptyState
          title={
            data?.projects.length
              ? "Aucun projet ne correspond"
              : "Aucun site enregistré"
          }
          description={
            data?.projects.length
              ? "Essayez d’autres filtres ou une recherche plus large."
              : "Liez un site hébergé ou créez votre premier projet."
          }
          action={
            data?.projects.length ? (
              <button className="button secondary" onClick={resetFilters}>
                Réinitialiser les filtres
              </button>
            ) : (
              <button
                className="button primary"
                onClick={() => setDialog("project")}
              >
                <Plus size={16} />
                Ajouter un projet
              </button>
            )
          }
        />
      );
    if (layout === "grid")
      return (
        <div className="project-grid">
          {rows.map((p) => {
            const mainTechnology = hostingLabels.get(p.id)?.technologies[0] ?? "";
            return (
              <article className="project-card project-card-with-actions" key={p.id}>
                <div className="project-card-head">
                  <TechIcon name={mainTechnology} />
                  <Status project={p} data={data!} />
                </div>
                <h3>
                  <RecordLink href={`/?project=${encodeURIComponent(p.id)}`} onNavigate={() => openProject(p.id)} stretch>
                    {p.name}
                  </RecordLink>
                </h3>
                <span className="subtle">{domain(p.url)}</span>
                <span className="card-client">
                  {p.client || "Client à rattacher"}
                </span>
                <p>{p.description || "Aucune description renseignée."}</p>
                <div className="project-card-footer">
                  {renderProjectProviders(p.id)}
                </div>
                <ProjectListActions project={p} request={api} onOpen={() => openProject(p.id)} layout="card" />
              </article>
            );
          })}
        </div>
      );
    return (
      <div className="table-scroll">
        <table className="project-table">
          <thead>
            <tr>
              <th aria-sort={sort === "name" ? "ascending" : undefined}>
                <button type="button" className="project-sort-button" onClick={() => setSort("name")}>
                  Projet {sort === "name" && <ChevronDown size={11} aria-hidden="true" />}
                </button>
              </th>
              <th>Hébergement</th>
              <th>Client</th>
              <th aria-sort={sort === "severity" ? "descending" : undefined}>
                <button type="button" className="project-sort-button" onClick={() => setSort("severity")} aria-label="Failles connues, trier par gravité">
                  Failles connues {sort === "severity" && <ChevronDown size={11} aria-hidden="true" />}
                </button>
              </th>
              <th>Mise à jour</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const mainTechnology = hostingLabels.get(p.id)?.technologies[0] ?? "";
              return (
                <tr key={p.id} className="record-row">
                  <td>
                    <RecordLink
                      className="project-name-cell"
                      href={`/?project=${encodeURIComponent(p.id)}`}
                      onNavigate={() => openProject(p.id)}
                      stretch
                    >
                      <TechIcon name={mainTechnology} />
                      <span>
                        <strong>
                          {p.name}
                          {p.criticality === "critical" && (
                            <span
                              className="critical-dot"
                              title="Projet critique"
                            />
                          )}
                        </strong>
                        <small>{domain(p.url)}</small>
                      </span>
                    </RecordLink>
                  </td>
                  <td>
                    {renderProjectProviders(p.id)}
                  </td>
                  <td>
                    {p.clientId ? (
                      <RecordLink
                        className="text-button record-secondary"
                        href={`/?client=${encodeURIComponent(p.clientId)}`}
                        onNavigate={() => openClient(p.clientId)}
                      >
                        {p.client}
                      </RecordLink>
                    ) : (
                      <span className="subtle">À rattacher</span>
                    )}
                  </td>
                  <ProjectListActions
                    project={p}
                    request={api}
                    onOpen={() => openProject(p.id)}
                  />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  function renderDetail() {
    if (!detail)
      return error ? (
        <div className="page-error">
          <p>{error}</p>
          <button className="button secondary" onClick={() => go("sites")}>
            <ArrowLeft size={16} />
            Retour au parc
          </button>
        </div>
      ) : (
        <div className="loading">
          <Loader2 className="spin" />
          Ouverture de la fiche…
        </div>
      );
    const p = detail.project;
    const service = detail.services[0];
    const connected = !!(
      detail.hosting?.length ||
      detail.vercel?.length ||
      detail.railway?.length
    );
    return (
      <>
        <button className="back-link" onClick={() => go("sites")}>
          <ArrowLeft size={15} />
          Tous les projets
        </button>
        <div className="detail-heading">
          <div className="detail-identity">
            <TechIcon name={projectHostingLabels(detail.services, publicHosting(detail.routing)).technologies[0] ?? ""} size="large" />
            <div>
              <div className="eyebrow">
                {p.clientId ? (
                  <RecordLink
                    className="text-button"
                    href={`/?client=${encodeURIComponent(p.clientId)}`}
                    onNavigate={() => openClient(p.clientId)}
                  >
                    {p.client}
                  </RecordLink>
                ) : (
                  "CLIENT À RATTACHER"
                )}
              </div>
              <h1>{p.name}</h1>
              <OutLink href={p.url} className="site-url">
                {domain(p.url)}
              </OutLink>
              {p.description.trim() && <p className="project-intro" title={p.description}>{p.description}</p>}
              {(p.criticality !== "standard" || p.tags.length > 0) && (
                <div className="project-header-meta">
                  {p.criticality !== "standard" && (
                    <span className="project-header-criticality">
                      <ShieldCheck size={14} aria-hidden="true" />
                      {p.criticality === "critical" ? "Criticité élevée" : "Projet important"}
                    </span>
                  )}
                  {p.tags.map(tag => <span className="plain-tag" key={tag}>{tag}</span>)}
                </div>
              )}
            </div>
          </div>
          <div className="heading-actions">
            <button
              className="button secondary"
              onClick={() => setDialog("editProject")}
            >
              <Pencil size={15} />
              Modifier
            </button>
          </div>
        </div>
        <div className="project-tabs" role="tablist" aria-label="Rubriques du projet">
          {projectTabs.map((tab, index) => (
            <button
              key={tab.id}
              id={`project-tab-${tab.id}`}
              role="tab"
              aria-selected={projectTab === tab.id}
              aria-controls={`project-panel-${tab.id}`}
              tabIndex={projectTab === tab.id ? 0 : -1}
              onClick={() => navigateProjectTab(tab.id)}
              onKeyDown={(event) => {
                const next = event.key === "ArrowRight" ? (index + 1) % projectTabs.length
                  : event.key === "ArrowLeft" ? (index + projectTabs.length - 1) % projectTabs.length
                  : event.key === "Home" ? 0 : event.key === "End" ? projectTabs.length - 1 : null;
                if (next === null) return;
                event.preventDefault();
                navigateProjectTab(projectTabs[next].id);
                document.getElementById(`project-tab-${projectTabs[next].id}`)?.focus();
              }}
            >{tab.label}</button>
          ))}
        </div>
        <div className="project-content project-tab-panel" id="project-panel-overview" role="tabpanel" aria-labelledby="project-tab-overview" hidden={projectTab !== "overview"} tabIndex={0}>
          <ProjectHealthSummary detail={detail} updates={projectUpdateState?.projectId === p.id ? projectUpdateState.state : undefined} updatesUnavailable={projectUpdateState?.projectId === p.id && projectUpdateState.unavailable} updateActionRef={setOverviewUpdateTarget} />
        </div>
        <div className="project-content project-tab-panel" id="project-panel-technical" role="tabpanel" aria-labelledby="project-tab-technical" hidden={projectTab !== "technical"} tabIndex={0}>
          <section
            className="project-monitoring"
            id="project-technical"
            aria-label="Suivi technique du projet"
          >
            <div className="project-section-title">
              <div>
                <h2>Services et hébergements</h2>
                <p>
                  {connected
                    ? "Versions, déploiements actifs et date du dernier relevé."
                    : "Liez ce projet à son hébergeur pour retrouver ses informations techniques."}
                </p>
              </div>
            </div>
            {!connected && (
              <div className="panel project-connect">
                <Server size={23} />
                <div>
                  <h3>Connecter l’hébergement</h3>
                  <p>
                    Depuis Connexions, sélectionnez le site et rattachez-le à
                    cette fiche.
                  </p>
                </div>
                <button
                  className="button primary"
                  onClick={() => go("connections")}
                >
                  <Link2 size={15} />
                  Ouvrir les connexions
                </button>
              </div>
            )}
            {detail.supabase?.map(({ ref, report }) => <ProjectSupabase key={ref} report={report} />)}
            {detail.neon?.map(({ ref, report }) => <ProjectNeon key={ref} report={report} />)}
            {detail.railwayPostgres !== undefined && <ProjectRailwayPostgres report={detail.railwayPostgres} />}
            {detail.convex !== undefined && <ProjectConvex report={detail.convex} />}
            {detail.vercelInstalled !== undefined && <ProjectVercelInstalled report={detail.vercelInstalled} />}
            <ProjectRouting report={detail.routing} />
            {detail.publicAvailability && <ProjectAvailability {...detail.publicAvailability} />}
            <RailwayMoves key={p.id} projectId={p.id} moves={detail.railwayMoves ?? []} request={api} onRefresh={refresh} />
            <ProjectVersions detail={detail} updates={projectUpdateState?.projectId === p.id ? projectUpdateState.state : undefined} />
            {detail.vercel?.map((item) => (
              <VercelInventoryPanel
                key={`${item.connectionId}:${item.id}`}
                item={item}
                request={api}
                onRefresh={refresh}
              />
            ))}
            {detail.railway?.map((item) => (
              <RailwayInventoryPanel
                key={`${item.connectionId}:${item.id}`}
                item={item}
                request={api}
                onRefresh={refresh}
              />
            ))}
            {detail.hosting
              ?.filter((i) => i.kind === "wordpress" && !productionTargetHeld(detail, "o2switch", i.id))
              .map((installation) => (
                <WordPressInventoryPanel
                  key={installation.id}
                  installation={installation}
                  request={api}
                  onRefresh={refresh}
                />
              ))}
          </section>
          {!!detail.hosting?.length && (
            <details className="panel project-section">
              <summary>
                Dossiers d’hébergement <span>{detail.hosting.length} installation(s)</span>
              </summary>
              <div className="project-hosting-list">
                {detail.hosting.map((installation) => (
                  <div className="project-hosting-item" key={installation.id}>
                    <div>
                      <strong>{installation.connectionName}</strong>
                      <span
                        className={`badge ${installation.missingSince || installation.inspectionError ? "warning" : "sage"}`}
                      >
                        {installation.missingSince
                          ? "Non retrouvée"
                          : installation.inspectionError
                            ? "Lecture à vérifier"
                            : "Rattaché"}
                      </span>
                    </div>
                    <p>{installation.domains.join(", ")}</p>
                    <span>
                      {installationLabels[installation.kind]}
                      {installation.version && ` · ${installation.version}`}
                    </span>
                    <code>{installation.documentRoot}</code>
                    <small>
                      {installation.observedAt
                        ? `Fichiers relevés le ${formatDate(installation.observedAt)}`
                        : "Fichiers non vérifiés"}
                    </small>
                  </div>
                ))}
              </div>
            </details>
          )}
          <details className="panel project-section">
            <summary>
              Environnements et services manuels{" "}
              <span>{detail.services.length} service{detail.services.length > 1 ? "s" : ""}</span>
            </summary>
            <div className="panel-heading">
              <div>
                <h2>Environnements et services manuels</h2>
                <p>Les services et environnements ajoutés à la fiche.</p>
              </div>
              <button
                className="button secondary small"
                onClick={() => setDialog("environment")}
              >
                <Plus size={14} />
                Environnement
              </button>
            </div>
            {detail.environments.map((env) => (
              <div className="environment-block" key={env.id}>
                <div className="environment-head">
                  <span className={`environment-dot ${env.kind}`} />
                  <strong>{env.name}</strong>
                  <span className="environment-kind">
                    {env.kind === "production"
                      ? "Production"
                      : env.kind === "staging"
                        ? "Préproduction"
                        : "Développement"}
                  </span>
                  {env.url && (
                    <OutLink href={env.url} className="env-url">
                      Ouvrir
                    </OutLink>
                  )}
                </div>
                {detail.services
                  .filter((s) => s.environmentId === env.id)
                  .map((s) => (
                    <div className="service-row" key={s.id}>
                      <TechIcon name={s.technology} size="small" />
                      <div className="service-info">
                        <strong>{s.name}</strong>
                        <span>
                          {s.technology || "Technologie à identifier"}
                          {s.runtime &&
                            ` · ${s.runtime}${s.version ? ` ${s.version}` : ""}`}
                        </span>
                      </div>
                      <ProviderBadge name={s.provider} />
                      <button
                        className="icon-button"
                        aria-label={`Modifier ${s.name}`}
                        onClick={() => {
                          setEditService(s);
                          setDialog("editService");
                        }}
                      >
                        <Pencil size={14} />
                      </button>
                    </div>
                  ))}
                {!detail.services.some((s) => s.environmentId === env.id) && (
                  <p className="subtle environment-empty">
                    Aucun service associé.
                  </p>
                )}
              </div>
            ))}
            <button
              className="add-row"
              onClick={() => {
                setEditService(undefined);
                setDialog("service");
              }}
            >
              <Plus size={15} />
              Ajouter un service
            </button>
          </details>
          <ProjectUpdates key={p.id} projectId={p.id} request={api} onState={onProjectUpdateState} detail={detail} observationTime={observationTime} onObservationsRefreshed={readDetail} overviewActionTarget={overviewUpdateTarget}>
            <ProjectMaintenanceSummary detail={detail} updates={projectUpdateState?.projectId === p.id ? projectUpdateState.state : undefined} />
          </ProjectUpdates>
        </div>
        <div className="project-content project-tab-panel" id="project-panel-history" role="tabpanel" aria-labelledby="project-tab-history" hidden={projectTab !== "history"} tabIndex={0}>
          <ActivityPanel
            key={p.id}
            items={detail.activity}
            request={api}
            projectId={p.id}
            onProject={openProject}
            scoped
          />
          <section className="panel project-review">
            <div>
              <h2>Revue de la fiche</h2>
              <p>Validation manuelle des informations du projet.</p>
            </div>
            <div className="review-value">
              <small>Dernière revue manuelle</small>
              <strong>
                {p.reviewedAt ? formatDate(p.reviewedAt) : "Pas encore relue"}
              </strong>
            </div>
            <button
              className="button secondary"
              disabled={actionBusy}
              onClick={async () => {
                setActionBusy(true);
                try {
                  await mutate(
                    `projects/${p.id}/review`,
                    "POST",
                    {},
                    "Revue de la documentation enregistrée.",
                  );
                } catch (e) {
                  notify((e as Error).message);
                } finally {
                  setActionBusy(false);
                }
              }}
            >
              {actionBusy ? (
                <Loader2 size={15} className="spin" />
              ) : (
                <CheckCheck size={15} />
              )}
              Marquer comme relue
            </button>
          </section>
        </div>
      </>
    );
  }

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileNav ? "mobile-open" : ""}`}>
        <div className="sidebar-brand">
          <Logo />
          <button
            className="icon-button mobile-close"
            aria-label="Fermer le menu"
            onClick={() => setMobileNav(false)}
          >
            <X size={19} />
          </button>
        </div>
        <div className="workspace-switch">
          <span className="workspace-avatar">V</span>
          <div>
            <strong>Parc web</strong>
            <small>Équipe interne</small>
          </div>
          <span className="version-badge">V1</span>
        </div>
        <div className="nav-section-label">ESPACE DE TRAVAIL</div>
        <nav className="main-nav" aria-label="Navigation principale">
          {navigation.map((n) => (
            <button
              key={n.id}
              className={view === n.id ? "active" : ""}
              onClick={() => go(n.id)}
            >
              <n.icon size={18} />
              <span>{n.label}</span>
              {n.id === "sites" && data && (
                <span className="nav-count">{projects.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="nav-section-label provider-label">
          HÉBERGEMENTS <span>{providers.length}</span>
        </div>
        <nav className="provider-nav" aria-label="Filtrer par hébergeur">
          {providers.slice(0, 5).map((p) => (
            <button
              key={p}
              className={view === "sites" && provider === p ? "active" : ""}
              onClick={() => {
                go("sites");
                setProvider(p);
              }}
            >
              <ProviderBadge name={p} />
              <span>
                {
                  projects.filter((a) => hostingLabels.get(a.id)?.providers.includes(p)).length
                }
              </span>
            </button>
          ))}
          {!providers.length && (
            <p className="sidebar-placeholder">
              Vos hébergeurs apparaîtront ici.
            </p>
          )}
        </nav>
        <div className="sidebar-bottom">
          <div className="local-profile">
            <span className="profile-avatar">
              <UserRound size={17} />
            </span>
            <div>
              <strong>{user.name || user.email}</strong>
              <span title={user.email}>{user.email}</span>
            </div>
            <button
              className="icon-button"
              title="Se déconnecter"
              aria-label="Se déconnecter"
              onClick={async () => {
                const result = await authClient.signOut();
                if (result.error) {
                  notify("La déconnexion a échoué. Réessayez.");
                  return;
                }
                try { sessionStorage.removeItem(securityWatchCacheKey); } catch { /* Storage may be disabled. */ }
                window.location.assign("/connexion");
              }}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      {mobileNav && (
        <button
          className="sidebar-overlay"
          aria-label="Fermer la navigation"
          onClick={() => setMobileNav(false)}
        />
      )}
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button
              className="icon-button mobile-menu"
              aria-label="Ouvrir le menu"
              onClick={() => setMobileNav(true)}
            >
              <Menu size={19} />
            </button>
            <span>Mon espace</span>
            <ChevronRight size={13} />
            <strong>{selected ? "Fiche projet" : titles[view].title}</strong>
          </div>
          <div className="topbar-actions">
            <ThemeToggle />
            <span className="top-avatar" title={user.email}>
              {initial(user.name || user.email)}
            </span>
          </div>
        </header>
        <main className="main-content">
          {(view === "sites" || view === "clients" || view === "security") && <ProjectRealtimeStatus />}
          {error && !selected && (
            <div className="error-banner" role="alert">
              {error}
              <button
                className="text-button"
                onClick={() => refresh().catch((e) => setError(e.message))}
              >
                Réessayer
              </button>
            </div>
          )}
          {ready && view === "security" && !selected ? (
            <SecurityWatchPanel key={sessionId} sessionId={sessionId} initialWatch={initialWatch} request={api} onProject={openProject} />
          ) : !data && !error ? (
            <div className="loading">
              <Loader2 size={23} className="spin" />
              Chargement de votre espace…
            </div>
          ) : (
            data && (
              <>
                {selected ? (
                  renderDetail()
                ) : (
                  <>
                    {!currentClient && (
                      <div className="page-heading">
                        <div>
                          <div className="eyebrow">{titles[view].kicker}</div>
                          <h1>{titles[view].title}</h1>
                          <p>{titles[view].description}</p>
                        </div>
                        <div className="heading-actions">
                          {view === "clients" && (
                            <button
                              className="button primary"
                              onClick={() => {
                                setEditClient(undefined);
                                setDialog("client");
                              }}
                            >
                              <Plus size={17} />
                              Ajouter un client
                            </button>
                          )}
                          {view === "sites" && (
                            <>
                              <button
                                className="button primary"
                                onClick={() => setDialog("project")}
                              >
                                <Plus size={17} />
                                Ajouter un projet
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                    {view === "clients" && (
                      <ClientsPanel
                        data={data}
                        client={currentClient}
                        onSelect={openClient}
                        onCreate={() => {
                          setEditClient(undefined);
                          setDialog("client");
                        }}
                        onEdit={(client) => {
                          setEditClient(client);
                          setDialog("editClient");
                        }}
                        onProject={openProject}
                        onAddProject={() => setDialog("project")}
                        onLinkProject={() => setDialog("linkClientProject")}
                        onUnassignedProjects={openUnassignedProjects}
                        renderProviders={renderProjectProviders}
                      />
                    )}
                    {view === "sites" && (
                      <section className="panel sites-panel">
                        <div className="sites-tabs">
                          <span className="sites-list-label">
                            {unassignedOnly ? "Projets à rattacher" : "Tous les projets"}{" "}
                            <span className="badge neutral">
                              {unassignedOnly ? filtered.length : projects.length}
                            </span>
                          </span>
                          <div className="project-list-controls">
                            <label className="sort-select">
                              Trier par
                              <select value={sort} onChange={event => setSort(event.target.value)} aria-label="Ordre de tri">
                                <option value="severity">Gravité des failles</option>
                                <option value="name">Nom du projet</option>
                                <option value="updated">Dernière modification</option>
                              </select>
                            </label>
                            <div className="view-toggle">
                              <button
                                className={layout === "list" ? "active" : ""}
                                aria-label="Vue liste"
                                onClick={() => setLayout("list")}
                              >
                                <List size={16} />
                              </button>
                              <button
                                className={layout === "grid" ? "active" : ""}
                                aria-label="Vue cartes"
                                onClick={() => setLayout("grid")}
                              >
                                <LayoutGrid size={16} />
                              </button>
                            </div>
                          </div>
                        </div>
                        <div className="filter-toolbar">
                          <div className="search-input">
                            <Search size={17} />
                            <input
                              ref={searchRef}
                              aria-label="Rechercher dans les projets"
                              placeholder="Rechercher un projet, un client, une URL…"
                              value={query}
                              onChange={(e) => setQuery(e.target.value)}
                            />
                            {query ? (
                              <button
                                className="icon-button"
                                aria-label="Effacer la recherche"
                                onClick={() => setQuery("")}
                              >
                                <X size={13} />
                              </button>
                            ) : (
                              <kbd>/</kbd>
                            )}
                          </div>
                          <select
                            aria-label="Filtrer par hébergeur"
                            value={provider}
                            onChange={(e) => setProvider(e.target.value)}
                          >
                            <option value="">Tous les hébergeurs</option>
                            {providers.map((p) => (
                              <option key={p}>{p}</option>
                            ))}
                          </select>
                          <select
                            aria-label="Filtrer par technologie"
                            value={technology}
                            onChange={(e) => setTechnology(e.target.value)}
                          >
                            <option value="">Toutes les technologies</option>
                            {technologies.map((t) => (
                              <option key={t}>{t}</option>
                            ))}
                          </select>
                          <select
                            aria-label="Filtrer par client"
                            value={clientFilter}
                            onChange={(e) => changeClientFilter(e.target.value)}
                          >
                            <option value="">Tous les clients</option>
                            <option value={unassignedClientFilter}>À rattacher</option>
                            {data.clients.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                          <button
                            className={`filter-toggle ${incompleteOnly ? "selected" : ""}`}
                            title="Afficher les fiches à compléter"
                            aria-label="Fiches à compléter uniquement"
                            aria-pressed={incompleteOnly}
                            onClick={() => setIncompleteOnly(!incompleteOnly)}
                          >
                            <SlidersHorizontal size={16} />
                          </button>
                        </div>
                        {filterCount > 0 && (
                          <div className="active-filters">
                            <span>
                              {filterCount} filtre{filterCount > 1 ? "s" : ""}{" "}
                              actif{filterCount > 1 ? "s" : ""}
                            </span>
                            {incompleteOnly && (
                              <span className="badge warning">
                                Fiches à compléter
                              </span>
                            )}
                            <button
                              className="text-button"
                              onClick={resetFilters}
                            >
                              Réinitialiser
                              <X size={12} />
                            </button>
                          </div>
                        )}
                        {renderProjects(filtered)}
                        <div className="table-footer">
                          <span>
                            {filtered.length} projet
                            {filtered.length > 1 ? "s" : ""} affiché
                            {filtered.length > 1 ? "s" : ""}
                          </span>
                        </div>
                      </section>
                    )}
                    {view === "backup" && (
                      <BackupsPanel request={api} projects={data.projects} onProject={openProject} />
                    )}
                    {view === "activity" && (
                      <ActivityPanel
                        items={data.activity}
                        request={api}
                        allProjects={data.projects}
                        onProject={openProject}
                      />
                    )}
                    {view === "connections" && (
                      <ConnectionsPanel
                        request={api}
                        projects={data.projects}
                        onProject={openProject}
                        onRefresh={refresh}
                      />
                    )}
                  </>
                )}
              </>
            )
          )}
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check size={17} />
          {toast}
          <button
            className="icon-button"
            aria-label="Fermer la notification"
            onClick={() => setToast("")}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {dialog === "project" && (
        <Modal
          title="Ajouter un projet"
          description="Comment souhaitez-vous ajouter ce projet au parc ?"
          onClose={() => setDialog(null)}
        >
          <div className="project-choices">
            <button onClick={() => setDialog("existingProject")}>
              <span className="project-choice-icon">
                <Link2 size={23} />
              </span>
              <span>
                <strong>Lier un projet existant</strong>
                <small>
                  Retrouvez un site déjà hébergé sur o2switch, Vercel ou
                  Railway.
                </small>
              </span>
              <ChevronRight size={19} />
            </button>
            <button onClick={() => setDialog("manualProject")}>
              <span className="project-choice-icon">
                <Plus size={23} />
              </span>
              <span>
                <strong>Créer un projet de zéro</strong>
                <small>
                  Créez une fiche pour un nouveau projet, puis complétez ses
                  informations.
                </small>
              </span>
              <ChevronRight size={19} />
            </button>
          </div>
        </Modal>
      )}
      {dialog === "existingProject" && (
        <ExistingProjectForm
          request={api}
          onBack={() => setDialog("project")}
          onClose={() => setDialog(null)}
          onConnections={() => go("connections")}
          onAdded={async (id, alreadyFollowed) => {
            const clientId =
              view === "clients"
                ? selectedClient
                : unassignedOnly
                  ? null
                  : clientFilter;
            if (clientId && !alreadyFollowed)
              await api(`projects/${id}`, "PATCH", { clientId });
            await refresh();
            setDialog(null);
            openProject(id);
            notify("Projet ouvert dans votre parc.");
          }}
        />
      )}
      {dialog === "manualProject" && (
        <ProjectForm
          onBack={() => setDialog("project")}
          clients={data?.clients || []}
          defaultClientId={
            view === "clients"
              ? selectedClient || undefined
              : unassignedOnly
                ? undefined
                : clientFilter || undefined
          }
          onCreateClient={async (input) => {
            const client = await api("clients", "POST", input);
            await refresh();
            return client;
          }}
          onClose={() => setDialog(null)}
          onSubmit={async (input) => {
            const p = await api("projects", "POST", input);
            setDialog(null);
            await refresh();
            openProject(p.id);
            notify("Projet ajouté à votre parc.");
          }}
        />
      )}
      {dialog === "editProject" && detail && (
        <ProjectForm
          project={detail.project}
          clients={data?.clients || []}
          onCreateClient={async (input) => {
            const client = await api("clients", "POST", input);
            await refresh();
            return client;
          }}
          onClose={() => setDialog(null)}
          onSubmit={(input) =>
            mutate(`projects/${detail.project.id}`, "PATCH", input)
          }
        />
      )}
      {(dialog === "client" || dialog === "editClient") && (
        <ClientForm
          client={dialog === "editClient" ? editClient : undefined}
          onClose={() => setDialog(null)}
          onSubmit={async (input) => {
            const client = await api(
              dialog === "editClient" ? `clients/${editClient!.id}` : "clients",
              dialog === "editClient" ? "PATCH" : "POST",
              input,
            );
            await refresh();
            openClient(client.id);
            notify("Fiche client enregistrée.");
          }}
        />
      )}
      {dialog === "linkClientProject" &&
        data &&
        data.clients.some((c) => c.id === selectedClient) && (
          <LinkClientProjectForm
            client={data.clients.find((c) => c.id === selectedClient)!}
            projects={data.projects}
            onClose={() => setDialog(null)}
            onSubmit={(input) =>
              mutate(
                `projects/${input.projectId}`,
                "PATCH",
                { clientId: selectedClient },
                "Site rattaché au client.",
              )
            }
          />
        )}
      {dialog === "environment" && detail && (
        <EnvironmentForm
          onClose={() => setDialog(null)}
          onSubmit={(input) =>
            mutate(
              `projects/${detail.project.id}/environments`,
              "POST",
              input,
              "Environnement ajouté.",
            )
          }
        />
      )}
      {(dialog === "service" || dialog === "editService") && detail && (
        <ServiceForm
          detail={detail}
          service={dialog === "editService" ? editService : undefined}
          onClose={() => setDialog(null)}
          onSubmit={(input) =>
            mutate(
              dialog === "editService"
                ? `services/${editService!.id}`
                : `projects/${detail.project.id}/services`,
              dialog === "editService" ? "PATCH" : "POST",
              input,
              "Service enregistré.",
            )
          }
        />
      )}
    </div>
  );
}
