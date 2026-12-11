"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import type { Project } from "@/lib/types";
import { useProjectSummary } from "./project-summaries";
import { ProjectSecurityBadge } from "./project-security-badge";

type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;

export function ProjectListActions({ project, request, onOpen, layout = "list" }: {
  project: Project;
  request: Request;
  onOpen: () => void;
  layout?: "list" | "card";
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const { summary, loading } = useProjectSummary(project.id);
  const { active, attention, refreshNeeded, disabledReason } = summary || { active: false, attention: false, refreshNeeded: false, disabledReason: "État du projet indisponible." };
  const hosted = summary?.previews ?? [];
  const pending = active || hosted.some(target => target.run?.state === "starting" || target.run?.state === "building");
  const unavailable = !pending && !attention && !refreshNeeded && disabledReason && !hosted.some(target => !target.reason) && (hosted[0]?.reason || disabledReason);
  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const result = await request("updates/refresh", "POST", { projectId: project.id });
      if (result.errors?.length) setError(result.errors.join(" "));
      else onOpen();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "L’actualisation a échoué.");
    } finally { setBusy(false); }
  }

  const security = loading ? <span className="subtle" role="status"><Loader2 size={14} className="spin" aria-label="Chargement des contrôles" /></span> :
    <ProjectSecurityBadge summary={summary} onOpen={onOpen} />;
  const maintenance = <>
      {loading ? <span className="subtle">Chargement…</span> : unavailable ? <span className="project-action-unavailable">{unavailable}</span> :
        <button type="button" className="button secondary small record-secondary" disabled={busy}
          onClick={refreshNeeded && !pending && !attention ? refresh : onOpen}>
          {pending ? "Suivre la mise à jour" : attention ? "Vérifier le résultat" : busy ? "Actualisation…" : refreshNeeded ? "Actualiser les relevés" : "Ouvrir la fiche"}
        </button>}
      {error && <p className="updates-error record-secondary" role="alert">{error}</p>}
  </>;

  if (layout === "card") return <div className="project-card-actions">
    <div><h4>Failles connues</h4>{security}</div>
    <div>{maintenance}</div>
  </div>;
  return <><td>{security}</td><td>{maintenance}</td></>;
}
