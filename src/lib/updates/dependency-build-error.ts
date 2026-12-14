// Provider logs can contain credentials. Only expose known diagnostics with
// bounded package identifiers, never command output or registry addresses.
const name = "(?:@[a-z0-9._-]+/)?[a-z0-9._-]+";
const packages = name + "(?:, " + name + "){0,5}";
const diagnostics = [
  new RegExp("^Avis OSV supplémentaire sur " + name + " : (?:GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-[0-9]{4}-[0-9]{4,10})$"),
  /^L’audit du verrou Vercel dépasse les alertes de la proposition\.$/,
  /^Verrou pnpm autonome requis\.$/,
  /^Le verrou de la production pnpm ne peut plus être reproduit\.$/,
  new RegExp("^Source npm à qualifier pour " + name + " \\((?:origine absente|origine non admise|lien local)\\)\\.$"),
  new RegExp("^Aucun ensemble de versions stables compatible\\. (?:Aucune version admissible pour |Contraintes de pairs à vérifier pour )" + packages + "\\.(?: Les versions directes verrouillées servent de minimum\\. Une rétrogradation éventuelle demande un examen distinct\\.)?$"),
  /^Échec du contrôle pnpm (?:install|list|audit|run (?:typecheck|test|build|test:integration|test:e2e))$/,
  /^La commande npm test a dépassé (?:cinq|dix) minutes\.(?: Le lanceur attend une modification des fichiers\.)?$/,
  /^La construction de l’application a dépassé cinq minutes\.$/,
  /^Le contrôle TypeScript a dépassé le délai de dix minutes\.$/,
  /^Installation des navigateurs Playwright impossible sur le constructeur\.$/,
  /^La version Node du constructeur a changé depuis les tests navigateur\.$/,
  /^Ce candidat diffère de la version validée par les tests navigateur isolés\.$/,
  /^Le constructeur ne fournit pas les bibliothèques système requises par Playwright\.$/,
  /^Rapport d’audit pnpm incomplet\.$/,
  /^Conflit npm sans contrainte de pair vérifiable\.$/,
  new RegExp("^Conflit npm sans contrainte de pair directe vérifiable(?: : " + name + "@[0-9.]+ requiert " + name + "(?:, " + name + "@[0-9.]+ requiert " + name + "){0,3})?\\.$"),
  new RegExp("^Arbre npm installé invalide(?: : (?:invalid|missing|extraneous) " + name + "(?:, (?:invalid|missing|extraneous) " + name + "){0,7})?\\.$"),
  /^Node \d+\.\d+\.\d+ ne respecte pas la contrainte du projet\. Une migration Node distincte est nécessaire\.$/,
  /^Le verrou d’origine échoue au contrôle TypeScript\. Reprise interrompue\.$/,
  /^Échec du build sans régression attribuable à une seule dépendance directe\.$/,
  /^Nouvelle alerte npm sur la combinaison de reprise\.$/,
  /^Nouvelle alerte sur le verrou pnpm candidat\.$/,
  /^Version de pnpm utilisée en production non confirmée pour cette configuration\.$/,
];

