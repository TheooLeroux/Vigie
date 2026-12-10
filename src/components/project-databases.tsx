"use client";

import { Database, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { DatabaseOption, ProjectDatabaseBlock } from "@/lib/project-database-catalog";
import { DatabaseAttachmentFields, databaseProviderLabels, readDatabaseAttachment } from "./database-attachment-fields";
import { ProjectConvex } from "./project-convex";
import { ProjectNeon } from "./project-neon";
import { ProjectRailwayPostgres } from "./project-railway-postgres";
import { ProjectSupabase } from "./project-supabase";
import { Modal } from "./ui";

type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;

export function DatabaseOverviewBlock({ block, inDatabaseList = false }: { block: ProjectDatabaseBlock; inDatabaseList?: boolean }) {
  const provider = databaseProviderLabels[block.provider];
  const status = !block.monitored ? "Accès à configurer" : block.report ? "Voir le relevé" : "Premier relevé en attente";
  return <details className="security-findings-block">
    <summary className="security-group-heading security-block-status">
      <Database className="project-block-icon database-icon" size={16} aria-hidden="true" />
      <span className="security-group-name">{!inDatabaseList && "Base de données : "}<strong>{block.name}{block.name !== provider && ` · ${provider}`}</strong></span>
      <span className="badge neutral">{status}</span>
    </summary>
    <DatabaseCard block={block} />
  </details>;
}

function DatabaseCard({ block }: { block: ProjectDatabaseBlock }) {
  const provider = databaseProviderLabels[block.provider];
  const title = block.name === provider ? block.name : `${block.name} · ${provider}`;
  if (!block.monitored) return <section className="panel project-section">
    <div className="panel-heading"><h3>{title}</h3><span className="badge warning">Accès à configurer</span></div>
    {block.reference && <p>{block.reference}</p>}
    <p>La base est rattachée à cette fiche. La collecte démarre après configuration de son accès de lecture.</p>
  </section>;
  switch (block.provider) {
    case "supabase": return <ProjectSupabase report={block.report} title={title} />;
    case "neon": return <ProjectNeon report={block.report} title={title} />;
    case "railway-postgres": return <ProjectRailwayPostgres report={block.report} title={title} />;
    case "convex": return <ProjectConvex report={block.report} title={title} />;
  }
}

export function ProjectDatabases({ projectId, blocks, active, request, onRefresh }: {
  projectId: string; blocks?: ProjectDatabaseBlock[]; active: boolean; request: Request; onRefresh: () => Promise<void>;
}) {
  const path = `projects/${projectId}/databases`;
  const [options, setOptions] = useState<DatabaseOption[] | null>(null);
  const [selection, setSelection] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function open() {
    setBusy(true);
    setError("");
    try {
      const available = await request(path) as DatabaseOption[];
      setSelection(available.length ? "" : "new");
      setOptions(available);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await request(path, "POST", readDatabaseAttachment(fields, selection));
      setOptions(null);
      await onRefresh();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function unlink(id: string) {
    setBusy(true);
    setError("");
    try { await request(`${path}/${id}`, "DELETE"); await onRefresh(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return <section aria-label="Bases de données du projet" className="project-databases">
    <div className="project-section-title">
      <h2>Bases de données</h2>
      {active && <button className="button secondary" type="button" disabled={busy} onClick={() => void open()}><Plus size={16} /> Ajouter une base</button>}
    </div>
    {blocks?.length === 0 && <p className="subtle">Aucune base rattachée.</p>}
    {!blocks && <p className="subtle">Rattachements des bases indisponibles.</p>}
    {blocks?.map(block => <div key={block.id} className="security-current-findings">
      <DatabaseOverviewBlock block={block} inDatabaseList />
      {active && block.linkId && <button className="text-button" type="button" disabled={busy} onClick={() => void unlink(block.linkId!)} aria-label={`Retirer ${block.name} du projet`}>Retirer du projet</button>}
    </div>)}
    {!options && error && <p className="form-error" role="alert">{error}</p>}
    {options && <Modal title="Ajouter une base de données" onClose={() => !busy && setOptions(null)}>
      <form onSubmit={submit}>
        <fieldset className="database-attachment-fields" disabled={busy}>
          <DatabaseAttachmentFields options={options} selection={selection} onSelect={setSelection} />
        </fieldset>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => setOptions(null)}>Annuler</button>
          <button type="submit" className="button primary" disabled={!selection || busy}>{busy ? "Ajout en cours…" : "Ajouter la base"}</button>
        </div>
      </form>
    </Modal>}
  </section>;
}
