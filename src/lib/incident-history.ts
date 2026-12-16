import { investigationArea, latestAssessment } from "./incident-followup";
import type { AutomaticControlSchedule } from "./automatic-control-state";
import { activityOutcome } from "./activity-model";
import { readActivity } from "./db";
import { isPostgres } from "./storage";
import type { Activity, Workspace } from "./types";
import { updateStorage } from "./updates/storage";
import { unavailableNpmPackage } from "./updates/assessment-schedule";

export type Evidence = {
  projectId: string; createdAt: string; updatedAt: string; purpose?: string; stage: string;
  message?: string; targets: string[]; sources?: Record<string, string>; replacement?: boolean;
  results: { id: string; stage: string; reason?: string; assessed?: boolean; restricted?: boolean; limited: boolean; blocked: boolean; preliminary: boolean; published: boolean; checkpoint?: "vercel" | "tailscale"; npmFailure?: string; catalogChanges?: string[] }[];
};
export type AssessmentCounts = Record<"complete" | "limited" | "blocked" | "empty" | "failed", number>;

// Classify a specific failed or successful read inside the database. Never
// send the per-service logs, tokens or deployment identifiers to the browser.
function receipt(postgres: boolean) {
  const field = (name: string) => postgres ? "r->>'" + name + "'" : "json_extract(r.value,'$." + name + "')";
  const message = field("message");
  const stage = field("stage");
  const active = "coalesce(" + field("previousDeploymentId") + ",'') <> ''";
  return `'published',coalesce(${field("deploymentId")},'') <> '' OR
      ${message} = 'Versions WordPress publiées et vérifiées.',
    'npmFailure',CASE WHEN ${stage}='failed' AND ${message} LIKE 'Catalogue npm de % temporairement indisponible (HTTP %).' THEN ${message} END,
    'catalogChanges',${postgres ? "r->'catalogSelection'->'changes'" : "json_extract(r.value,'$.catalogSelection.changes')"},
    'checkpoint',CASE
      WHEN ${stage}='failed' AND ${message} IN ('La récolte ne décrit plus la production Vercel active.',
        'La production Vercel a changé depuis le début du bilan.',
        'La production Vercel a changé. Actualisez le relevé.') THEN 'vercel'
      WHEN ${stage}='failed' AND (${message}='Le registre officiel refuse la lecture de l’image (403).'
        OR ${message} LIKE 'Tailscale · versions GitHub · HTTP 403.%'
        OR ${message} LIKE 'Tailscale · authentification Docker · HTTP 403.%'
        OR ${message} LIKE 'Tailscale · manifeste Docker · HTTP 403.%') THEN 'tailscale'
      WHEN ${stage}='completed' AND ${active} AND ${message} LIKE 'Vercel · % Node %'
        AND ${field("catalogSelection")} IS NOT NULL THEN 'vercel'
      WHEN ${stage}='completed' AND ${active} AND (
        ${message}='Retour à l’image précédente confirmé. Aucune autre image admissible. Vérifier la cause du retour avant de réessayer cette version sur Railway.'
        OR ${field("imageUpdate")} IS NOT NULL) THEN 'tailscale'
    END`;
}

