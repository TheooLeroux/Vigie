# SBOM frontend en Preview

Ce pilote collecte les composants du bundle navigateur d’une application dont la commande de compilation est `vite build`. Il inventorie aussi les paquets npm identifiables dans chaque fonction Node publiée au format autonome.

## Génération

Utiliser une copie de travail temporaire des fichiers du déploiement, sous Linux avec Node 24. Installer la chaîne verrouillée avec `npm ci --ignore-scripts --prefix scripts/sbom-preview/toolchain` depuis Vigie. Fournir deux chemins absolus, `VIGIE_SBOM_TOOL_DIR` vers cette installation et `VIGIE_SBOM_PRIVATE_DIR` vers un dossier neuf situé hors de l’application.

Dans la **copie temporaire** de la configuration Vercel, définir la commande de build comme `node /chemin/vers/build-vite.mjs`. Conserver les réglages Vite, les routes et les fonctions de l’application. Utiliser uniquement les variables de Preview. Lancer `vercel build --environment preview --standalone` depuis cette copie. La SBOM est écrite dans le dossier privé sous le nom `frontend.cdx.json`.

## Publication et enregistrement

1. Exécuter `node inspect-output.mjs /chemin/.vercel/output /chemin/prive/frontend.cdx.json`. Le résultat contient les empreintes des fichiers publics, la liste des fonctions et les empreintes globales.
2. Depuis le projet Vercel lié, publier avec `vercel deploy --prebuilt --target preview`. Fournir les métadonnées `vigieSbomFrontendSha256` et `vigieStaticTreeSha256` avec les empreintes retournées. La publication réutilise le build déjà vérifié.
3. Dans une base Neon de test nommée `vigie_sbom_preview`, appliquer `schema.sql`. Avec la connexion d’écriture de cette base et les variables Vercel décrites dans `record.mjs`, exécuter `node record.mjs /chemin/prive/frontend.cdx.json`. Le script vérifie la cible Vercel, son état et son empreinte avant d’insérer le document. Une reprise avec le même document conserve une seule ligne.
4. L’environnement GitHub `vigie-sbom-preview` fournit au job une connexion en lecture seule et une attente JSON contenant `project`, `deployment` et `digest` relevés à la publication. Le job `Vigie SBOM Preview` vérifie le document exact et rejette un autre identifiant. Les logs donnent le nombre de composants. Le document complet reste dans Neon.

Le pilote est limité à la branche de validation. Le workflow de surveillance de production conserve son fonctionnement actuel.

## Fonctions API autonomes

Appliquer `functions-schema.sql` dans la base de Preview. Donner au rôle de collecte la lecture des entrées et la lecture/insertion des relevés de fonctions. Le rôle de vérification utilise uniquement la lecture.

Pour une Preview READY, `stage-functions.mjs` compare les routes Vercel aux dossiers de fonctions autonomes, conserve la liste des fichiers et leurs empreintes, puis relit les manifestes npm par identifiant de contenu. Il enregistre dans Neon ces éléments de vérification. Il utilise les mêmes variables Vercel et la même connexion d’écriture que `record.mjs`.

L’environnement GitHub reçoit l’empreinte des entrées dans `SBOM_PREVIEW_FUNCTION_INPUT_SHA256` et la connexion de collecte dans `SBOM_PREVIEW_FUNCTION_DATABASE_URL`. Le runner lance Syft avec le catalogue des paquets npm installés, produit un document CycloneDX par route et enregistre le lot en une transaction. Une seconde connexion en lecture seule vérifie les noms, versions et empreintes. Une reprise accepte uniquement des documents identiques. Une bibliothèque fusionnée dans un fichier JavaScript peut avoir perdu son manifeste. Ces cas nécessitent des informations du compilateur.
