import type { UpdateResult } from "@/lib/updates/types";

export function UpdateTrials({review}:{review:NonNullable<UpdateResult["review"]>}) {
  const {decision,trials,correction}=review;
  if (!decision && !trials?.length && !correction) return null;
  const count=decision?.selected.length ?? 0;
  const pending=trials?.filter(t=>t.status!=="passed" && !t.scope.startsWith("Candidat ·")) ?? [];
  const railway=trials?.filter(t=>t.railway && t.status==="passed").at(-1);
  const images=trials?.filter(t=>t.scope.startsWith("Image Railpack") && t.status==="passed");
  const simulations=trials?.filter(t=>t.simulation && t.status==="passed");
  return <div className="update-trials">
    {railway && <section>
      <strong>Railway · démarrage vérifié sur copie</strong>
      <p>{railway.scope} — {railway.message}</p>
    </section>}
    {!!images?.length && <section>
      <strong>Railpack · images démarrées en isolation</strong>
      <ul>{images.map(t=><li key={t.scope}>{t.scope} — {t.message}</li>)}</ul>
    </section>}
    {!!simulations?.length && <section>
      <strong>Vercel · essais réussis sur copie</strong>
      <ul>{simulations.map((t,i)=><li key={i}>{t.scope}
        {!!t.testedChanges?.length && <details>
          <summary>Versions testées</summary>
          <ul>{t.testedChanges.map(c=><li key={c}>{c}</li>)}</ul>
        </details>}
      </li>)}</ul>
      {simulations.some(t=>t.simulation==="application") && <p>La compilation de l’application seule exclut la commande build:vercel.</p>}
      {simulations.some(t=>t.simulation==="export") && <p>L’export utilise les dépendances préparées et la commande build du service, sans vercel-build.</p>}
      {simulations.some(t=>t.simulation==="emit") && <p>L’export sans .git utilise le compilateur TypeScript du projet. Le résultat de vercel-build est indiqué séparément.</p>}
      {simulations.some(t=>t.simulation==="workspace") && <p>La commande vercel-build a réussi sur une archive Git locale avec le cache npm préparé.</p>}
      <p>Essais hors réseau. Le reçu de construction Vercel reste obligatoire avant publication.</p>
    </section>}
    {correction && <section>
      <strong>Correction du code · {({
        incomplete:"Essai incomplet", unconfirmed:"Erreur non reproduite",
        linted:"Avertissement ciblé levé, compilation à confirmer",
        typechecked:"Types validés, compilation à confirmer",
        "compiled-untested":"Compilation réussie en isolation, aucun test détecté",
        blocked:"Essai en échec", compiled:"Compilation réussie en isolation",
      })[correction.status]}</strong>
      <p><code>{correction.file}</code> · ligne {correction.line} · révision <code>{correction.commit.slice(0,8)}</code></p>
      {correction.rule === "zod4"
        ? <p>Remplacer <code>errorMap</code> par <code>error</code> en conservant le message du formulaire.
          {" "}Essai avec Zod {correction.zod?.before} → {correction.zod?.after}. Vérifier les messages de validation du formulaire.</p>
        : correction.variable
        ? <p>Retirer la déclaration inutilisée de <code>{correction.symbol}</code>. {({
          call:"Conserver l’appel à sa place pour préserver ses effets.",
          constant:"Vérifier que la constante reste sans usage.",
          array:"Laisser la position vide dans le tableau et conserver les autres positions.",
          object:"Conserver les autres propriétés. Vérifier les effets éventuels de la lecture de la propriété retirée.",
        })[correction.variable]}</p>
        : <p>Retirer de l’import les noms inutilisés <code>{correction.symbol}</code>. Vérifier les effets éventuels du chargement du module.</p>}
      {correction.fonts && <p>{correction.fonts} fichiers de polices vérifiés dans la compilation hors ligne.</p>}
      {!!correction.additional?.length && <details>
        <summary>Autres changements testés dans la copie ({correction.additional.length})</summary>
        <ul>{correction.additional.map((item,i)=><li key={i}><code>{item.file}</code> · ligne {item.line} · {item.mode==="inside"
          ? <>Déplacer <code>{item.symbol}</code> dans <code>{item.hook}</code></>
          : item.hook ? <>{item.mode && <>Stabiliser avec <code>{item.mode}</code> puis ajouter </>}<code>{item.symbol}</code> aux dépendances de <code>{item.hook}</code></>
          : <>Retirer le nom inutilisé <code>{item.symbol}</code></>}</li>)}</ul>
        {correction.additional.some(item=>item.hook) && <p>Vérifier le comportement des composants lorsque ces dépendances changent et lors du démontage.</p>}
      </details>}
      {!!correction.remaining?.length && <details open>
        <summary>Diagnostics ESLint à traiter ({correction.remaining.length})</summary>
        <ul>{correction.remaining.map((item,i)=><li key={i}><code>{item.file}</code> · ligne {item.line} · <code>{item.rule}</code></li>)}</ul>
      </details>}
      {!!correction.checks?.length && <>
        <strong>Vérifications ciblées de Vigie</strong>
        <ul>{correction.checks.map(({kind,status})=><li key={kind}>{({
          schemaCheck:"Validation du champ et message d’erreur",
          nextPage:"Réponse HTML de la page d’accueil",
          reactPage:"Affichage initial sans session dans un DOM simulé",
          listCheck:"Stabilité et mise à jour des étapes avec des données fictives",
        })[kind]} — {({passed:"réussi",failed:"échec",unknown:"non confirmé"})[status]}</li>)}</ul>
      </>}
      <p>Proposition à examiner séparément du catalogue. Aucune modification du dépôt ni autorisation de publication.</p>
    </section>}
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