// Project only the fields needed to correlate attempts. The worker's full
// reports, logs and deployment receipts stay out of the API response.
export async function incidentEvidence(workspace: Workspace, projectId?: string): Promise<Evidence[]> {
  if (workspace !== "live") return [];
  const db = await updateStorage();
  // SQLite can drop the JSON subtype at a subquery boundary. Reapply
  // json() so the outer object always contains arrays, not quoted strings.
  const projection = isPostgres() ? `jsonb_build_object(
    'targets', (SELECT jsonb_agg(t->>'id' ORDER BY ord) FROM jsonb_array_elements(d->'targets') WITH ORDINALITY AS targets(t,ord)),
    'results', (SELECT jsonb_agg(jsonb_build_object('id',r->>'targetId','stage',r->>'stage',
      'assessed',r->>'assessment' IS NOT NULL, 'restricted',r->'assessment'->>'limitation' IS NOT NULL,
      'reason',CASE WHEN r->>'stage'='failed' OR coalesce(r->'review'->>'blocker','') <> ''
        THEN left(coalesce(nullif(r->'review'->>'blocker',''),r->>'message'),400) END,
      'blocked',coalesce(r->'review'->>'blocker','') <> '',
      'preliminary',r->>'preflightOnly'='true' OR r->>'review' IS NOT NULL OR r->'catalogSelection'->>'simulated'='true',
      'limited',r->'assessment'->>'limitation' IS NOT NULL OR coalesce(r->'warnings','[]'::jsonb) <> '[]'::jsonb,
      ${receipt(true)}))
      FROM jsonb_array_elements(d->'results') AS results(r))
  )::text` : `json_object(
    'targets',json((SELECT json_group_array(json_extract(t.value,'$.id')) FROM json_each(d,'$.targets') t)),
    'results',json((SELECT json_group_array(json_object('id',json_extract(r.value,'$.targetId'),'stage',json_extract(r.value,'$.stage'),
      'assessed',json_extract(r.value,'$.assessment') IS NOT NULL, 'restricted',json_extract(r.value,'$.assessment.limitation') IS NOT NULL,
      'reason',CASE WHEN json_extract(r.value,'$.stage')='failed' OR coalesce(json_extract(r.value,'$.review.blocker'),'') <> ''
        THEN substr(coalesce(nullif(json_extract(r.value,'$.review.blocker'),''),json_extract(r.value,'$.message')),1,400) END,
      'blocked',coalesce(json_extract(r.value,'$.review.blocker'),'') <> '',
      'preliminary',json_extract(r.value,'$.preflightOnly') OR json_extract(r.value,'$.review') IS NOT NULL
        OR json_extract(r.value,'$.catalogSelection.simulated'),
      'limited',json_extract(r.value,'$.assessment.limitation') IS NOT NULL
        OR json_array_length(r.value,'$.warnings') > 0,
      ${receipt(false)}))
      FROM json_each(d,'$.results') r)))`;
  const rows = await db.prepare(`WITH runs AS MATERIALIZED (
    SELECT project_id,stage,${isPostgres() ? "data::jsonb" : "data"} AS d FROM update_runs
    WHERE stage IN ('completed','failed','attention') ${projectId ? "AND project_id=?" : ""}
  ) SELECT project_id AS "projectId",stage,json_extract(d,'$.purpose') AS purpose,
    json_extract(d,'$.createdAt') AS "createdAt",json_extract(d,'$.updatedAt') AS "updatedAt",
    CASE WHEN stage <> 'completed' THEN json_extract(d,'$.message') END AS message,
    CASE WHEN json_extract(d,'$.requestId') LIKE 'replacement-%' THEN 1 ELSE 0 END AS replacement,
    json_extract(d,'$.assessmentSources') AS identities,
    ${projection} AS proof FROM runs ORDER BY "createdAt"`).all(...(projectId ? [projectId] : [])) as (Evidence & {proof:string; identities?:string})[];
  return rows.map(({proof, identities, ...row}) => {
    const { targets, results } = JSON.parse(proof);
    return { ...row, sources: identities ? JSON.parse(identities) : undefined, targets: targets || [], results: results || [] };
  });
}

function hasResults(run: Evidence) {
  return run.targets.length > 0 && run.targets.length === run.results.length &&
    new Set(run.targets).size === run.targets.length &&
    run.targets.every(id => id && run.results.some(r => r.id === id && r.stage === "completed"));
}

export function assessmentCounts(runs: Evidence[], since?: string) {
  const counts: AssessmentCounts = { complete: 0, limited: 0, blocked: 0, empty: 0, failed: 0 };
  for (const run of runs) {
    if (run.purpose !== "assessment" || (since && run.createdAt < since)) continue;
    if (run.stage !== "completed") counts.failed++;
    else if (!run.results.length) counts.empty++;
    else if (run.results.some(r => r.blocked)) counts.blocked++;
    else if (!hasResults(run) || run.results.some(r => r.limited || r.preliminary)) counts.limited++;
    else counts.complete++;
  }
  return counts;
}

