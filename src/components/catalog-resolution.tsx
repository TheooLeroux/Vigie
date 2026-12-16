import type { UpdateResult } from "@/lib/updates/types";
import { matchesSelection } from "@/lib/updates/catalog-preview";

type Selection = NonNullable<UpdateResult["catalogSelection"]>;

export const resolutionLabels = {
  resolved: "Verrou reconstitué · tests à effectuer",
  blocked: "Conflit de dépendances",
  regression: "Combinaison écartée · nouvelles alertes",
  review: "Examen manuel requis",
  incomplete: "Résolution non confirmée",
};

export function CatalogResolution({selection}: {selection?: Selection}) {
  const lock = selection?.lock;
  if (!lock || !selection) return null;
  const different = lock.requested.some(c=>!selection.changes.includes(c));
  const preview=lock.partial?.preview;
  return <details>
    <summary>Résolution stricte {lock.manager} · {lock.attempts} {lock.attempts === 1 ? "essai" : "essais"}</summary>
    <p>Simulation à partir de {selection.examined} dépendances directes. {lock.partial?.trials ?
      "Essais hors ligne sur la révision déployée, sans correction du code. Les réglages privés et le résultat Vercel restent à confirmer." :
      "Les réglages privés, les scripts et la compilation du projet restent à vérifier."}</p>
    {lock.partial && <>
      <p>Alternative à valider · {selection.changes.length} changement(s) direct(s) · aucune alerte supplémentaire détectée.</p>
      {!!lock.partial.held.length && <p>Versions maintenues pour éviter une régression · {lock.partial.held.join(", ")}</p>}
      {!!lock.partial.pins.length && <>
        <p>Règles indirectes nécessaires dans la simulation. Elles remplacent les versions demandées par les parents indiqués. Compatibilité à confirmer.</p>
        <ul>{lock.partial.pins.map(p=><li key={p.parent+">"+p.child}>{p.parent} → {p.child} · {p.from} → {p.to}</li>)}</ul>
      </>}
      <p>Signalements évités · {lock.partial.avoided.join(", ")}</p>
      {preview && matchesSelection(preview,lock.digest) && <>
        <strong>Prévisualisation Vercel · {({ready:"protégée",blocked:"bloquée",incomplete:"à confirmer"})[preview.status]}</strong>
        <p>{preview.message}</p>
        {preview.verification && <p>{preview.verification.message}</p>}
        {preview.homepage && <p className={preview.homepage.http>=500?"maintenance-warning":undefined}>
          <strong>Accueil · HTTP {preview.homepage.http}</strong> — {preview.homepage.message}
        </p>}
        {!!preview.held.length && <p>Versions maintenues pour cet essai · {preview.held.join(", ")}</p>}
        {preview.plan && <p>Verrou testé · {preview.plan.lockDigest.slice(0,12)} · OSV {preview.initial} → {preview.findings}</p>}
        {preview.plan && Object.entries(preview.plan.overrides).map(([parent,pins])=>
          <p key={parent}>Règles testées pour {parent} · {Object.entries(pins).map(([n,v])=>n+" "+v).join(", ")}</p>)}
        {preview.status==="ready" && preview.url && /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(preview.url) &&
          <a href={preview.url} target="_blank" rel="noopener noreferrer">Ouvrir la prévisualisation protégée</a>}
        {preview.trials && <details><summary>Contrôles du candidat</summary>
          <ul>{preview.trials.map((t,i)=><li key={i}>{t.scope} — {t.message}</li>)}</ul>
        </details>}
      </>}
      {!!lock.partial.trials?.length && <>
        <strong>Essais isolés · {preview?.reduction && preview.homepage?.http===200?"validation humaine requise":"publication suspendue"}</strong>
        <ul>{lock.partial.trials.map((t,i)=><li key={i}>
          <strong>{t.scope} · {({passed:"réussi",blocked:"bloqué",incomplete:"à confirmer"})[t.status]}</strong> — {t.message}
        </li>)}</ul>
      </>}
    </>}
    {lock.previousFindings !== undefined && <p>Signalements OSV sur l’inventaire de départ · {lock.previousFindings}. Sur le verrou simulé · {lock.findings}, dont {lock.added} nouveaux.</p>}
    {lock.packages !== undefined && lock.previousFindings === undefined && <p>Comparaison de sécurité initiale indisponible. Aucun gain confirmé.</p>}
    {!!lock.affected?.length && <p className="maintenance-warning">Paquets signalés · {lock.affected.join(", ")}</p>}
    {!!lock.reasons.length && <ul>{lock.reasons.map((s,i)=><li key={i}>{s}</li>)}</ul>}
    {different && <details>
      <summary>Versions initialement envisagées puis écartées</summary>
      <ul>{lock.requested.filter(c=>!selection.changes.includes(c)).map(c=><li key={c}>{c}</li>)}</ul>
    </details>}
    {!!selection.changes.length && <details>
      <summary>Versions du verrou simulé ({selection.changes.length} changements)</summary>
      <ul>{selection.changes.map(c=><li key={c}>{c}</li>)}</ul>
    </details>}
  </details>;
}
