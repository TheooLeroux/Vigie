import { auditActor } from "./audit-context";
import { randomUUID } from "node:crypto";
import { ApiError } from "./http";
import { clientSchema } from "./validation";
import type {
  Workspace,
  Project,
  Service,
  Environment,
  Access,
  Resource,
  Inventory,
  Component,
  Activity,
  WorkspaceData,
  ProjectDetail,
  Client,
} from "./types";
import type { ParsedComponent } from "./inventory";

type Table =
  | "clients"
  | "projects"
  | "environments"
  | "services"
  | "accesses"
  | "resources"
  | "inventories"
  | "components"
  | "activity";
type Stored = {
  id: string;
  workspace: string;
  project_id: string | null;
  data: string;
};
export { database, transaction } from "./storage";
import { database, transaction } from "./storage";
function clientKey(name: string) {
  return name
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("fr");
}
export async function list<T>(
  table: Table,
  workspace: Workspace,
  projectId?: string,
): Promise<T[]> {
  const rows = (projectId
    ? (await database()
        .prepare(`SELECT data FROM ${table} WHERE workspace=? AND project_id=?`)
        .all(workspace, projectId))
    : (await database()
        .prepare(`SELECT data FROM ${table} WHERE workspace=?`)
        .all(workspace))) as unknown as { data: string }[];
  return rows.map((r) => JSON.parse(r.data));
}
export async function get<T>(
  table: Table,
  id: string,
  workspace: Workspace,
): Promise<T | null> {
  const row = (await database()
    .prepare(`SELECT * FROM ${table} WHERE id=? AND workspace=?`)
    .get(id, workspace)) as Stored | undefined;
  return row ? JSON.parse(row.data) : null;
}
export async function save<T extends { id: string }>(
  table: Table,
  workspace: Workspace,
  data: T,
  projectId: string | null = null,
): Promise<T> {
  if (table === "clients") {
    const client = data as unknown as Client;
    (await database()
      .prepare(
        "INSERT INTO clients(id,workspace,name_key,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,name_key=excluded.name_key WHERE clients.workspace=excluded.workspace",
      )
      .run(
        client.id,
        workspace,
        clientKey(client.name),
        JSON.stringify(client),
      ));
    return data;
  }
  if (table === "projects") {
    const project = data as unknown as Project;
    const client = project.clientId
      ? (await get<Client>("clients", project.clientId, workspace))
      : null;
    if (project.clientId && !client)
      throw new ApiError("Client introuvable.", 404);
    project.clientId = client?.id || null;
    project.client = client?.name || "";
    (await database()
      .prepare(
        "INSERT INTO projects(id,workspace,project_id,client_id,data) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,client_id=excluded.client_id WHERE projects.workspace=excluded.workspace",
      )
      .run(
        project.id,
        workspace,
        projectId,
        project.clientId,
        JSON.stringify(project),
      ));
    return data;
  }
  (await database()
    .prepare(
      `INSERT INTO ${table}(id,workspace,project_id,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE ${table}.workspace=excluded.workspace`,
    )
    .run(data.id, workspace, projectId, JSON.stringify(data)));
  return data;
}
export async function remove(table: Table, id: string, workspace: Workspace) {
  (await database()
    .prepare(`DELETE FROM ${table} WHERE id=? AND workspace=?`)
    .run(id, workspace));
}
export async function requireProject(id: string, workspace: Workspace): Promise<Project> {
  const p = (await get<Project>("projects", id, workspace));
  if (!p) throw new ApiError("Projet introuvable.", 404);
  return p;
}
export async function createClient(
  workspace: Workspace,
  input: ReturnType<typeof clientSchema.parse>,
): Promise<Client> {
  if (
    (await list<Client>("clients", workspace)).some(
      (c) => clientKey(c.name) === clientKey(input.name),
    )
  )
    throw new ApiError(
      "Un client porte déjà ce nom. Sélectionnez sa fiche existante.",
      409,
    );
  const now = new Date().toISOString();
  const client = (await save<Client>("clients", workspace, {
    ...input,
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
  }));
  (await log(workspace, "client.created", `Client « ${client.name} » ajouté.`));
  return client;
}
export async function updateClient(
  workspace: Workspace,
  id: string,
  input: Partial<ReturnType<typeof clientSchema.parse>>,
) {
  const current = (await get<Client>("clients", id, workspace));
  if (!current) throw new ApiError("Client introuvable.", 404);
  if (
    input.name &&
    (await list<Client>("clients", workspace)).some(
      (c) => c.id !== id && clientKey(c.name) === clientKey(input.name!),
    )
  )
    throw new ApiError("Un client porte déjà ce nom.", 409);
  const client = (await save<Client>("clients", workspace, {
    ...current,
    ...input,
    updatedAt: new Date().toISOString(),
  }));
  for (const project of (await list<Project>("projects", workspace)).filter(
    (p) => p.clientId === id,
  )) {
    (await save("projects", workspace, { ...project, client: client.name }));
  }
  (await log(workspace, "client.updated", `Fiche client « ${client.name} » modifiée.`));
  return client;
}
export async function resolveProjectClient(
  workspace: Workspace,
  input: { clientId?: string | null; client?: string },
): Promise<Pick<Project, "clientId" | "client">> {
  if (input.clientId) {
    const client = (await get<Client>("clients", input.clientId, workspace));
    if (!client) throw new ApiError("Client introuvable.", 404);
    return { clientId: client.id, client: client.name };
  }
  // Name-based CSV/JSON imports reuse the same client; interactive forms use its ID.
  if (input.client?.trim()) {
    const client =
      (await list<Client>("clients", workspace)).find(
        (c) => clientKey(c.name) === clientKey(input.client!),
      ) || (await createClient(workspace, clientSchema.parse({ name: input.client })));
    return { clientId: client.id, client: client.name };
  }
  return { clientId: null, client: "" };
}
export async function log(
  workspace: Workspace,
  action: string,
  detail: string,
  projectId: string | null = null,
  collectionId?: string,
  targetId?: string,
) {
  const project = projectId
    ? (await get<Project>("projects", projectId, workspace))
    : null;
  if (project)
    (await save<Project>("projects", workspace, {
      ...project,
      updatedAt: new Date().toISOString(),
    }));
  (await save<Activity>(
    "activity",
    workspace,
    {
      actorName: auditActor()?.name,
      actorEmail: auditActor()?.email,
      collectionId,
      targetId,
      id: randomUUID(),
      projectId,
      projectName: project?.name || "Espace de travail",
      action,
      detail,
      createdAt: new Date().toISOString(),
    },
    projectId,
  ));
}
export async function createProject(
  workspace: Workspace,
  input: Omit<
    Project,
    "id" | "createdAt" | "updatedAt" | "reviewedAt" | "clientId"
  > & {
    clientId?: string | null;
    technology?: string;
    provider?: string;
    runtime?: string;
    version?: string;
    repository?: string;
  },
): Promise<Project> {
  const { technology, provider, runtime, version, repository, ...fields } =
    input;
  const now = new Date().toISOString();
  const p = (await save<Project>("projects", workspace, {
    ...fields,
    ...(await resolveProjectClient(workspace, fields)),
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    reviewedAt: null,
  }));
  const env = (await save<Environment>(
    "environments",
    workspace,
    {
      id: randomUUID(),
      projectId: p.id,
      name: "Production",
      kind: "production",
      url: p.url,
    },
    p.id,
  ));
  (await save<Service>(
    "services",
    workspace,
    {
      id: randomUUID(),
      projectId: p.id,
      environmentId: env.id,
      name: "Site principal",
      kind: "web",
      technology: technology || "",
      provider: provider || "",
      url: p.url,
      repository: repository || "",
      runtime: runtime || "",
      version: version || "",
    },
    p.id,
  ));
  (await log(workspace, "project.created", "Projet ajouté à l’inventaire.", p.id));
  return p;
}
export const visibleActivity = "COALESCE(json_extract(data,'$.action'),'') NOT IN ('updates.assessment_started', 'updates.assessed', 'updates.assessment_deferred')";
// Never expose raw runner output from failed assessments. Classify known
// failures with fixed, searchable guidance, including historical records.
export const activityDetail = `CASE WHEN json_extract(data,'$.action')='updates.assessment_failed' THEN CASE
  WHEN json_extract(data,'$.detail') LIKE '%Le client Tailscale n’est pas connecté%' AND json_extract(data,'$.detail') LIKE '%Aucun parent stable compatible%' THEN 'Tailscale · connexion ou version du client non confirmée. Dépendances · aucune version parente compatible trouvée pour un autre service.'
  WHEN json_extract(data,'$.detail') LIKE '%Le client Tailscale n’est pas connecté · service non démarré.%' THEN 'Tailscale · le service ne signale pas un état actif.'
  WHEN json_extract(data,'$.detail') LIKE '%Le client Tailscale n’est pas connecté · instance hors ligne.%' THEN 'Tailscale · instance hors ligne.'
  WHEN json_extract(data,'$.detail') LIKE '%Le client Tailscale n’est pas connecté%' THEN 'Tailscale · connexion ou version du client non confirmée.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · version du client non attestée.%' THEN 'Tailscale · version du client non attestée.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · état des pairs non vérifiable.%' THEN 'Tailscale · état des pairs non vérifiable.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · identité ou adresses du client non vérifiables.%' THEN 'Tailscale · identité ou adresses du client non vérifiables.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · état du client non vérifiable.%' OR json_extract(data,'$.detail') LIKE '%Tailscale · état de connexion non vérifiable.%' THEN 'Tailscale · état de connexion non vérifiable.'
  WHEN json_extract(data,'$.detail') LIKE '%Aucun parent stable compatible%' THEN 'Dépendances · aucune version parente stable compatible trouvée parmi les versions examinées.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · versions GitHub ·%Quota GitHub épuisé.%' THEN 'Tailscale · quota GitHub épuisé sur le serveur de bilan. Attendez son renouvellement.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · versions GitHub · HTTP 403.%' THEN 'Tailscale · HTTP 403 sur les versions GitHub. Vérifiez le quota et les droits de lecture du serveur.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · authentification Docker · HTTP 403.%' THEN 'Tailscale · HTTP 403 sur le service d’authentification Docker.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · manifeste Docker · HTTP 403.%' THEN 'Tailscale · HTTP 403 sur la lecture du manifeste Docker.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · versions GitHub ·%' THEN 'Tailscale · lecture des versions GitHub impossible. Vérifiez le quota et les droits de lecture du serveur.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · authentification Docker ·%' THEN 'Tailscale · authentification Docker refusée ou interrompue. Vérifiez l’accès au service de jetons.'
  WHEN json_extract(data,'$.detail') LIKE '%Tailscale · manifeste Docker ·%' THEN 'Tailscale · lecture du manifeste Docker impossible. Vérifiez la disponibilité du registre.'
  WHEN json_extract(data,'$.detail') LIKE '%registre officiel refuse la lecture de l’image (403)%' THEN 'Image · HTTP 403. Ancien diagnostic sans précision sur le service ayant refusé la lecture.'
  WHEN json_extract(data,'$.detail') LIKE '%contrôle WordPress%command_failed%' THEN 'Échec de l’inspection WordPress (command_failed). Vérifiez PHP et WP-CLI dans le journal local.'
  WHEN json_extract(data,'$.detail') LIKE '%production Vercel a changé%' OR json_extract(data,'$.detail') LIKE '%ne décrit plus la production Vercel%' THEN 'Vercel · le déploiement a changé. Attendez son nouvel inventaire avant de relancer le bilan.'
  WHEN json_extract(data,'$.detail') LIKE '%Réponse de l’agent WordPress en attente%' OR json_extract(data,'$.detail') LIKE '%Agent WordPress sans signal%' THEN 'Agent WordPress sans réponse. Vérifiez le dernier signal signé, la tâche cron PHP et les opérations en cours.'
  WHEN json_extract(data,'$.detail') LIKE '%Le contrôle Railway a expiré.%' THEN 'Observation Railway expirée. Actualisez les services du projet puis relancez le bilan.'
  WHEN json_extract(data,'$.detail') LIKE '%Aucune version admissible pour @types/node.%' THEN 'Vérifiez les types Node verrouillés et la version de Node du constructeur.'
  WHEN json_extract(data,'$.detail') LIKE '%constructeur actif NIXPACKS%' THEN 'Railway utilise NIXPACKS en production. Vérifiez la migration vers RAILPACK.'
  WHEN json_extract(data,'$.detail') LIKE '%source ou la branche du déploiement actif%' THEN 'Railway ne confirme pas la source Git. Vérifiez le reçu du déploiement actif.'
  WHEN json_extract(data,'$.detail') LIKE '%source de ce déploiement statique%' THEN 'Vérifiez le dépôt et le commit de la production statique Vercel.'
  WHEN json_extract(data,'$.detail') LIKE '%runtime Node restent suspendues%' THEN 'Utilisez le contrôle des dépendances hébergées sur Vercel. Le runtime Node est géré séparément.'
  WHEN json_extract(data,'$.detail') LIKE '%sortie hébergée contient%' THEN 'Vérifiez les fonctions et le routage du site avant le bilan statique.'
  WHEN json_extract(data,'$.detail') LIKE '%configuration Vercel personnalisée%' THEN 'Vérifiez les règles de routage et la commande de build Vercel.'
  WHEN json_extract(data,'$.detail') LIKE '%process_limit%' THEN 'Agent WordPress · limite de processus atteinte. Vérifiez les tâches PHP et les ressources disponibles.'
  WHEN json_extract(data,'$.detail') LIKE '%ERR_PNPM_UNSUPPORTED_ENGINE%' THEN 'pnpm · version de Node ou du gestionnaire incompatible avec le projet.'
  WHEN json_extract(data,'$.detail') LIKE '%Préparation arrêtée pour%' THEN 'Préparation interrompue. Vérifiez les contraintes de chaque service du dépôt dans le bilan.'
  WHEN json_extract(data,'$.detail') LIKE '%Vérification du runtime indisponible%' THEN 'Runtime Node non vérifiable avant publication. Contrôlez la version active du service.'
  WHEN json_extract(data,'$.detail') LIKE '%étape docker a échoué%' THEN 'Environnement de test Docker en échec. Consultez le journal du bilan.'
  WHEN json_extract(data,'$.detail') LIKE '%configuration a changé pendant le bilan%' THEN 'Configuration modifiée pendant le bilan. Actualisez le relevé.'
  WHEN json_extract(data,'$.detail') LIKE '%GitHub Actions%' THEN 'Lancement du bilan GitHub Actions non confirmé.'
  ELSE 'Consultez le bilan dans la fiche du projet.' END ELSE json_extract(data,'$.detail') END`;