function guidance(item: Activity) {
  const reason = item.detail;
  if (/TS2769|ESLint|TypeScript|git archive HEAD|GIT_METADATA/.test(reason))
    return ["Code du projet", "Reproduire le contrôle sur la révision active et corriger le code ou le script du dépôt."];
  if (/plage .*version stable|conflit npm|verrou .*incompatible|arbre npm|installation stricte/i.test(reason))
    return ["Dépendances", "Comparer les versions verrouillées aux contraintes du manifeste et des dépendances parentes."];
  if (/Trivy|image refusée/i.test(reason))
    return ["Image candidate", "Conserver l’image active et vérifier les résultats de validation de la prochaine candidate."];
  if (/source Git|dépôt et le commit|runtime Node est géré|build sans régression/i.test(reason))
    return ["Configuration", "Vérifier la révision, le constructeur et les paramètres de la production active."];
  if (/HTTP 503/i.test(reason) && /WordPress|wp-cli|agent PHP/i.test(reason))
    return ["Disponibilité WordPress", "Vérifier le dernier signal de l’agent et les ressources PHP. Respecter le délai de reprise indiqué par l’hébergeur."];
  if (/process_limit/i.test(reason))
    return ["Agent WordPress", "Vérifier la limite de processus PHP et les tâches qui se chevauchent avant de relancer."];
  if (/GitHub Actions|aucun résultat actuel confirmé/i.test(reason))
    return ["Exécuteur de bilan", "Vérifier le démarrage du workflow GitHub Actions, puis la dernière étape terminée avant de relancer."];
  if (/HTTP (?:429|50[234])|limite temporairement/.test(reason))
    return ["Service externe", "Vérifier la prochaine collecte et le délai demandé par le serveur."];
  if (/command_failed|process_limit|agent WordPress|sauvegarde WordPress/i.test(reason))
    return ["Agent WordPress", "Contrôler la tâche PHP, les ressources et les journaux de l’agent avant une nouvelle installation."];
  if (/Tailscale · (connexion|état|instance|version du client|identité|le service)/i.test(reason))
    return ["Sonde Railway", "Vérifier la connexion et la version du client Tailscale sur le déploiement actif avant de réessayer."];
  if (/pnpm|types Node|Runtime Node|contrainte.*Node|Vercel construit le candidat avec Node/i.test(reason))
    return ["Environnement Node", "Comparer Node et le gestionnaire de paquets du constructeur avec les versions requises dans le dépôt."];
  if (/préparation interrompue|préparation arrêtée|aucun parent stable compatible|aucune version parente|aucune version admissible|aucun ensemble de versions stables/i.test(reason))
    return ["Dépendances", "Examiner la dépendance parente et les contraintes de version avant un nouvel essai."];
  if (/étape docker|test Docker/i.test(reason))
    return ["Exécuteur de bilan", "Contrôler le démarrage de Docker et la première commande en échec dans GitHub Actions."];
  if (/Tailscale|registre|Docker|Image · HTTP 403/i.test(reason))
    return ["Accès externe", "Vérifier l’étape refusée depuis le serveur de bilan. Conserver la version active."];
  if (/déploiement a changé|périmé|a expiré|observation .*expirée/i.test(reason))
    return ["Collecte Vigie", "Actualiser le relevé de production avant de relancer."];
  if (/constructeur|configuration|routage|commande de build|production statique|NIXPACKS|Vercel construit|commande de construction/i.test(reason))
    return ["Configuration", "Comparer la configuration effective et celle du prochain déploiement."];
  if (item.action === "updates.source.failed")
    return ["Sources du site", "Vérifier la correction sur la révision concernée avant publication."];
  if (item.action === "updates.vercel.failed" || /Construction Vercel arrêtée/.test(reason))
    return ["Publication Vercel", "Retrouver la première erreur dans le journal du candidat et vérifier la production active avant une nouvelle publication."];
  if (item.action.startsWith("hosting."))
    return ["Surveillance", "Vérifier le dernier relevé du service et l’accès à l’hébergeur."];
  return ["À diagnostiquer", "Consulter les contrôles du service dans sa fiche avant toute relance."];
}

