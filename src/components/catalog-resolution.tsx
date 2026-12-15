import type { UpdateResult } from "@/lib/updates/types";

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
      {!!lock.partial.trials?.length && <>
        <strong>Essais isolés · publication suspendue</strong>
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
