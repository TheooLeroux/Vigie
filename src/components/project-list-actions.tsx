"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import type { Project } from "@/lib/types";
import { useProjectSummary } from "./project-summaries";
import { ProjectSecurityBadge } from "./project-security-badge";

type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;

export function ProjectListActions({ project, request, onOpen, onUpdates, layout = "list" }: {
  project: Project;
  request: Request;
  onOpen: () => void;
  onUpdates: () => void;
  layout?: "list" | "card";
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const { summary, loading } = useProjectSummary(project.id);
  const { active, attention, refreshNeeded, disabledReason } = summary || { active: false, attention: false, refreshNeeded: false, disabledReason: "État du projet indisponible." };
  const hosted = summary?.previews ?? [];
  const pending = active || hosted.some(target => target.run?.state === "starting" || target.run?.state === "building");
  const shouldRefresh = refreshNeeded && !pending && !attention && !summary?.assessing;
  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const result = await request("updates/refresh", "POST", { projectId: project.id });
      if (result.errors?.length) setError(result.errors.join(" "));
      else onUpdates();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "L’actualisation a échoué.");
    } finally { setBusy(false); }
  }

  const security = loading ? <span className="subtle" role="status"><Loader2 size={14} className="spin" aria-label="Chargement des contrôles" /></span> :
    <ProjectSecurityBadge summary={summary} onOpen={onOpen} />;
  const maintenance = <>
      {loading ? <span className="subtle">Chargement…</span> :
        <button type="button" className="button secondary small record-secondary" disabled={busy} title={disabledReason || undefined}
          onClick={shouldRefresh ? refresh : onUpdates}>
          {pending ? "Suivre la mise à jour" : attention ? "Vérifier le résultat" : busy ? "Actualisation…" : shouldRefresh ? "Actualiser les relevés" : summary?.maintenanceLabel || "Voir la fiche"}
        </button>}
      {error && <button className="text-button record-secondary" onClick={onUpdates}>Voir le diagnostic</button>}
      {error && <p className="updates-error record-secondary" role="alert">{error}</p>}
  </>;

  if (layout === "card") return <div className="project-card-actions">
    <div><h4>Failles connues</h4>{security}</div>
    <div>{maintenance}</div>
  </div>;
  return <><td>{security}</td><td>{maintenance}</td></>;
}
