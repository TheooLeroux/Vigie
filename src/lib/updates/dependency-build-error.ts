// Provider logs can contain credentials. Only expose known diagnostics with
// bounded package identifiers, never command output or registry addresses.
const name = "(?:@[a-z0-9._-]+/)?[a-z0-9._-]+";
const packages = name + "(?:, " + name + "){0,5}";
const diagnostics = [
  new RegExp("^Source npm à qualifier pour " + name + " \\((?:origine absente|origine non admise|lien local)\\)\\.$"),
  new RegExp("^Aucun ensemble de versions stables compatible\\. (?:Aucune version admissible pour |Contraintes de pairs à vérifier pour )" + packages + "\\.(?: Les versions directes verrouillées servent de minimum\\. Une rétrogradation éventuelle demande un examen distinct\\.)?$"),
  /^Échec du contrôle pnpm (?:install|list|audit|run (?:typecheck|test|build|test:integration|test:e2e))$/,
  /^Rapport d’audit pnpm incomplet\.$/,
  /^Nouvelle alerte sur le verrou pnpm candidat\.$/,
  /^Version de pnpm utilisée en production non confirmée pour cette configuration\.$/,
];

export function dependencyBuildError(lines: string[]) {
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length <= 512 && diagnostics.some(pattern => pattern.test(line))) return line;
  }
}
