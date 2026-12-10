"use client";

import { useEffect, useState } from "react";
import type { DailySchedule, DailySite } from "@/lib/daily-schedule";
import "./daily-settings-panel.css";

type Site = DailySite & { name: string };
type Action = "backup" | "update";
const actions: Action[] = ["backup", "update"];
const labels = { backup: "Sauvegarde", update: "Mise à jour" };
type Request = (path: string, method?: string, payload?: unknown) => Promise<any>;

function Switch({ checked, label, onChange, disabled }: { checked: boolean; label: string; onChange: () => void; disabled?: boolean }) {
  return <button type="button" className="daily-switch" role="switch" aria-label={label}
    aria-checked={checked} disabled={disabled} onClick={onChange}><span /></button>;
}

export function DailySettingsPanel({ request }: { request: Request }) {
  const [sites, setSites] = useState<Site[]>([]);
  const [draft, setDraft] = useState<DailySchedule>();
  const [dirty, setDirty] = useState(false), [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0), [error, setError] = useState(""), [status, setStatus] = useState("");
  useEffect(() => {
    let current = true;
    setError(""); setDraft(undefined); setStatus("");
    request("daily-schedule").then(({ sites, settings }) => {
      if (current) { setSites(sites); setDraft(settings); setDirty(false); }
    }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [request, reload]);

  function change(patch: Partial<DailySchedule>) {
    setDraft(current => current && ({ ...current, ...patch }));
    setDirty(true); setStatus("");
  }
  const picked = new Map(draft?.sites.map(site => [site.projectId, site]));
  const all = sites.some(site => site.backup || site.update) && sites.every(site =>
    actions.every(action => !site[action] || picked.get(site.projectId)?.[action]));
  function toggleSite(projectId: string, action: Action) {
    const site = picked.get(projectId) ?? { projectId, backup: false, update: false };
    picked.set(projectId, { ...site, [action]: !site[action] });
    change({ sites: [...picked.values()] });
  }
  async function save() {
    if (!draft) return;
    setBusy(true); setError(""); setStatus("");
    try {
      const currentIds = new Set(sites.map(s => s.projectId));
      const settings = await request("daily-schedule", "POST", {
        enabled: draft.enabled, time: draft.time, revision: draft.revision,
        sites: draft.sites.filter(s => currentIds.has(s.projectId) && (s.backup || s.update)),
      });
      setDraft(settings); setDirty(false);
      setStatus(settings.enabled ? "Planification enregistrée." : "Paramètres enregistrés. La planification est désactivée.");
    } catch (e) { setError(e instanceof Error ? e.message : "Enregistrement impossible."); }
    finally { setBusy(false); }
  }
  return <section className="panel daily-settings" aria-labelledby="daily-title">
    <h2 id="daily-title">Maintenance quotidienne</h2>
    {error && <p role="alert">{error} <button type="button" className="text-button" onClick={() => setReload(n => n + 1)}>Recharger les paramètres</button></p>}
    {!draft && !error && <p role="status">Chargement des paramètres…</p>}
    {draft && <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <fieldset disabled={busy}>
        <div className="daily-line"><strong>Activer la planification</strong>
          <Switch checked={draft.enabled} label="Activer la planification quotidienne" onChange={() => change({ enabled: !draft.enabled })} /></div>
        <label className="daily-line"><span>Heure de début <small>Heure de Paris · par pas de 5 minutes</small></span>
          <input required type="time" step={300} value={draft.time} onChange={e => change({ time: e.target.value })} /></label>
        <p>Pour les sites avec les deux opérations, la mise à jour attend la réussite des sauvegardes.</p>
        <div className="daily-line"><strong>Tout sélectionner</strong>
          <Switch label="Tout sélectionner" checked={all} disabled={!sites.some(s => s.backup || s.update || picked.has(s.projectId))}
            onChange={() => change({ sites: all ? [] : sites.map(({ projectId, backup, update }) => ({ projectId, backup, update })) })} /></div>
        <table><thead><tr><th scope="col">Site</th><th scope="col">Sauvegarde</th><th scope="col">Mise à jour</th></tr></thead>
          <tbody>{sites.map(site => <tr key={site.projectId}><th scope="row">{site.name}</th>
            {actions.map(action => <td key={action}>{site[action] || picked.get(site.projectId)?.[action]
              ? <Switch checked={!!picked.get(site.projectId)?.[action]} label={labels[action] + " · " + site.name} onChange={() => toggleSite(site.projectId, action)} />
              : <small>Indisponible</small>}</td>)}</tr>)}</tbody></table>
        {!sites.length && <p>Aucun site actif.</p>}
        <div className="daily-footer"><button type="submit" className="button primary" disabled={!dirty || busy}>{busy ? "Enregistrement…" : "Enregistrer"}</button>
          <span role="status">{status || (dirty ? "Modifications à enregistrer" : "")}</span></div>
      </fieldset>
    </form>}
  </section>;
}
