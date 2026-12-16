"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { UpdatePlan } from "./update-plan";
import { Check, CircleAlert, Download, Loader2, RefreshCw } from "lucide-react";
import { activeUpdateStages, remainingNpmFindings, type SecurityFinding, type UpdateResult, type UpdateRun, type UpdateStage, type UpdateState, type UpdateTarget, type WordPressMaintenanceSettings } from "@/lib/updates/types";
import { formatDate } from "./ui";
import { updateStopSummary } from "@/lib/updates/stop-summary";
import { updateProgressStatus } from "@/lib/updates/progress";
import { projectUpdateActions } from "@/lib/updates/project-actions";
import { qualificationPending } from "@/lib/updates/preview-targets";
import { createRefreshQueue } from "@/lib/project-realtime";
import { useProjectRealtime } from "./project-realtime";
import { projectObservations } from "@/lib/observation-freshness";
import type { ProjectDetail } from "@/lib/types";

type Request = (path: string, method?: string, payload?: unknown, options?: { signal?: AbortSignal }) => Promise<any>;
const observationLabels = {
  fresh: "Relevé récent", stale: "Relevé expiré", error: "Collecte en échec",
  missing: "Absent du dernier relevé", unverified: "Non vérifié", partial: "Relevé partiel",
};
export function FindingDetails({ finding }: { finding: SecurityFinding }) {
  const level = { critical: "critique", high: "élevée", moderate: "modérée", low: "faible", unknown: "non classée" }[finding.severity];
  return <div><p><strong>{finding.title || finding.package}</strong></p><p><code>{finding.package}@{finding.version}</code> · {finding.aliases[0] || finding.id} · sévérité {level}</p>{finding.explanation && <p>{finding.explanation}</p>}{finding.fixedVersions?.length ? <p>Version(s) correctrice(s) référencée(s) : {finding.fixedVersions.join(", ")}. Leur compatibilité doit être vérifiée avant installation.</p> : null}{finding.url && <a href={finding.url} target="_blank" rel="noreferrer">Consulter la source du signalement</a>}</div>;
}
export function RemainingNpmFindings({ result, proposal = false }: { result: UpdateResult; proposal?: boolean }) {
  const findings = remainingNpmFindings(result);
  if (!findings.length) return null;
  const before = result.checks?.findLast(check => check.tool === "OSV" && check.phase === "before");
  const final = result.checks?.findLast(check => check.tool === "OSV" && check.phase !== "before");
  const fixed = result.stage === "completed" && final?.status === "warning" ? before?.findings.filter(finding => !final.findings.some(candidate =>
    candidate.scope === finding.scope && candidate.package === finding.package && [finding.id, ...finding.aliases].some(id => candidate.id === id || candidate.aliases.includes(id)))) : undefined;
  const title = result.stage !== "completed" ? "Failles npm encore présentes dans la version testée"
    : proposal ? "Failles npm qui resteraient après la mise à jour" : "Failles npm qui restent à corriger";
  return <div className="updates-note">
    {!!fixed?.length && <p>{proposal ? "Failles npm corrigées dans la proposition" : "Failles npm corrigées"} · {fixed.map(finding => `${finding.package} (${finding.aliases[0] || finding.id})`).join(", ")}</p>}
    <p><strong>{title}</strong></p><ul>{findings.map((finding, index) => <li key={`${finding.id}:${index}`}>
    <strong>{finding.package} {finding.version}</strong> ({finding.aliases[0] || finding.id}). {finding.explanation}
  </li>)}</ul></div>;
}
export const updateStageLabels: Record<UpdateStage, string> = { queued: "En attente", checking: "Vérification", updating: "Mise à jour", publishing: "Publication", verifying: "Contrôle du déploiement", completed: "Terminé", failed: "Non publiée", attention: "À vérifier" };
export function MaintenanceScope({ targets, reasons }: { targets: UpdateTarget[]; reasons: Map<string, string> }) {
  if (!targets.some(target => target.capability)) return null;
  return <div className="updates-scope" aria-label="Périmètre de maintenance">
    <p><strong>Maintenance selon le type de service</strong></p>
    {targets.map(target => <div className="updates-target" key={target.id}><strong>{target.name}</strong><p>{target.capability?.label || "Service à qualifier"} · {!reasons.has(target.id) ? "Parcours automatique disponible" : target.capability?.status === "manual" ? "Intervention séparée" : "Qualification nécessaire"}</p><p>{reasons.get(target.id) || target.capability?.reason}</p></div>)}
    {reasons.size > 0 && <p className="updates-note">{reasons.size} service(s) restent à qualifier ou à traiter séparément. Le bouton traite les autres services admissibles ; les sources partagées restent vérifiées ensemble.</p>}
  </div>;
}
export function UpdateReadiness({ state }: { state: UpdateState }) {
  const { reasons } = projectUpdateActions(state);
  const ready = state.targets.filter(target => !reasons.has(target.id));
  const blocked = state.targets.filter(target => reasons.has(target.id));
  const wordpress = state.targets.some(target => target.mode === "wordpress");
  return <div className="updates-note" role="status">
    {!state.enabled && !ready.length && <p><strong>Maintenance non activée.</strong> {state.disabledReason || "L’exécuteur de maintenance doit être configuré et activé."}</p>}
    {ready.length > 0 && <p>{ready.every(target => target.mode === "wordpress")
      ? "WordPress est prêt pour une maintenance des composants compatibles."
      : `${ready.length} service${ready.length > 1 ? "s" : ""} éligible${ready.length > 1 ? "s" : ""} à la maintenance automatique sur ${state.targets.length}.`}</p>}
    {state.enabled && !ready.length && blocked.length > 0 && <p>Aucun service éligible à la maintenance automatique.</p>}
    {blocked.length > 0 && <ul className="updates-blocked-services">{blocked.map(target => <li key={target.id}>
      <strong>{target.name}</strong> · {target.unavailable ? "Vérification technique" : target.capability?.status === "manual" ? "Intervention manuelle" : "Qualification nécessaire"}
      <p>{reasons.get(target.id)}</p>
    </li>)}</ul>}
    {state.targets.length === 0 && <p>Aucun service de mise à jour rattaché. Consultez les connexions et la configuration.</p>}
    {wordpress && <p>L’agent peut mettre à jour les extensions et les thèmes compatibles. Le cœur WordPress conserve sa version.</p>}
  </div>;
}
export function WordPressManualUpdates({ run, observations, targets = [] }: { run?: UpdateRun; observations?: UpdateState["currentSecurity"]; targets?: UpdateTarget[] }) {
  const current = observations?.filter(item => !item.error && item.check && item.manualUpdates !== undefined) || [];
  const groups = current.length ? current.map(item => ({ targetId: item.targetId, name: targets.find(target => target.id === item.targetId)?.name || item.targetId, manualUpdates: item.manualUpdates })) : run?.results || [];
  if (!groups.some(result => result.manualUpdates?.length)) return null;
  const at = current.length ? current.map(item => item.check!.checkedAt).sort()[0] : run?.updatedAt;
  return <div className="updates-note" role="status">
    <strong>{current.length ? "Composants à traiter manuellement" : "Interventions manuelles restantes"}</strong>
    <p>{current.length ? "Selon le contrôle en lecture seule, ces composants demandent une intervention ou une vérification manuelle." : "Ces composants ont été conservés."} Ils n’empêchent pas la mise à jour des autres composants ; leurs alertes de sécurité restent à traiter. {at && <>Liste relevée le {formatDate(at)}.</>}</p>
    <ul>{groups.flatMap(result => (result.manualUpdates || []).map(item => <li key={`${result.targetId}:${item.package}`}>
      <strong>{result.name} · {item.package} · {item.version || "version inconnue"}{item.target ? ` → ${item.target}` : " · mise à jour à vérifier"}</strong>
      <p>{item.reason} {item.action}</p>
    </li>))}</ul>
  </div>;
}
export function ManagedNodeNotice({ run }: { run?: UpdateRun }) {
  const pending = run?.results.filter(result => result.managedNode?.updatePending || result.managedNode?.migrationAvailable) || [];
  if (!pending.length) return null;
  return <div className="updates-note" role="status"><strong>{pending.some(result => result.managedNode?.updatePending) ? "Correctif Node en attente chez Vercel" : "Migration Node à planifier"}</strong>
    {pending.map(result => <p key={result.targetId}>{result.name} : dernière version mesurée <strong>Node {result.managedNode!.version}</strong>. {result.managedNode!.updatePending && <>{result.managedNode!.securityUpdate ? "Correctif de sécurité" : "Correctif Node"} attendu : <strong>{result.managedNode!.branchLatest || result.managedNode!.latestLts}</strong>. La mise à jour du runtime dépend de Vercel et n’est pas confirmée. </>}{result.stage === "completed" ? "Les dépendances ont été validées avec la version mesurée. " : ""}{result.managedNode!.migrationAvailable && <>Migration vers la LTS {result.managedNode!.latestLts} à planifier séparément ; elle ne bloque pas les dépendances compatibles. </>}Relevé du {formatDate(result.managedNode!.checkedAt)}.</p>)}
  </div>;
}
export function UpdateProgress({ run }: { run: UpdateRun }) {
  const active = activeUpdateStages.includes(run.stage);
  const { heartbeatMissing: delayed, noConfirmedProgress } = updateProgressStatus(run);
  const stopped = updateStopSummary(run);
  return <div className={`updates-progress ${run.stage}`} role="status" aria-live="polite">
    {active ? <Loader2 size={18} className="spin" /> : run.stage === "completed" ? <Check size={18} /> : <CircleAlert size={18} />}
    <div><strong>{delayed ? "Le traitement met plus de temps que prévu" : stopped?.title || updateStageLabels[run.stage]}</strong><p>{delayed ? "Vigie attend une confirmation de l’exécuteur. Ne relancez pas une deuxième mise à jour." : stopped?.reason || run.message}</p>
      {stopped && <><p>{stopped.notice}</p>{stopped.findings.length > 0 && <><p>Alertes qui ont bloqué la mise à jour</p><ul>{stopped.findings.map(({target, finding}, index) => <li key={index}><strong>{target} · {finding.package} {finding.version}</strong> : {finding.aliases[0] || finding.id}. {finding.fixedVersions?.length ? `Correctifs référencés : ${finding.fixedVersions.join(", ")} ; compatibilité à valider.` : "Aucun correctif référencé dans ce rapport."}</li>)}</ul>{stopped.additionalFindings > 0 && <p>{stopped.additionalFindings} autre(s) signalement(s) dans le compte rendu détaillé.</p>}</> }</>}
      {noConfirmedProgress && !delayed && <p>Aucune nouvelle étape confirmée depuis au moins 15 minutes. L’exécuteur répond encore ; l’étape en cours reste à vérifier.</p>}
      <small>{run.lastProgressAt ? `Dernière progression : ${formatDate(run.lastProgressAt)} · Activité de l’exécuteur : ` : ""}{formatDate(run.updatedAt)}</small></div>
  </div>;
}
const wordpressLicenseLabels = { active: "Active", expired: "Expirée", disconnected: "À connecter dans WordPress", unknown: "À vérifier" };