// Events arrive newest first. Only the terminal application compilation can
// require a source edit; earlier candidate failures may have been recovered.
export function sourceBuildFailure(lines: string[]) {
  const clean = lines.map(line => line.replace(/\u001b\[[0-9;]*m/g, "").trim());
  const projectFailures = [
    /^Le verrou d’origine échoue au contrôle TypeScript\. Reprise interrompue\.$/,
    new RegExp("^Mise à jour bloquée\\. La plage [0-9xXvV.*^~<>=| +\\-]{1,100} de " + name + " ne propose aucune version stable sans alerte à partir du verrou\\. Alignez " + name + " pour migrer ce paquet\\.$"),
    new RegExp("^Mise à jour bloquée\\. Le verrou du projet fixe " + name + " \\d+\\.\\d+\\.\\d+, incompatible avec la contrainte [0-9xXvV.*^~<>=| +\\-]{1,150}\\.$"),
    new RegExp("^Mise à jour bloquée\\. Le verrou d’origine installe une version incompatible de " + name + "\\.$"),
    new RegExp("^Mise à jour bloquée\\. Le verrou d’origine échoue à l’installation stricte\\. " + name + "@[0-9.]+ requiert " + name + " [0-9xXvV.*^~<>=| +\\-]{1,200}\\.$"),
  ];
  // Vercel may prepend the wrapper failure. Never classify an earlier attempt.
  const finalError = clean.find(line => line && !/^Error: \[BUILD_UTILS_|^Error: Command |^Command .* exited with/.test(line));
  if (finalError && finalError.length < 512 && projectFailures.some(rule => rule.test(finalError))) return finalError;
  const stop = clean.indexOf("Échec du build sans régression attribuable à une seule dépendance directe.");
  if (stop < 0) return;
  if (finalError !== clean[stop]) return;
  const output = clean.slice(stop + 1, stop + 96);
  const boundary = output.findIndex(line => /^(?:Running TypeScript|Vigie verrou|Vigie TypeScript|VIGIE_|> )/.test(line));
  const recent = boundary < 0 ? output : output.slice(0, boundary);
  if (recent.includes("Failed to compile.") && recent.includes("[eslint]") &&
      recent.includes("Treating warnings as errors because process.env.CI = true.")) {
    for (let i = 0; i + 1 < recent.length; i++) {
      const issue = /^Line ([1-9]\d{0,5}):\d{1,5}:\s+.{1,600}\s+(react-hooks\/exhaustive-deps|@typescript-eslint\/no-unused-vars)$/.exec(recent[i]);
      const path = recent[i + 1];
      if (issue && path.length <= 160 && /^src\/(?:[a-zA-Z0-9_-][\w.-]*\/)*[\w-][\w.-]*\.[jt]sx?$/.test(path)) {
        return "Mise à jour bloquée. " + path + ", ligne " + issue[1] + ". Corrigez la règle ESLint " + issue[2] + " pour que la compilation CI réussisse.";
      }
    }
  }
  for (const line of recent) {
    const location = /^(?:\.\/)?((?:[\w@()-][\w.@()-]*\/){0,16}[\w-][\w.-]*\.tsx?)\(([1-9]\d{0,5}),(?:[1-9]\d{0,4})\): error (TS\d{4,5}):/.exec(line);
    if (!location || location[1].length > 160 || location[1].split("/").includes("node_modules")) continue;
    const zod = recent.some(text => text.includes("'errorMap' does not exist") && text.includes("Zod"));
    const cause = zod ? "Zod 4 refuse l’option errorMap. Adaptez le schéma du formulaire." :
      ["TS2305", "TS2724", "TS2614"].includes(location[3]) ? "Export introuvable. Vérifiez les imports et l’API de la version candidate." :
      ["TS2339", "TS2551"].includes(location[3]) ? "Propriété introuvable. Vérifiez les types et les changements d’API de la version candidate." :
      "Corrigez l’incompatibilité TypeScript dans les sources.";
    return `Mise à jour bloquée. ${location[1]}, ligne ${location[2]} (${location[3]}). ${cause}`;
  }
}

const stageMarker = /^VIGIE_STEP (?:installation|typecheck|tests|compilation|audit|verrou initial)$/;
function terminalStage(lines: string[]) {
  const end = lines.findIndex(line => stageMarker.test(line.trim()));
  return end < 0 ? lines : lines.slice(0, end);
}
export function dependencyBuildError(events: string[]) {
  const lines = terminalStage(events);
  if (lines.some(s => s.includes("Host system is missing dependencies to run browsers") || /error while loading shared libraries: lib[\\w.-]+\\.so/.test(s)) &&
      lines.some(s => /browserType\\.launch|ms-playwright/.test(s)))
    return "Le constructeur ne fournit pas les bibliothèques système requises par Playwright.";
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length <= 512 && diagnostics.some(pattern => pattern.test(line))) return line;
  }
}