// A successful catalogue read only resolves the corresponding read failure.
// Never infer that a deployment succeeded, or that another service recovered.
function recoveredRead(failed: Evidence, history: Evidence[]) {
  const failures = failed.results.filter(r => r.stage !== "completed");
  const [failure] = failures;
  if (failures.length !== 1 || !failure.id ||
      failed.targets.length !== failed.results.length || new Set(failed.targets).size !== failed.targets.length ||
      !failed.targets.every(id => failed.results.some(r => r.id === id))) return;
  const name = failure.npmFailure && unavailableNpmPackage(failure.npmFailure);
  if (name && failed.sources?.[failure.id]) {
    // A catalog can be reachable even when strict installation is blocked.
    // Only a version selected for this exact package proves this read.
    const next = history.find(run => run.purpose === "assessment" && run.stage === "completed" &&
      run.createdAt > failed.updatedAt && run.sources?.[failure.id] === failed.sources?.[failure.id] &&
      run.targets.filter(id => id === failure.id).length === 1 && run.results.filter(r => r.id === failure.id).length === 1 &&
      run.results.some(r => r.id === failure.id && r.stage === "completed" && Array.isArray(r.catalogChanges) &&
        r.catalogChanges.some(change => typeof change === "string" && change.startsWith(name + " · ") && change.includes(" → "))));
    if (next) return { at: next.updatedAt, checkpoint: "npm" as const };
  }
  if (!failure.checkpoint) return;
  const next = history.find(run => run.purpose === "assessment" && run.createdAt > failed.updatedAt &&
    run.targets.includes(failure.id) && run.results.filter(r => r.id === failure.id).length === 1 &&
    run.results.some(r => r.id === failure.id && r.stage === "completed" && !r.blocked && r.checkpoint === failure.checkpoint));
  if (next) return { at: next.updatedAt, checkpoint: failure.checkpoint };
}

export type IncidentRow = { legacyTarget?: string; publicationAt?: string; data: string; detail: string; recovery: string | null };
type Occurrence = { failure: number; recovery?: number };
function periodMetrics(timelines: Map<string, Occurrence[]>, now: number, deferrals: string[], days: number, runs: Evidence[]) {
  const start = now - days * 86_400_000;
  const within = (t: number) => t >= start && t <= now;
  let failures = 0, priorFailures = 0, baseline = false;
  const previous = start - days * 86_400_000;
  let groups = 0, repeated = 0, recovered = 0, relapsed = 0, elapsed = 0, recoveries = 0;
  for (const history of timelines.values()) {
    const events = history.filter(e => within(e.failure));
    failures += events.length;
    priorFailures += history.filter(e => e.failure >= previous && e.failure < start).length;
    if (history.some(e => e.failure <= previous)) baseline = true;
    if (!events.length) continue;
    groups++;
    if (events.length > 1) repeated++;
    // Newest first. Count only the last failure before each recovery.
    let relapse = false, resolved = false;
    for (const [i, event] of events.entries()) {
      if (!event.recovery || event.recovery < event.failure || event.recovery > now) continue;
      if (i && event.recovery >= events[i-1].failure) continue;
      if (i) relapse = true;
      resolved = true;
      recoveries++;
      elapsed += event.recovery - event.failure;
    }
    if (resolved) recovered++;
    if (relapse) relapsed++;
  }
  const retries = runs.filter(r => r.purpose === "assessment" && r.replacement && within(Date.parse(r.createdAt)));
  return { days, groups, repeated, recovered, relapsed, recoveries, failures,
    priorFailures: baseline ? priorFailures : null,
    retries: retries.length, successfulRetries: retries.filter(r => r.stage === "completed" && hasResults(r) &&
      !r.results.some(result => result.blocked)).length,
    meanMinutes: recoveries ? Math.round(elapsed / recoveries / 60000) : null,
    deferred: deferrals.filter(t => within(Date.parse(t))).length };
}
export type IncidentPeriod = ReturnType<typeof periodMetrics>;