function WordPressSettings({ settings }: { settings: WordPressMaintenanceSettings }) {
  const licenses = settings.licenses;
  return <div className="updates-details">
    <strong>Licences WordPress</strong>
    {licenses?.items.length ? <>
      {licenses.items.map(item => <p key={item.component}>{item.component === "wp-rocket" ? "WP Rocket" : "Divi"} · <strong>{wordpressLicenseLabels[item.status]}</strong></p>)}
      <small>Vérifiées le {formatDate(licenses.checkedAt)}. Les licences se gèrent dans WordPress.</small>
    </> : <p>{licenses ? "Aucune licence WP Rocket ou Divi détectée." : "Aucun relevé de licences disponible."}</p>}
  </div>;
}

function SourceSetup({ target, projectId, request, onSaved }: { target: UpdateTarget; projectId: string; request: Request; onSaved: () => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  return <form className="updates-setup" onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (!file || file.size > 2_000_000) throw new Error("Choisissez un ZIP de moins de 2 Mo, sans node_modules, fichiers .env ni clés privées.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      await request(`updates/${projectId}/source`, "POST", { targetId: target.id, archive: btoa(binary), filename: file.name });
      setFile(null);
      await onSaved();
    } catch (error) { setError(error instanceof Error ? error.message : "Configuration non enregistrée."); }
    finally { setBusy(false); }
  }}>
    <p>Ajoutez les sources complètes : package.json, fichier de verrouillage et code, avec le répertoire {target.root || "racine"}. Vigie conservera ensuite les sources actualisées pour les prochaines mises à jour. Réimportez-les après une modification externe du code.</p>
    <label>Sources du projet — ZIP, 2 Mo maximum<input type="file" accept=".zip,application/zip" onChange={event => setFile(event.target.files?.[0] || null)} required /></label>
    <a className="text-button" href={`/api/updates/${projectId}/source?targetId=${encodeURIComponent(target.id)}`}><Download size={13} /> Télécharger les sources conservées</a>
    {error && <p role="alert" className="updates-error">{error}</p>}
    <button className="button secondary" disabled={busy}>{busy ? "Demande en cours…" : "Enregistrer la configuration"}</button>
  </form>;
}
export function MaintenanceDetails({ label, status, warning, children }: {
  label: string;
  status?: string;
  warning?: boolean;
  children: ReactNode;
}) {
  return <details className="maintenance-details">
    <summary><span>{label}</span>{status && <span className={warning ? "maintenance-warning" : "maintenance-status"}>{status}</span>}</summary>
    <div className="maintenance-details-content">{children}</div>
  </details>;
}

