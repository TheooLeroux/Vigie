# SBOM frontend en Preview

Ce pilote collecte les composants du bundle navigateur d’une application dont la commande de compilation est `vite build`. Les fonctions du projet sont publiées dans la même Preview. Leur inventaire logiciel reste à qualifier séparément.

## Génération

Utiliser une copie de travail temporaire des fichiers du déploiement, sous Linux avec Node 24. Installer la chaîne verrouillée avec `npm ci --ignore-scripts --prefix scripts/sbom-preview/toolchain` depuis Vigie. Fournir deux chemins absolus, `VIGIE_SBOM_TOOL_DIR` vers cette installation et `VIGIE_SBOM_PRIVATE_DIR` vers un dossier neuf situé hors de l’application.

Dans la **copie temporaire** de la configuration Vercel, définir la commande de build comme `node /chemin/vers/build-vite.mjs`. Conserver les réglages Vite, les routes et les fonctions de l’application. Utiliser uniquement les variables de Preview. Lancer `vercel build --environment preview --standalone` depuis cette copie. La SBOM est écrite dans le dossier privé sous le nom `frontend.cdx.json`.

## Publication et enregistrement

1. Exécuter `node inspect-output.mjs /chemin/.vercel/output /chemin/prive/frontend.cdx.json`. Le résultat contient les empreintes des fichiers publics, la liste des fonctions et les empreintes globales.
2. Depuis le projet Vercel lié, publier avec `vercel deploy --prebuilt --target preview`. Fournir les métadonnées `vigieSbomFrontendSha256` et `vigieStaticTreeSha256` avec les empreintes retournées. La publication réutilise le build déjà vérifié.
3. Dans une base Neon de test nommée `vigie_sbom_preview`, appliquer `schema.sql`. Avec la connexion d’écriture de cette base et les variables Vercel décrites dans `record.mjs`, exécuter `node record.mjs /chemin/prive/frontend.cdx.json`. Le script vérifie la cible Vercel, son état et son empreinte avant d’insérer le document. Une reprise avec le même document conserve une seule ligne.
4. L’environnement GitHub `vigie-sbom-preview` fournit au job une connexion en lecture seule et une attente JSON contenant `project`, `deployment` et `digest` relevés à la publication. Le job `Vigie SBOM Preview` vérifie le document exact et rejette un autre identifiant. Les logs donnent le nombre de composants. Le document complet reste dans Neon.

Le pilote est limité à la branche de validation. Le workflow de surveillance de production conserve son fonctionnement actuel.
