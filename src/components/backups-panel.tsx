"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronRight, Download, Plus, RefreshCw, Search, Server } from "lucide-react";
import type { BackupGroup } from "@/lib/backups";
import type { Project, Service, WorkspaceData } from "@/lib/types";
import { backupHistory, backupHost, catalogProjects, matchesSearch, scopes, sourceLabel } from "./backup-catalog";
import { Field, formatDate, Modal } from "./ui";
import "./backups-panel.css";

const attemptLabels: Record<BackupGroup["latestAttempt"]["state"], string> = {
  ready: "Disponible", failed: "Collecte en échec", running: "Collecte en cours",
  interrupted: "Collecte interrompue", unavailable: "Copie indisponible", unverified: "Disponibilité à vérifier",
};
const weekFormat = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "UTC" });
type Receipt = { slot: string; workflowUrl: string };
type Request = {
  (path: "backups"): Promise<BackupGroup[]>;
  (path: "backups/targets"): Promise<{ value: string; label: string }[]>;
  (path: "backups", method: "POST", payload: { scope: string; site?: string }): Promise<Receipt>;
};

const hostMarks = new Set(["vercel", "railway", "o2switch", "shopify"]);

export function BackupsPanel({ request, projects, services, publicHosting, onProject }: {
  request: Request; projects: Project[]; services: Service[]; publicHosting?: WorkspaceData["publicHosting"]; onProject: (id: string) => void;
}) {
  const [groups, setGroups] = useState<BackupGroup[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [choosing, setChoosing] = useState(false);
  const [selection, setSelection] = useState("");
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const [sendError, setSendError] = useState("");
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [sites, setSites] = useState<{ value: string; label: string }[] | null>(null);
  const [siteError, setSiteError] = useState("");

  useEffect(() => {
    if (!choosing) return;
    let active = true;
    setSites(null);
    setSiteError("");
    request("backups/targets").then(value => {
      if (active) setSites(value);
    }).catch(() => { if (active) setSiteError("Impossible de charger la liste des sites individuels."); });
    return () => { active = false; };
  }, [choosing, request]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    request("backups").then(value => {
      if (active) { setGroups(value); setError(""); }
    }).catch(error => {
      if (active) setError(error.message);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [request, refresh]);

  const entries = catalogProjects(groups ?? [], projects);
  const visible = entries.filter(entry => matchesSearch(entry, query));

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (inFlight.current || !selection) return;
    inFlight.current = true;
    setSending(true);
    setSendError("");
    const [scope, site] = selection.split(":");
    try {
      setReceipt(await request("backups", "POST", site ? { scope, site } : { scope }));
      setChoosing(false);
      setRefresh(current => current + 1);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "La demande de sauvegarde a échoué.");
    } finally { inFlight.current = false; setSending(false); }
  }

  return <section className="panel backup-panel">
    <div className="panel-heading">
      <h2>Sauvegardes</h2>
      <button className="button primary" onClick={() => { setSelection(""); setSendError(""); setChoosing(true); }}>
        <Plus size={16} aria-hidden="true" />Nouvelle sauvegarde
      </button>
    </div>
    {receipt && <p className="backup-receipt" role="status">Demande transmise le {formatDate(receipt.slot)}.{" "}
      <a href={receipt.workflowUrl} target="_blank" rel="noreferrer">Suivre dans GitHub Actions</a>
    </p>}
    <div className="filter-toolbar backup-toolbar">
      <label className="search-input"><Search size={16} aria-hidden="true" />
        <input type="search" aria-label="Rechercher dans les sauvegardes" placeholder="Rechercher un projet, un domaine, un client…" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <button className="text-button" disabled={loading} onClick={() => setRefresh(current => current + 1)}>
        <RefreshCw size={14} aria-hidden="true" />Actualiser
      </button>
    </div>
    {error && <p className="backup-message" role="alert">{error}</p>}
    {loading && <p className="backup-message" role="status">Chargement du catalogue…</p>}
    {groups && <>
      <p className="backup-count" role="status">{visible.length} projet{visible.length > 1 ? "s" : ""}{query.trim() ? " pour cette recherche" : " dans le catalogue"}</p>
      {!visible.length && <p className="backup-message">{query.trim() ? "Aucun projet ne correspond à la recherche." : "Aucun projet ni aucune sauvegarde à afficher."}</p>}
      {visible.map(entry => {
        const host = backupHost(entry, services, publicHosting?.[entry.id]?.provider);
        const mark = host?.toLowerCase();
        const hostLabel = host || "Hébergeur inconnu";
        const history = backupHistory(entry.sources);
        const issues = entry.sources.filter(source => source.latestAttempt.state !== "ready");
        const available = entry.sources.flatMap(source => source.backups).length;
        return <details className="backup-project" key={entry.id}>
          <summary>
            <ChevronRight className="backup-chevron" size={16} aria-hidden="true" />
            <span className="backup-host" role="img" aria-label={hostLabel} title={hostLabel}>
              {mark && hostMarks.has(mark) ? <span className={`backup-host-mark ${mark}`} /> : <Server size={16} />}
            </span>
            <span className="backup-identity"><strong>{entry.name}</strong>{entry.project?.url && <small>{entry.project.url}</small>}</span>
            <span className="backup-meta">{available ? available + (available === 1 ? " archive" : " archives") : "Aucune archive"}
              {issues.length > 0 && <small>{attemptLabels[issues[0].latestAttempt.state]}{issues.length > 1 && " · +" + (issues.length - 1)}</small>}
            </span>
          </summary>
          <div className="backup-content">
            {entry.project && <button className="text-button" onClick={() => onProject(entry.project!.id)}>Ouvrir la fiche projet</button>}
            {!history.length && <p>Aucune sauvegarde enregistrée pour ce projet.</p>}
            {history.map(([slot, rows]) => <section key={slot} className="backup-slot">
              <h3>{slot.includes("T") ? "À la demande · " + formatDate(slot) : "Semaine du " + weekFormat.format(new Date(slot))}</h3>
              <ul>{rows.map(({ source, copy }) => <li key={source.id}>
                <span><strong>{sourceLabel(source)}</strong>
                  {copy && <small><time dateTime={copy.createdAt}>{formatDate(copy.createdAt)}</time></small>}
                  {source.latestAttempt.slot === slot && source.latestAttempt.state !== "ready" && <small>{attemptLabels[source.latestAttempt.state]}</small>}
                </span>
                {copy && <a className="text-button" href={`/api/backups/${copy.id}/download`} aria-label={`Télécharger · ${entry.name} · ${sourceLabel(source)} · ${formatDate(copy.createdAt)}`}>
                  <Download size={14} aria-hidden="true" />Télécharger
                </a>}
              </li>)}</ul>
            </section>)}
          </div>
        </details>;
      })}
    </>}
    {choosing && <Modal title="Nouvelle sauvegarde" onClose={() => { if (!inFlight.current) setChoosing(false); }}>
      <form onSubmit={submit}>
        <div className="form-grid"><Field label="Périmètre de la sauvegarde" span hint="La collecte inclut les fichiers et les bases pris en charge pour les sites sélectionnés.">
          <select required disabled={sending} value={selection} onChange={event => setSelection(event.target.value)}>
            <option value="">Choisir un périmètre…</option>
            <optgroup label="Collectes disponibles">{Object.entries(scopes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</optgroup>
            {sites && sites.length > 0 && <optgroup label="Sites liés">{sites.map(site => <option key={site.value} value={site.value}>{site.label}</option>)}</optgroup>}
          </select>
        </Field></div>
        {!sites && !siteError && <p className="backup-message" role="status">Chargement des sites liés…</p>}
        {siteError && <p className="form-error" role="alert">{siteError}</p>}
        {sendError && <p className="form-error" role="alert">{sendError}</p>}
        <div className="modal-actions"><button type="button" className="button secondary" disabled={sending} onClick={() => setChoosing(false)}>Annuler</button>
          <button type="submit" className="button primary" disabled={!selection || sending}>{sending ? "Envoi en cours…" : "Lancer la sauvegarde"}</button></div>
      </form>
    </Modal>}
  </section>;
}