export function ProjectUpdates({ projectId, request, onState, detail, observationTime, onObservationsRefreshed, embedded = false, children }: {
  projectId: string;
  request: Request;
  onState?: (projectId: string, state: UpdateState | null) => void;
  detail?: ProjectDetail;
  observationTime?: number;
  onObservationsRefreshed?: (projectId: string) => Promise<void>;
  embedded?: boolean;
  children?: ReactNode;
}) {
  const [state, setState] = useState<UpdateState | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const refreshing = useRef(false);
  const generation = useRef(0);
  const lastObservationAttempt = useRef(0);
  const { subscribe } = useProjectRealtime();
  const [refreshingHosting, setRefreshingHosting] = useState(false), [hostingError, setHostingError] = useState("");
  const [retryQueued, setRetryQueued] = useState(false);
  const refreshHosting = useCallback(async (force = false) => {
    if (refreshing.current) return;
    lastObservationAttempt.current = Date.now();
    generation.current++;
    refreshing.current = true; setRefreshingHosting(true); setRetryQueued(false);
    setHostingError("");
    try {
      const response = await request("updates/refresh", "POST", { projectId, force });
      if (!alive.current) return;
      setState(response.state);
      setError("");
      onState?.(projectId, response.state);
      setHostingError(response.errors.join(" "));
      setRetryQueued(Boolean(response.queued));
      await onObservationsRefreshed?.(projectId);
    } catch (error) { if (alive.current) setHostingError(error instanceof Error ? error.message : "Actualisation non confirmée."); }
    finally { refreshing.current = false; if (alive.current) setRefreshingHosting(false); }
  }, [projectId, request, onState, onObservationsRefreshed]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const attempt = ++generation.current;
    try {
      const next: UpdateState = await request(`updates?projectId=${encodeURIComponent(projectId)}`, "GET", undefined, { signal });
      if (alive.current && attempt === generation.current && !signal?.aborted && !refreshing.current) {
        setState(next); setError(""); onState?.(projectId, next);
        if (!next.automaticControls?.some(c => c.error) && !next.targets.some(t => t.sourceBlock === qualificationPending)) setRetryQueued(false);
      }
      return next;
    } catch (error) { if (alive.current && attempt === generation.current && !signal?.aborted && !refreshing.current) { setError("Impossible de confirmer l’état des mises à jour."); onState?.(projectId, null); } throw error; }
  }, [projectId, request, onState]);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    const queue = createRefreshQueue(async () => { await refresh(controller.signal); }, () => { /* Only the newest request sets the error. */ });
    const unsubscribe = subscribe(change => { if (change.all || change.projects.includes(projectId)) queue.invalidate([projectId]); });
    queue.invalidate([projectId]);
    return () => { alive.current = false; controller.abort(); queue.dispose(); unsubscribe(); };
  }, [refresh, subscribe, projectId]);
  useEffect(() => {
    if (!detail || detail.project.lifecycle !== "active" || document.visibilityState !== "visible" || !navigator.onLine) return;
    const now = Date.now();
    if (now - lastObservationAttempt.current >= 5 * 60_000 && projectObservations(detail, now).some(item => item.due)) void refreshHosting();
  }, [detail, observationTime, refreshHosting]);
  const observations = detail ? projectObservations(detail) : [];
  const latest = state?.runs[0], active = latest && activeUpdateStages.includes(latest.stage);
  const assessmentActive = !!state?.assessment && activeUpdateStages.includes(state.assessment.stage);
  const { reasons } = projectUpdateActions(state);
  const eligible = state?.targets.filter(t => !reasons.has(t.id)).map(t => t.id) || [];
  const [selection, setSelection] = useState<string[] | null>(null);
  const selected = eligible.filter(id => !selection || selection.includes(id));
  const canStart = eligible.length > 0;
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const canAssess = !!state?.enabled && !!state.assessmentTargetIds?.length;
  const running = !!active || !!state?.previews?.some(target => target.run?.state === "starting" || target.run?.state === "building");
  const waiting = busy || checking || refreshingHosting || running || assessmentActive || !!error;
  const lastRequest = useRef<{key:string; id:string} | null>(null);
  const submitting = useRef(false);
  const [launchError, setLaunchError] = useState("");
  useEffect(() => {
    if (!running && !assessmentActive && !retryQueued) return;
    const controller = new AbortController();
    const pollingSince = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { await refresh(controller.signal); }
      catch { /* Retry while the last known maintenance is active. */ }
      if (controller.signal.aborted) return;
      if (!running && !assessmentActive && Date.now() - pollingSince > 10 * 60_000) {
        setRetryQueued(false);
        setHostingError("Le contrôle reste à confirmer. Actualisez les relevés pour vérifier son résultat.");
      } else timer = setTimeout(poll, 15_000);
    }
    timer = setTimeout(poll, 5000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [running, assessmentActive, retryQueued, refresh]);
  async function publishPartial(target:UpdateTarget, report:import("@/lib/updates/catalog-preview").CatalogPreview) {
    if (submitting.current || waiting || !state?.assessment || !report.plan || !report.deployment || !report.reduction) return;
    if (!window.confirm("Confirmez-vous les tests fonctionnels et la publication en production de "+target.name+
      " uniquement ? Les alertes OSV passent de "+report.initial+" à "+report.findings+
      ". La validation vaut uniquement pour le verrou "+report.plan.lockDigest.slice(0,12)+".")) return;
    submitting.current=true;
    generation.current++;
    setBusy(true); setLaunchError(""); setNotice("");
    const key="partial:"+report.deployment;
    try {
      if (lastRequest.current?.key!==key) lastRequest.current={key,id:crypto.randomUUID()};
      const result=await request("updates/partial","POST",{projectId,requestId:lastRequest.current.id,
        assessment:state.assessment.id,targetId:target.id,deployment:report.deployment,
        lockDigest:report.plan.lockDigest,confirmed:true});
      lastRequest.current=null;
      if (result.state==="failed") setLaunchError(result.message);
      else setNotice(target.name+" · "+result.message);
    } catch (e) { setLaunchError(e instanceof Error?e.message:"Publication partielle à vérifier."); }
    finally {
      if (alive.current) await refresh().catch(()=>{});
      submitting.current=false; setBusy(false);
    }
  }
  async function launch(assessment: boolean) {
    if (submitting.current || waiting || !state || (assessment ? !canAssess : !selected.length)) return;
    if (!assessment) {
      const names = state.targets.filter(t => selected.includes(t.id)).map(t => t.name);
      if (!window.confirm("Lancer la mise à jour en production pour " + names.join(", ") + " ? Les versions compatibles, y compris majeures, pourront être installées après validation.")) return;
    }
    submitting.current = true;
    generation.current++;
    if (assessment) setChecking(true); else setBusy(true);
    setLaunchError(""); setNotice("");
    const key = assessment ? "assessment" : JSON.stringify([...selected].sort());
    try {
      if (lastRequest.current?.key !== key) lastRequest.current = {key, id: crypto.randomUUID()};
      const result = await request(assessment ? "updates/assessment" : "updates/project", "POST",
        { projectId, requestId: lastRequest.current.id, ...(!assessment && { targetIds: selected }) });
      lastRequest.current = null;
      if (assessment) {
        if (result.stage === "failed") setLaunchError(result.message);
        else setNotice("Bilan demandé sans installation. Le résultat apparaît dans « Versions et correctifs ».");
      } else {
        setLaunchError(result.errors.join(" "));
        if (result.accepted?.length) setNotice("Demande enregistrée pour " + result.accepted.join(", ") + ". Consultez le suivi de publication.");
      }
    } catch (cause) {
      setLaunchError(cause instanceof Error ? cause.message : "Le lancement reste à vérifier.");
    } finally {
      if (alive.current) await refresh().catch(() => {});
      submitting.current = false; setBusy(false); setChecking(false);
    }
  }
  const closeButton = (run: Pick<UpdateRun, "id" | "stage" | "updatedAt">) => !["completed", "failed"].includes(run.stage) && Date.now() - Date.parse(run.updatedAt) > 30 * 60_000 && <button className="button secondary updates-close-button" onClick={async () => {
          if (!window.confirm("Confirmez avoir vérifié les déploiements et le site chez l’hébergeur. Clôturer ne restaure ni le code ni les données ; cela autorise une prochaine mise à jour.")) return;
          try { await request(`updates/${run.id}/close`, "POST", { confirmed: true }); await refresh(); }
          catch (error) { setError(error instanceof Error ? error.message : "Clôture non confirmée."); }
        }}>Clôturer après vérification manuelle</button>;
  const assessmentNames = state?.targets.filter(t => state.assessmentTargetIds?.includes(t.id)).map(t => t.name) || [];
  return <section id="project-updates" className={`project-updates ${embedded ? "updates-embedded" : "panel"}`} aria-label="Mises à jour du projet">
    <div className="updates-heading">
      {!embedded && <h2>Mises à jour</h2>}
      {detail?.project.lifecycle === "active" && observations.some(item => item.refreshable) &&
        <button className="text-button" disabled={busy || checking || refreshingHosting || running || assessmentActive} onClick={() => void refreshHosting(true)}>
          {refreshingHosting ? "Actualisation…" : "Actualiser les relevés"}
        </button>}
    </div>
    {!state && !error && <p className="updates-note" role="status">Chargement de la maintenance…</p>}
    {error && <p role="alert" className="updates-error">{error} <button className="text-button" onClick={() => void refresh().catch(() => {})}>Réessayer le chargement</button></p>}
    {hostingError && <p role="alert" className="updates-error">{hostingError}</p>}
    {retryQueued && <p role="status" className="updates-note">Vérification du projet demandée à GitHub.</p>}
    {state && <>
      {canAssess && <div className="update-assessment-bar">
        <div><strong>Vérifier sans installer</strong>
          <p>Le bilan couvre les services ci-dessous. Les cases à cocher servent uniquement à choisir les installations.</p>
          <small>{assessmentNames.join(" · ")}</small>
        </div>
        <button type="button" className="button secondary" disabled={waiting} onClick={() => void launch(true)}>
          {checking || assessmentActive ? <Loader2 className="spin" size={15}/> : <RefreshCw size={15}/>}
          {checking || assessmentActive ? "Bilan en cours" : state.assessment ? "Relancer le bilan" : "Lancer le bilan"}
        </button>
      </div>}
      {!state.enabled && !canStart && <p className="updates-note">{state.disabledReason || "Maintenance non activée."}</p>}
      {!state.targets.length && <p className="updates-note">Aucun service rattaché à la maintenance.</p>}
      {assessmentActive && <p className="updates-note" role="status">{state.assessment?.message}</p>}
      {state.assessment?.stage === "failed" && !assessmentActive && <p className="updates-error">Dernier bilan en échec · {state.assessment.message}</p>}
      <UpdatePlan state={state} detail={detail} disabled={waiting} selected={selected}
        onPartial={publishPartial}
        onToggle={(ids, checked) => setSelection(checked ? [...new Set([...selected, ...ids])] : selected.filter(id => !ids.includes(id)))} />
      {canStart && <div className="update-launch-bar">
        <p>Les versions compatibles peuvent être publiées après validation, y compris les versions majeures.</p>
        <button type="button" className="button primary" disabled={waiting || !selected.length} onClick={() => void launch(false)}>
          {busy || running ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
          {busy || running ? "Mise à jour en cours" : "Mettre à jour (" + selected.length + ")"}
        </button>
      </div>}
      {running && !active && <p role="status" className="updates-note">Publication Vercel en cours. Le suivi s’actualise automatiquement.</p>}
    </>}
    {notice && (running || assessmentActive || checking || busy || error) && <p role="status" className="updates-note">{notice}</p>}
    {launchError && <p role="alert" className="updates-error">{launchError}</p>}
    {active && <><UpdateProgress run={latest} />{closeButton(latest)}</>}
    <div className="maintenance-sections">
      {state?.publications && state.publications.length > 0 && <section aria-label="État de publication par service">
        <h3>Publication par service</h3>
        {state.publications.map(item => <div className="updates-target" key={item.targetId}>
          <strong>{item.name} — {item.status}</strong>
          {item.activeId ? <p>En production au {formatDate(item.observedAt!)} · <code>{item.activeId}</code></p> : item.tracksDeployment && <p>Version en production non confirmée pour cette tentative.</p>}
          {item.reason && item.reason !== item.status && <p>{item.reason}</p>}
          {item.diagnostic && item.diagnostic !== item.reason && <p>{item.diagnostic}</p>}
        </div>)}
      </section>}
      {children}
      {latest && !active && <MaintenanceDetails label="Dernière tentative"
        status={`${updateStopSummary(latest)?.title || "Terminée"} · ${formatDate(latest.updatedAt)}`} warning={latest.stage !== "completed"}>
        <UpdateProgress run={latest} />
        <ManagedNodeNotice run={latest} />
        {!!latest.excludedTargets?.length && <details className="updates-details"><summary>Services hors de la dernière maintenance · {latest.excludedTargets.length}</summary>{latest.excludedTargets.map(target => <p key={target.targetId}><strong>{target.name}</strong> : {target.reason}</p>)}</details>}
        {!!latest.results.length && <details className="updates-details"><summary>Compte rendu par service</summary>
          {latest.results.map(result => <div className="updates-target" key={result.targetId}><strong>{result.name} — {updateStageLabels[result.stage]}</strong><p>{result.message}</p><RemainingNpmFindings result={result} />{result.commit && <p>Commit publié : <code>{result.commit.slice(0, 10)}</code></p>}{result.deploymentId && <p>Déploiement : <code>{result.deploymentId}</code></p>}{result.previousDeploymentId && <p>Déploiement précédent conservé : <code>{result.previousDeploymentId}</code></p>}{result.imageUpdate?.rollbackDeploymentId && <p>Retour et connexion contrôlés : <code>{result.imageUpdate.rollbackDeploymentId}</code></p>}{result.backup && <p>Sauvegarde privée sur o2switch : <code>{result.backup}</code>. Sa restauration reste manuelle pour ne pas écraser de nouvelles données.</p>}{result.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
            {result.checks?.map((check, index) => <details key={index}><summary>{check.tool === "Static" ? "Fichiers statiques" : check.tool} · {check.phase === "before" ? "Avant mise à jour" : check.phase === "candidate" ? "Version candidate" : "Après installation"} · {check.status === "blocked" ? "Bloqué" : check.status === "warning" ? "Avec réserves" : "Vérifié"}</summary><p>{check.scope} · {formatDate(check.checkedAt)}</p><p>{check.message}</p>{check.staticEvidence && <p>{check.staticEvidence.fileCount} fichier(s) · Node du build de validation : {check.staticEvidence.buildNodeVersion} · Déploiement : <code>{check.staticEvidence.deploymentId}</code> · Empreinte SHA-256 : <code>{check.staticEvidence.artifactHash}</code></p>}{check.findings.slice(0, 20).map((finding, findingIndex) => <p key={findingIndex}><code>{finding.package}@{finding.version}</code> · {finding.id} · {finding.severity}</p>)}{check.findings.length > 20 && <p>{check.findings.length - 20} autre(s) alerte(s) conservée(s) dans le rapport.</p>}</details>)}
          </div>)}
        </details>}
        {closeButton(latest)}
      </MaintenanceDetails>}
      {state?.pendingRuns?.filter(run => run.id !== latest?.id).map(run => <MaintenanceDetails key={run.id} label="Publication à vérifier" status={formatDate(run.updatedAt)} warning>
        <p>{run.message}</p>{closeButton(run)}
      </MaintenanceDetails>)}
      {state && <MaintenanceDetails label="Services et configuration"
        status={canStart && reasons.size ? `${state.targets.length - reasons.size}/${state.targets.length} services éligibles` : undefined}>
        <WordPressManualUpdates run={latest} observations={state?.currentSecurity} targets={state?.targets} />
        {!!state?.currentSecurity?.length && <details className="updates-details"><summary>Rapports de sécurité</summary>
          {state.currentSecurity.map(observation => <details className="updates-security-report" key={observation.targetId}><summary>{state.targets.find(target => target.id === observation.targetId)?.name || "Service"}{observation.check ? ` · ${observation.check.findings.length} signalement(s)` : " · indisponible"}</summary>{observation.error && <p role="status">{observation.error}</p>}{observation.check && <><p>{formatDate(observation.check.checkedAt)} · Ce contrôle ne lance aucune mise à jour. Les rapports des exécutions précédentes restent dans l’historique.</p>{observation.check.findings.map(finding => <FindingDetails key={finding.id} finding={finding} />)}{!observation.check.findings.length && <p>Aucune vulnérabilité connue dans le périmètre contrôlé.</p>}</>}{observation.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</details>)}
        </details>}
        {state?.targets.some(target => target.capability) && <details className="updates-details"><summary>Conditions par type de service</summary><MaintenanceScope targets={state.targets} reasons={reasons} />
        {state?.targets.some(target => target.mode === "image" && target.capability?.adapter === "railway-image") && <p className="updates-note">Images Tailscale Railway : le proxy SOCKS sortant standard dispose d’un parcours dédié. L’image stable est analysée puis la reconnexion et l’accès réseau sont contrôlés. Les alertes non classées déjà présentes restent visibles comme réserves ; les configurations persistantes ou personnalisées demandent une qualification séparée.</p>}
        {state?.targets.some(target => target.provider === "vercel" && target.capability?.workload === "static") && <p className="updates-note">Sites statiques Vercel : Vite, Astro et Create React App sont pris en charge après qualification des sources et de la sortie du build. Les fichiers publiés sont comparés aux empreintes du build validé ; Node sert à la construction locale. Les fonctions serveur, workspaces, variables externes et configurations particulières demandent une qualification séparée.</p>}
        </details>}
        {detail && observations.length > 0 && <details className="updates-details"><summary>Relevés d’hébergement</summary>
          <div className="updates-scope">
            {observations.length ? <ul>
              {observations.map(item => <li key={item.id}>
                {item.label} · <span className={`badge ${item.status === "fresh" ? "sage" : "warning"}`}>{observationLabels[item.status]}</span>
                {item.at && Number.isFinite(Date.parse(item.at)) && <> · Dernière lecture réussie le {formatDate(item.at)}</>}
                {"incident" in item && item.incident && <p>{item.incident.reason} · Incident ouvert le {formatDate(item.incident.openedAt)} · {item.incident.attempts} tentative(s) · Dernière tentative le {formatDate(item.incident.lastAttemptAt)} · Prochaine tentative le {formatDate(item.incident.retryAt)}. Analyse de sécurité en attente de l’inventaire.</p>}
                {item.expiredCatalogs > 0 && <> · {item.expiredCatalogs} vérification(s) de mises à jour expirée(s)</>}
              </li>)}
            </ul> : <p>Aucun relevé d’hébergement associé à ce projet.</p>}
            {state?.automaticControls?.filter(control => control.incident && !(detail.hosting || []).some(site => control.targetId === `wordpress:${site.id}` && site.inventory?.error)).map(control => <p key={control.targetId}>{state.targets.find(target => target.id === control.targetId)?.name} · {control.incident!.reason} · Incident ouvert le {formatDate(control.incident!.openedAt)} · {control.incident!.attempts} tentative(s) · Dernière tentative le {formatDate(control.incident!.lastAttemptAt)} · Prochaine tentative le {formatDate(control.incident!.retryAt)}.</p>)}
          </div>
        </details>}
        {state?.targets.map(target => {
          const wordpressSettings = state.wordpressSettings?.find(item => item.targetId === target.id);
          return <div className="updates-target" key={target.id}><strong>{target.name}</strong><p>{target.provider} · {target.mode === "git" ? "Sources GitHub" : target.mode === "archive" ? "Sources sans Git" : target.mode === "image" ? "Image officielle Railway" : "WordPress"}</p><p>{reasons.get(target.id) || "Maintenance automatique possible après validation."}</p>{wordpressSettings && <WordPressSettings settings={wordpressSettings} />}{target.mode === "archive" && target.capability?.status === "automatic" && !active && <details><summary>{target.configured ? "Sources et accès" : "Configurer une première fois"}</summary><SourceSetup target={target} projectId={projectId} request={request} onSaved={async () => { await refresh(); }} /></details>}</div>;
        })}
        <p className="updates-note">Les tests automatiques et le contrôle HTTPS ne garantissent pas tous les parcours métier. Une restauration de base de données n’est jamais lancée automatiquement.</p>
      </MaintenanceDetails>}
    </div>
  </section>;
}
