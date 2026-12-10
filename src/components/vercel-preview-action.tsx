"use client";
import { useEffect, useRef, useState } from "react";
import type { PreviewRun, PreviewTarget } from "@/lib/updates/preview-targets";
import { ProjectActionButton } from "./project-action-button";

type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;
export function VercelPreviewAction({ projectId, target, request, multiple }: {
  projectId: string; target: PreviewTarget; request: Request; multiple: boolean;
}) {
  const [local, setLocal] = useState<PreviewRun>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const requestId = useRef<string | null>(null);
  const saved = target.run;
  const run = saved && (!local || saved.startedAt > local.startedAt ||
    (saved.requestId === local.requestId && ["ready", "built", "failed"].includes(saved.state))) ? saved : local;
  const pending = run?.state === "starting" || run?.state === "building";
  const path = `vercel-updates/${projectId}/${target.connectionId}/${target.remoteId}`;
  useEffect(() => {
    if (!pending) return;
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next: PreviewRun | null = await request(path);
        if (!stopped && next) { setLocal(next); setError(""); }
        if (next && ["failed", "ready", "built"].includes(next.state)) return;
      } catch { if (!stopped) setError("Suivi temporairement indisponible. Nouvelle lecture automatique."); }
      if (!stopped) timer = setTimeout(poll, 15_000);
    }
    timer = setTimeout(poll, 5000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [path, request, pending, run?.requestId]);
  async function start() {
    setBusy(true); setError("");
    requestId.current ??= crypto.randomUUID();
    try {
      setLocal(await request(path, "POST", { requestId: requestId.current }));
      requestId.current = null;
    }
    catch (e) { setError(e instanceof Error ? e.message : "Le lancement a échoué."); }
    finally { setBusy(false); }
  }
  const changed = run?.changes?.filter(p => p.from !== p.to).length ?? 0;
  return <div className="record-secondary">
    {multiple && <strong>{target.name}</strong>}
    {target.reason ? <span className="project-action-unavailable">{target.reason}</span> :
      <ProjectActionButton target={`${target.name} en production`} disabled={busy || pending} spinning={busy || pending}
        label={busy || pending ? "Mise à jour en cours…" : undefined} onClick={start} />}
    {run && <div role="status"><small>{run.environment === "production" ? "Production" : "Préproduction"} du {new Date(run.startedAt).toLocaleString("fr-FR")} · {run.commit.slice(0, 7)}<br />{run.state === "ready" && run.environment === "production" && run.lockDigest ? "Mise à jour publiée par Vercel." : run.message}</small>
      {run.url && <div><a href={run.url} target="_blank" rel="noreferrer">Ouvrir le déploiement</a></div>}
      {!!run.changes?.length && <details><summary>{changed}/{run.changes.length} dépendances directes mises à jour</summary>
        <ul>{run.changes.map(p => <li key={p.name}>{p.name} · {p.from}{p.from !== p.to && ` → ${p.to}`}</li>)}</ul></details>}
    </div>}
    {error && <p className="updates-error" role="alert">{error}</p>}
  </div>;
}
