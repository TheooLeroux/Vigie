import type { IncidentPeriod } from "@/lib/incident-history";
import type { IncidentWatch } from "@/lib/incident-watch";
import { RecordLink } from "./record-link";
import { formatDate } from "./ui";

const labels = {
  blocked: "Blocage constaté",
  partial: "Contrôle partiel",
  checked: "Contrôle réussi",
  unknown: "Bilan à actualiser",
  relapsed: "Récidives",
};
export type FollowUps = Record<keyof typeof labels, number>;

export function FollowUpFilters({ counts, selected, select }: {
  counts: FollowUps; selected: string; select: (state: string) => void;
}) {
  return <div className="incident-states incident-follow-ups" role="group" aria-label="Suivi des incidents">
    {Object.entries(labels).map(([key,label]) =>
      <button key={key} type="button" aria-pressed={selected === key} onClick={() => select(selected === key ? "" : key)}>
        {label} <b>{counts[key as keyof FollowUps]}</b>
      </button>)}
  </div>;
}

export function WatchList({ watch, onProject }: {watch: IncidentWatch; onProject: (id:string) => void}) {
  const count = new Set(watch.map(entry => entry.projectId)).size;
  if (!count) return null;
  return <details>
    <summary>Surveillance · {count} {count > 1 ? "projets" : "projet"} à vérifier</summary>
    <p>Les contrôles des services du dernier bilan sont attendus sous une heure. Un bilan reste valable 24 h. Vérifiez un traitement après 10 min sans signal ou 15 min sans progrès confirmé. Pour les bilans en file, le seuil est de 2 h.</p>
    <ul className="incident-watch">
      {watch.map((entry,index) => <li key={entry.projectId + entry.issue + index}>
        <RecordLink href={`/?project=${encodeURIComponent(entry.projectId)}`} onNavigate={() => onProject(entry.projectId)}>{entry.name}</RecordLink>
        <span>{entry.issue === "control" ? `Contrôle absent, expiré ou en échec pour ${entry.services} ${entry.services === 1 ? "service" : "services"}`
          : entry.issue === "queued" ? "Bilan en attente depuis au moins 2 h"
          : entry.issue === "stalled" ? "Traitement sans progrès confirmé" : entry.issue === "silent" ? "Traitement sans signal" : entry.issue === "stale" ? "Bilan expiré" : "Aucun bilan enregistré"}
          {entry.at && ` · ${formatDate(entry.at)}`}</span>
      </li>)}
    </ul>
  </details>;
}

export function IncidentPeriods({ periods }: { periods: IncidentPeriod[] }) {
  const duration = (minutes: number | null) => {
    if (minutes === null) return "—";
    if (minutes < 1) return "< 1 min";
    if (minutes < 60) return minutes + " min";
    return Math.floor(minutes / 60) + " h " + String(minutes % 60).padStart(2, "0");
  };
  return <details>
    <summary>Récidives et délais sur 7 et 30 jours</summary>
    <table className="incident-periods" aria-label="Suivi des incidents par période">
      <thead><tr><th scope="col">Indicateur</th>
        {periods.map(p => <th scope="col" key={p.days}>{p.days} jours</th>)}</tr></thead>
      <tbody>
        <tr><th scope="row">Échecs enregistrés</th>
          {periods.map(p => <td key={p.days}>{p.failures}</td>)}</tr>
        <tr><th scope="row">Échecs sur la période précédente</th>
          {periods.map(p => <td key={p.days}>{p.priorFailures ?? "—"}</td>)}</tr>
        <tr><th scope="row">Groupes avec plusieurs échecs</th>
          {periods.map(p => <td key={p.days}>{p.groups ? p.repeated + "/" + p.groups : "—"}</td>)}</tr>
        <tr><th scope="row">Récidives après reprise</th>
          {periods.map(p => <td key={p.days}>{p.recovered ? <>{Math.round(100 * p.relapsed / p.recovered)} % <small>({p.relapsed}/{p.recovered})</small></> : "—"}</td>)}</tr>
        <tr><th scope="row">Délai moyen de reprise</th>
          {periods.map(p => <td key={p.days}>{duration(p.meanMinutes)}</td>)}</tr>
        <tr><th scope="row">Reprises confirmées</th>
          {periods.map(p => <td key={p.days}>{p.recoveries}</td>)}</tr>
        <tr><th scope="row">Relances Vercel terminées sans blocage</th>
          {periods.map(p => <td key={p.days}>{p.retries ? p.successfulRetries + "/" + p.retries : "—"}</td>)}</tr>
        <tr><th scope="row">Bilans automatiques évités</th>
          {periods.map(p => <td key={p.days}>{p.deferred}</td>)}</tr>
      </tbody>
    </table>
    <p>Parmi les groupes rétablis au moins une fois, la récidive mesure la part qui a connu un nouvel échec.
      Le délai part du dernier échec avant chaque reprise.</p>
    <p>Seuls les échecs conservés dans la période sont pris en compte. La comparaison reste vide si l’historique est trop court. Les reports sont comptés depuis l’activation du suivi, une fois par projet et par jour.</p>
  </details>;
}