export function readActivity({ data, detail }: { data: string; detail: string }) {
  return { ...JSON.parse(data) as Activity, detail };
}

async function recentActivity(workspace: Workspace, projectId?: string) {
  const rows = await database().prepare(`SELECT data, ${activityDetail} AS detail FROM activity WHERE workspace=? AND ${visibleActivity}` + (projectId ? " AND project_id=?" : "") + " ORDER BY json_extract(data,'$.createdAt') DESC,id DESC LIMIT 100").all(workspace, ...(projectId ? [projectId] : [])) as Parameters<typeof readActivity>[0][];
  return rows.map(readActivity);
}
export async function workspaceData(workspace: Workspace): Promise<WorkspaceData> {
  return {
    clients: (await list<Client>("clients", workspace)).sort((a, b) =>
      a.name.localeCompare(b.name, "fr"),
    ),
    projects: (await list<Project>("projects", workspace)).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    ),
    services: (await list<Service>("services", workspace)),
    environments: (await list<Environment>("environments", workspace)),
    resources: (await list<Resource>("resources", workspace)),
    accesses: (await list<Access>("accesses", workspace)),
    inventories: (await list<Inventory>("inventories", workspace)).sort((a, b) =>
      b.collectedAt.localeCompare(a.collectedAt),
    ),
    activity: await recentActivity(workspace),
  };
}
export async function projectDetail(id: string, workspace: Workspace): Promise<ProjectDetail> {
  const project = (await requireProject(id, workspace));
  const inventories = (await list<Inventory>("inventories", workspace, id)).sort(
    (a, b) => b.collectedAt.localeCompare(a.collectedAt),
  );
  const latest = new Map<string, string>();
  for (const i of inventories)
    if (!latest.has(i.serviceId)) latest.set(i.serviceId, i.id);
  const latestIds = new Set(latest.values());
  return {
    project,
    services: (await list<Service>("services", workspace, id)),
    environments: (await list<Environment>("environments", workspace, id)),
    accesses: (await list<Access>("accesses", workspace, id)),
    resources: (await list<Resource>("resources", workspace)).filter((r) =>
      r.projectIds.includes(id),
    ),
    inventories,
    components: (await list<Component>("components", workspace, id)).filter((c) =>
      latestIds.has(c.inventoryId),
    ),
    activity: await recentActivity(workspace, id),
  };
}
export async function saveInventory(
  workspace: Workspace,
  serviceId: string,
  source: Inventory["source"],
  filename: string,
  commitRef: string,
  components: ParsedComponent[],
) {
  const service = (await get<Service>("services", serviceId, workspace));
  if (!service) throw new ApiError("Service introuvable.", 404);
  return (await transaction(async () => {
    const inventory = (await save<Inventory>(
      "inventories",
      workspace,
      {
        id: randomUUID(),
        serviceId,
        source,
        filename,
        commitRef,
        collectedAt: new Date().toISOString(),
        componentCount: components.length,
      },
      service.projectId,
    ));
    for (const component of components)
      (await save<Component>(
        "components",
        workspace,
        { ...component, id: randomUUID(), inventoryId: inventory.id },
        service.projectId,
      ));
    (await log(
      workspace,
      "inventory.imported",
      `${components.length} composants ${source === "manual" ? "déclarés" : "importés"} pour ${service.name}.`,
      service.projectId,
    ));
    return inventory;
  }));
}
