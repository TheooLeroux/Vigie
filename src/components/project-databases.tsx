"use client";

import { Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { DatabaseOption, DatabaseProvider, ProjectDatabaseBlock } from "@/lib/project-database-catalog";
import { ProjectConvex } from "./project-convex";
import { ProjectNeon } from "./project-neon";
import { ProjectRailwayPostgres } from "./project-railway-postgres";
import { ProjectSupabase } from "./project-supabase";
import { Modal } from "./ui";

const labels: Record<DatabaseProvider, string> = {
  supabase: "Supabase", neon: "Neon", "railway-postgres": "PostgreSQL sur Railway", postgres: "PostgreSQL", convex: "Convex", other: "Autre",
};
type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;

function DatabaseCard({ block }: { block: ProjectDatabaseBlock }) {
  const title = block.name === labels[block.provider] ? block.name : `${block.name} · ${labels[block.provider]}`;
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
      await request(path, "POST", selection === "new" ? {
        kind: "new", provider: fields.get("provider"), name: fields.get("name"), reference: fields.get("reference"),
      } : { kind: "monitored", targetId: selection });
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
    {blocks?.map(block => <div key={block.id}>
      <DatabaseCard block={block} />
      {active && block.linkId && <button className="text-button" type="button" disabled={busy} onClick={() => void unlink(block.linkId!)} aria-label={`Retirer ${block.name} du projet`}>Retirer du projet</button>}
    </div>)}
    {!options && error && <p className="form-error" role="alert">{error}</p>}
    {options && <Modal title="Ajouter une base de données" onClose={() => !busy && setOptions(null)}>
      <form onSubmit={submit}>
        {options.length > 0 && <label className="field">
          <span>Base de données</span>
          <select required value={selection} disabled={busy} onChange={event => setSelection(event.target.value)} autoFocus>
            <option value="">Choisir une base</option>
            <option value="new">Déclarer une nouvelle base</option>
            {options.map(option => <option key={option.id} value={option.id}>{option.name} · {labels[option.provider]}</option>)}
          </select>
        </label>}
        {selection === "new" && <>
          <label className="field"><span>Type de base</span><select name="provider" required>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="field"><span>Nom de la base</span><input name="name" required maxLength={100} autoFocus={options.length === 0} /></label>
          <label className="field"><span>Référence (facultative)</span><input name="reference" maxLength={100} pattern="[a-zA-Z0-9._\-]*" />
            <small>Identifiant chez l’hébergeur, sans URL ni identifiants de connexion.</small>
          </label>
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => setOptions(null)}>Annuler</button>
          <button type="submit" className="button primary" disabled={!selection || busy}>{busy ? "Ajout en cours…" : "Ajouter la base"}</button>
        </div>
      </form>
    </Modal>}
  </section>;
}