export function railwayPnpmError(lines: string[], output: string) {
  const message = dependencyBuildError(lines);
  if (!message?.startsWith("Échec du contrôle pnpm ")) return message;
  const marker = "VIGIE_PNPM_STEP " + message.slice("Échec du contrôle pnpm ".length);
  const last = output.lastIndexOf(marker + "\n");
  if (last < 0) return message;
  const tail = output.slice(last + marker.length).slice(-16_384);
  const code = /\b(ERR_PNPM_[A-Z_]{1,60}|TS\d{4,5})\b/.exec(tail)?.[1];
  return code ? message + " (" + code + ")." : message;
}

// Events arrive newest first. Show only known phase names and error codes;
// dependency scripts can print credentials or arbitrary application output.
export function buildStopDiagnostic(lines: string[], state: string, hasJournal: boolean) {
  if (state === "BLOCKED") return "Hébergement · Vercel a bloqué le candidat. Vérifiez la protection et les autorisations du déploiement.";
  if (state === "CANCELED" || state === "DELETED") return "Hébergement · Le candidat a été annulé ou retiré. Vérifiez son historique chez Vercel.";
  const clean = lines.map(s => s.trim());
  const known = dependencyBuildError(clean);
  if (known === "Le verrou de la production pnpm ne peut plus être reproduit.")
    return "Publication suspendue · Récupérez le verrou pnpm du déploiement actif et vérifiez son empreinte avant de relancer.";
  if (known === "Verrou pnpm autonome requis.")
    return "Projet · Vérifiez le verrou pnpm unique et l’empreinte de pnpm-workspace.yaml au commit déployé.";
  if (known?.startsWith("Avis OSV supplémentaire") || known?.startsWith("L’audit du verrou Vercel"))
    return "Publication suspendue · " + known;
  if (known === "Le verrou d’origine échoue au contrôle TypeScript. Reprise interrompue.")
    return "Projet · Le contrôle TypeScript échoue aussi avec le verrou initial. Corrigez la révision de référence.";
  if (known && /Playwright|navigateur|version Node du constructeur/.test(known))
    return "Vigie · Vérification de l’environnement navigateur. Comparez le runtime et les empreintes du candidat avec la preuve isolée.";
  const original = clean.includes("VIGIE_BASELINE installation passed") ? " Le verrou initial passe l’installation stricte." :
    clean.includes("VIGIE_BASELINE installation unknown") ? " L’installation du verrou initial reste à confirmer." :
    clean.includes("Vigie TypeScript du verrou initial confirmé") ? " Le verrou initial passe TypeScript." : "";
  const marker = clean.find(s => stageMarker.test(s));
  const recent = terminalStage(clean);
  const code = recent.map(line => /^(?:npm (?:error|ERR!) code |\s*)(ERESOLVE|EBADENGINE|EAI_AGAIN|ENETUNREACH|ETIMEDOUT|ENOSPC)\b/i.exec(line)?.[1]?.toUpperCase()).find(Boolean);
  const phase = marker?.slice(11) || (code ? "installation" : "construction");
  if (code && ["EAI_AGAIN","ENETUNREACH","ETIMEDOUT","ENOSPC"].includes(code))
    return "Hébergement · "+phase+" ("+code+"). Vérifiez les ressources et le réseau du constructeur.";
  if (code) return "Vigie · "+phase+" ("+code+")."+(original || " Comparez le verrou initial et le candidat avant d’attribuer l’erreur au projet.");
  return "Vigie · Étape "+phase+"."+original+" "+(hasJournal && lines.length ? "Cause non confirmée dans le journal du candidat." : "Journal du constructeur indisponible.")+" Vérifiez le déploiement associé.";
}
