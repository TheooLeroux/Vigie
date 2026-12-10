import type { BackupComponent, BackupGroup } from "@/lib/backups";
import type { Project, Service } from "@/lib/types";

export const scopes = {
  all: "Tous les sites pris en charge",
  vercel: "Tous les sites Vercel liés",
  wordpress: "Tous les sites WordPress liés",
  nes: "NES App",
  bilan: "Mon bilan Prévention",
  francofil: "Francofil App",
};

const componentLabels: Record<BackupComponent, string> = {
  sources: "Fichiers du déploiement",
  prebuilt: "Artefact de publication",
  "public-ui": "Pages et ressources publiques (copie partielle)",
  postgres: "Base PostgreSQL",
  objects: "Objets du stockage",
  "objects-partial": "Objets disponibles (stockage incomplet)",
};

export function sourceLabel(source: BackupGroup) {
  const [provider, , component] = source.id.split(":");
  if (component) return componentLabels[component as BackupComponent] ?? source.projectName;
  if (provider === "o2switch") return "Site o2switch · " + source.projectName;
  if (provider === "vercel") return "Site Vercel";
  return "Archive du projet";
}

type CatalogProject = { id: string; name: string; project?: Project; sources: BackupGroup[] };

export function backupHost(entry: CatalogProject, services: Service[], publicProvider?: string) {
  if (publicProvider) return publicProvider;
  const projectServices = services.filter(service => service.projectId === entry.project?.id && service.provider);
  const webHost = projectServices.find(service => service.kind === "web")?.provider;
  if (webHost) return webHost;
  for (const source of entry.sources) {
    const [provider] = source.id.split(":");
    if (provider === "vercel") return "Vercel";
    if (provider === "railway") return "Railway";
    if (provider === "o2switch") return "o2switch";
  }
  return projectServices.find(service => service.kind === "api")?.provider;
}

export function catalogProjects(groups: BackupGroup[], projects: Project[]) {
  const known = new Map(projects.map(project => [project.id, project]));
  const entries = new Map<string, CatalogProject>();
  for (const project of projects) {
    if (project.lifecycle === "active") {
      entries.set(project.id, { id: project.id, name: project.name, project, sources: [] });
    }
  }
  for (const source of groups) {
    const id = source.projectId ?? source.id;
    const project = source.projectId ? known.get(source.projectId) : undefined;
    const entry = entries.get(id) ?? { id, name: project?.name ?? source.projectName, project, sources: [] };
    entry.sources.push(source);
    entries.set(id, entry);
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

function normalize(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

export function matchesSearch(entry: CatalogProject, text: string) {
  const fields = [entry.name, entry.project?.url, entry.project?.client];
  for (const source of entry.sources) fields.push(source.projectName, sourceLabel(source));
  const haystack = normalize(fields.join(" "));
  return normalize(text).split(/\s+/).every(word => haystack.includes(word));
}

type ArchiveRow = { source: BackupGroup; copy?: BackupGroup["backups"][number] };

export function backupHistory(sources: BackupGroup[]) {
  const slots = new Map<string, ArchiveRow[]>();
  function add(slot: string, row: ArchiveRow) {
    const rows = slots.get(slot) ?? [];
    rows.push(row);
    slots.set(slot, rows);
  }
  for (const source of sources) {
    for (const copy of source.backups) add(copy.slot, { source, copy });
    if (!source.backups.some(copy => copy.slot === source.latestAttempt.slot)) {
      add(source.latestAttempt.slot, { source });
    }
  }
  return [...slots].sort(([a], [b]) => b.localeCompare(a));
}
