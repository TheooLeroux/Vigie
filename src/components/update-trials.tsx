import type { UpdateResult } from "@/lib/updates/types";

export function UpdateTrials({review}:{review:NonNullable<UpdateResult["review"]>}) {
  const {decision,trials}=review;
  if (!decision && !trials?.length) return null;
  const count=decision?.selected.length ?? 0;
  const pending=trials?.filter(t=>t.status!=="passed" && !t.scope.startsWith("Candidat ·")) ?? [];
  return <div className="update-trials">
    {decision && <>
      <strong>{count ? (count===1?"1 changement validé hors ligne":count+" changements validés ensemble hors ligne") :
        "Aucune combinaison validée hors ligne"}</strong>
      {decision.limited && <p>Limite d’essais atteinte. D’autres combinaisons restent à tester.</p>}
      {!!count && <details>
        <summary>Versions retenues ({count})</summary>
        <ul>{decision.selected.map(item=><li key={item}>{item}</li>)}</ul>
      </details>}
      {!!decision.deferred.length && <details>
        <summary>Versions écartées ou à confirmer ({decision.deferred.length})</summary>
        <ul>{decision.deferred.map(({change,reason})=><li key={change}>{change} — {reason}</li>)}</ul>
      </details>}
    </>}
    {pending.map((t,i)=><p key={i}><strong>{t.scope}</strong> — {t.message}</p>)}
    {!!trials?.length && <details>
      <summary>Résultats des contrôles ({trials.length})</summary>
      <ul>{trials.map(({scope,status,message},i)=><li key={i}>
        <strong>{scope} · {status==="passed"?"Vérifié":status==="blocked"?"Bloqué":"À confirmer"}</strong> — {message}
      </li>)}</ul>
    </details>}
  </div>;
}
