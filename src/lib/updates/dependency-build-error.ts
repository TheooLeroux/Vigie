// Provider logs can contain credentials. Only expose known diagnostics with
// bounded package identifiers, never command output or registry addresses.
const name = "(?:@[a-z0-9._-]+/)?[a-z0-9._-]+";
const packages = name + "(?:, " + name + "){0,5}";
const diagnostics = [
  new RegExp("^Source npm à qualifier pour " + name + " \\((?:origine absente|origine non admise|lien local)\\)\\.$"),
  new RegExp("^Aucun ensemble de versions stables compatible\\. (?:Aucune version admissible pour |Contraintes de pairs à vérifier pour )" + packages + "\\.(?: Les versions directes verrouillées servent de minimum\\. Une rétrogradation éventuelle demande un examen distinct\\.)?$"),
  /^Échec du contrôle pnpm (?:install|list|audit|run (?:typecheck|test|build|test:integration|test:e2e))$/,
  /^La commande npm test a dépassé (?:cinq|dix) minutes\.(?: Le lanceur attend une modification des fichiers\.)?$/,
  /^La construction de l’application a dépassé cinq minutes\.$/,
  /^Le contrôle TypeScript a dépassé le délai de dix minutes\.$/,
  /^Installation des navigateurs Playwright impossible sur le constructeur\.$/,
  /^Ce candidat diffère de la version validée par les tests navigateur isolés\.$/,
  /^La source du verrou testé diffère du candidat Vercel\.$/,
  /^Le verrou testé est indisponible\.$/,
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
    const cause = zod ? "Zod 4 refuse l’option errorMap. Adaptez le schéma du formulaire." : "Corrigez l’incompatibilité TypeScript dans les sources.";
    return `Mise à jour bloquée. ${location[1]}, ligne ${location[2]} (${location[3]}). ${cause}`;
  }
}

export function dependencyBuildError(lines: string[]) {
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
