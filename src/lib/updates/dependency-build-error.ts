// Provider logs can contain credentials. Only expose known diagnostics with
// bounded package identifiers, never command output or registry addresses.
const name = "(?:@[a-z0-9._-]+/)?[a-z0-9._-]+";
const packages = name + "(?:, " + name + "){0,5}";
const diagnostics = [
  new RegExp("^Source npm à qualifier pour " + name + " \\((?:origine absente|origine non admise|lien local)\\)\\.$"),
  new RegExp("^Aucun ensemble de versions stables compatible\\. (?:Aucune version admissible pour |Contraintes de pairs à vérifier pour )" + packages + "\\.(?: Les versions directes verrouillées servent de minimum\\. Une rétrogradation éventuelle demande un examen distinct\\.)?$"),
  /^Échec du contrôle pnpm (?:install|list|audit|run (?:typecheck|test|build|test:integration|test:e2e))$/,
  /^Rapport d’audit pnpm incomplet\.$/,
  /^Conflit npm sans contrainte de pair vérifiable\.$/,
  new RegExp("^Conflit npm sans contrainte de pair directe vérifiable(?: : " + name + "@[0-9.]+ requiert " + name + "(?:, " + name + "@[0-9.]+ requiert " + name + "){0,3})?\\.$"),
  new RegExp("^Arbre npm installé invalide(?: : (?:invalid|missing|extraneous) " + name + "(?:, (?:invalid|missing|extraneous) " + name + "){0,7})?\\.$"),
  /^Node \d+\.\d+\.\d+ ne respecte pas la contrainte du projet\. Une migration Node distincte est nécessaire\.$/,
  /^Le verrou d’origine échoue au contrôle TypeScript\. Reprise interrompue\.$/,
  /^Échec du build sans régression attribuable à une seule dépendance directe\.$/,
  /^Nouvelle alerte sur le verrou pnpm candidat\.$/,
  /^Version de pnpm utilisée en production non confirmée pour cette configuration\.$/,
];

export function dependencyBuildError(lines: string[]) {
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