export function incidentReport(rows: IncidentRow[], runs: Evidence[], now: number, deferrals?: string[], controls = new Map<string, AutomaticControlSchedule>()) {
  const timelines = new Map<string, Occurrence[]>();
  const groups = new Map<string, Activity>();
  const byProject = new Map<string, Evidence[]>();
  for (const run of runs) {
    if (!byProject.has(run.projectId)) byProject.set(run.projectId, []);
    byProject.get(run.projectId)!.push(run);
  }
  // Rows arrive newest first. A cleared alert is still an incident.
  for (const row of rows) {
    const item = readActivity(row);
    if (activityOutcome(item) !== "failure") continue;
    const raw = JSON.parse(row.data) as Activity;
    const history = item.projectId ? byProject.get(item.projectId) || [] : [];
    const monitoring = ["hosting.inventory_failed", "hosting.failed", "hosting.control_failed"].includes(item.action);
    const assessment = item.action === "updates.assessment_failed";
    const failed = (assessment || item.action === "updates.failed") && history.find(r =>
      r.projectId === item.projectId && (r.purpose === "assessment") === assessment &&
      r.stage !== "completed" && r.createdAt <= item.createdAt && r.updatedAt >= item.createdAt && r.message === raw.detail);
    const scope = failed ? failed.targets.slice().sort() : [item.targetId || row.legacyTarget];
    // Do not collapse different causes behind the same sanitized fallback.
    const cause = raw.detail.replace(/ après \d+ s\./g, ".").replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, "…");
    const key = JSON.stringify([item.projectId, item.action, scope, cause]);
    const prior = groups.get(key)?.incident;
    const retry = failed && history.find(r => r.projectId === item.projectId && r.stage === "completed" &&
      (r.purpose === "assessment") === assessment && r.createdAt > failed.updatedAt && hasResults(r) &&
      r.targets.length === failed.targets.length && r.targets.every(id => failed.targets.includes(id)) &&
      r.results.every(result => !result.blocked && !result.preliminary && (assessment ? !result.restricted : result.published)));
    const sourceRetry = item.action === "updates.source.failed" && item.targetId && history.find(r =>
      r.projectId === item.projectId && r.purpose !== "assessment" && r.createdAt > item.createdAt &&
      r.results.some(result => result.id === item.targetId && result.stage === "completed" && result.published));
    const read = failed && assessment ? recoveredRead(failed, history) : undefined;
    const recoveredAt = row.publicationAt || row.recovery || read?.at || (retry && retry.updatedAt) || (sourceRetry && sourceRetry.updatedAt) || undefined;
    const timeline = timelines.get(key) || [];
    timeline.push({ failure: Date.parse(item.createdAt), recovery: recoveredAt ? Date.parse(recoveredAt) : undefined });
    timelines.set(key, timeline);
    if (prior) {
      prior.count++;
      prior.firstAt = item.createdAt;
      continue;
    }
    const [origin, advice] = guidance(item);
    const delayed = monitoring && !recoveredAt && now - Date.parse(item.createdAt) >= 60 * 60_000;
    const state = recoveredAt ? "recovered" : monitoring || failed || item.targetId || row.legacyTarget ? "open" : "unverified";
    const followUp = (state === "open" || read?.checkpoint === "npm") && !monitoring ? latestAssessment(history, failed || undefined,
      item.targetId || row.legacyTarget, item.createdAt, now, controls) : undefined;
    groups.set(key, { ...item, incident: { origin, area: investigationArea(origin), followUp, advice, state, recoveredWithWarnings: (assessment && retry && !read && retry.results.some(result => result.limited)) || undefined, firstAt: item.createdAt, count: 1, recoveredAt, verifiedPublication: row.publicationAt ? true : undefined, recoveredRead: read?.checkpoint, delayed } });
  }
  for (const [key, entries] of timelines) {
    const relapses = entries.filter((entry,i) => i > 0 && entry.recovery && entry.recovery >= entry.failure &&
      entry.recovery < entries[i-1].failure).length;
    if (relapses) groups.get(key)!.incident!.relapses = relapses;
  }
  return {
    groups: [...groups.values()].sort((a,b) => Number(a.incident!.state === "recovered") - Number(b.incident!.state === "recovered")),
    periods: deferrals && [7, 30].map(days => periodMetrics(timelines, now, deferrals, days, runs)),
  };
}
