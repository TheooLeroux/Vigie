# Sauvegardes Vigie

L’onglet affiche les copies téléchargeables, par site et par date. Chaque ZIP contient `files.tar.gz` et un manifeste avec la taille et l’empreinte SHA-256 de chaque composant. Les ZIP WordPress contiennent aussi `database.sql`. Les ZIP sont des données privées, car ils peuvent contenir des réglages et données client.

## Configurer l’exécuteur o2switch

1. Configurer l’accès OpenSSH de l’exécuteur une fois par compte o2switch. Le worker prend le nom du serveur et l’utilisateur cPanel dans Vigie. Installer la clé SSH de l’exécuteur, vérifier l’empreinte du serveur dans `known_hosts` et autoriser l’IP de l’exécuteur dans cPanel. Sur l’hôte, le worker attend Bash, GNU tar et, pour WordPress, WP-CLI et le client de dump MySQL/MariaDB.
2. Lancer `npm run backups:tick -- --plan` pour vérifier les sites sélectionnés et les types à qualifier. La commande lit l’inventaire sans se connecter en SSH. `npm run backups:tick -- --preflight --site nes-proworking.fr` vérifie ensuite le périmètre à distance et donne la taille apparente des fichiers et les estimations SQL, sans créer de ZIP.
3. Configurer les variables `VIGIE_BACKUP_S3_*` sur Vigie et sur le worker. Pour le bucket R2 européen `vigie-backups`, utiliser le point de terminaison S3 européen et la région `auto`. Le projet Vercel Vigie reçoit la clé de lecture seule. Le worker reçoit la clé de lecture et écriture. Le répertoire `VIGIE_BACKUP_SCRATCH_DIRECTORY` du worker doit être privé, chiffré pour les données réelles et assez grand pour les fichiers de travail et le ZIP. `VIGIE_BACKUP_DIRECTORY` permet de tester avec un stockage local. Avec PostgreSQL, appliquer les migrations du catalogue sur la base cible via `npm run db:migrate` avant de déployer.
4. Lancer `npm run backups:tick -- --site nes-proworking.fr` pour un premier essai limité à ce domaine. Le premier appel tente le dernier créneau échu. Vérifier le ZIP affiché dans Backup en le téléchargeant depuis Vigie, puis programmer le passage automatique.

Le worker parcourt l’inventaire à chaque passage. Il prend en charge les WordPress et sites statiques de production découverts sur les comptes configurés. Le passage automatique sélectionne les sites liés à un projet actif. La commande manuelle peut aussi cibler un site sans fiche projet. Les préproductions, sites ignorés ou disparus, installations techniques et projets archivés sont exclus. Les racines qui contiennent une autre installation de l’inventaire sont signalées. Les sites Dolibarr, les applications PHP génériques et les WordPress dont l’installation est incomplète sont signalés comme non couverts.

Pour WordPress, le worker vérifie le domaine enregistré en base et exporte en une transaction les tables InnoDB du site. Pour un site statique, il vérifie la présence de l’index HTML et recherche les fichiers qui indiqueraient une application serveur. Les fichiers cachés de la racine font partie de la copie. Le SQL et les fichiers partent directement en flux SSH. Le ZIP est assemblé et vérifié sur l’exécuteur, hors de l’hébergement du site. La collecte laisse le site en ligne et limite le transfert à 20 Gio par capture.

Les fichiers et la base sont lus à des instants différents. Un site qui reçoit des fichiers pendant le passage peut donc demander une fenêtre plus calme. Les multisites, les tables non transactionnelles, les liens symboliques et les répertoires WordPress personnalisés détectés demandent une qualification séparée.

## Planification et rétention

Le lot WordPress lié se lance avec le mode `linked-wordpress` du workflow `Vigie backups`. Lorsque la variable du dépôt `VIGIE_BACKUP_LINKED_WORDPRESS` vaut `1`, ce workflow vérifie chaque jour à 03 h 13 (Europe/Paris) les WordPress de production rattachés à un projet actif. Une première liaison ou un échec est repris au passage suivant. Le créneau de sauvegarde reste hebdomadaire. Une archive de ce créneau déjà inscrite pour cette installation et ce projet est contrôlée dans le stockage avant de passer au site suivant. Le lot lit les fichiers et les tables WordPress directement chez o2switch.

Le workflow `Vigie · sauvegardes des projets liés` s’exécute le lundi à 3 h 13, heure de Paris, lorsque `VIGIE_BACKUP_AUTOMATIC=1`. Lancer le workflow GitHub Actions `Vigie backups` manuellement avec un domaine et le mode `preflight` pour contrôler le périmètre, ou `capture` pour reprendre le dernier créneau de ce site. Une copie valide termine le créneau. Un échec peut être repris après 15 minutes et la réservation d’un worker interrompu expire après quatre heures.

GitHub Actions utilise les clés SSH dédiées et les clés d’hôte vérifiées pour Canary et Gaz. Le worker ajoute temporairement sa propre adresse IPv4 au pare-feu o2switch et retire l’exception à la fin du passage. Si le job s’arrête avant le nettoyage, le prochain passage retire les exceptions expirées qu’il a enregistrées. Les fichiers de travail restent en mémoire sans swap. Pour WordPress, rsync copie la racine dans cet espace privé. Si des fichiers changent pendant le transfert, le worker synchronise les différences avec contrôle du contenu, puis compare les relevés de la racine. Il reconstruit les droits et propriétaires du serveur dans l’archive. Une racine qui change encore après les reprises fait échouer la capture.

Le moteur conserve par installation les cinq dernières copies complètes et la dernière copie valide de chacun des douze mois civils glissants, mois courant compris. Un ZIP qui compte pour les deux règles n’existe qu’une fois. Le worker limite la collecte à un site à la fois par compte o2switch. La suppression des copies expirées suit une capture réussie. Les erreurs sont remontées au journal de l’exécuteur.

Le worker relit le ZIP dans R2 et vérifie son empreinte avant de le publier. L’application vérifie la session, puis délivre un lien valable cinq minutes.

## Projets Railway et Vercel liés

`npm run backups:plan` lit l’inventaire et indique le périmètre des profils dédiés. `npm run backups:discover` utilise le collecteur commun en mode diagnostic et vérifie la production et les accès aux dépôts avec les connecteurs configurés. Les deux commandes peuvent être lancées avant une capture.

## NES App sur Railway

GitHub Actions lit les fichiers du backend, du frontend et de la documentation sur les instances Railway de production. Le proxy Tailscale est référencé par son empreinte d’image. Le worker vérifie le rattachement Vigie, les déploiements, les volumes attendus et les destinations de stockage avant de publier.

Le ZIP contient les trois archives de fichiers, le dump PostgreSQL des schémas `public`, `auth`, `storage` et `supabase_migrations`, les objets Supabase Storage et ceux des trois buckets R2 applicatifs. Le manifeste relie chaque objet à sa clé d’origine et à son empreinte SHA-256. Les variables de configuration secrètes restent à rétablir lors d’un redéploiement.

Le mode manuel `capture` couvre le créneau hebdomadaire. Avec `VIGIE_BACKUP_LINKED_NES=1`, un passage quotidien à 3 h 43 (Paris) vérifie la copie du créneau et reprend les créneaux courants incomplets. La variable d’environnement GitHub `VIGIE_BACKUP_RAILWAY_KNOWN_HOST` contient la clé publique du relais Railway déjà approuvée par l’opérateur.

## Mon bilan Prévention sur Railway

Le workflow `Vigie backups · Mon bilan Prévention` récupère `/app` sur les deux déploiements de production et `/assets` sur le frontend, configuration Caddy comprise. Le backend compilé se trouve dans `/app/build`. Les archives contiennent les dépendances présentes dans ces répertoires. Les variables Railway injectées au démarrage sont à reconfigurer lors d’un redéploiement.

Le worker vérifie que la variable `DATABASE_URL` du backend référence le service `Postgres` suivi par Vigie. Il exporte la base désignée par cette URL et inscrit ses identifiants Railway dans le manifeste. Le volume `Postgres-4DcU` est exclu. Le contrôle quotidien de la copie hebdomadaire s’exécute à 4 h 13 (Paris) lorsque `VIGIE_BACKUP_LINKED_BILAN=1`. Le même workflow permet une reprise manuelle.

## Francofil App sur Railway

Le workflow `Vigie backups · Francofil App` lit le répertoire `/app` de chacun des trois services de production. Il attend un passage naturel de `francofil-backups` pour copier ce conteneur éphémère. Le ZIP contient `web.tar.gz`, `surveillance.tar.gz`, `backup-worker.tar.gz` et leurs identifiants de déploiement. Les variables injectées au démarrage restent à configurer chez l’hébergeur.

Vigie récupère le dernier manifeste d’export terminé sur le stockage primaire de Francofil, puis vérifie le déploiement Convex, le destinataire age, la fraîcheur (deux heures maximum), la taille et l’empreinte SHA-256 du fichier chiffré. En cas d’échec, il essaie le stockage secondaire avec les mêmes contrôles. Le ZIP conserve `convex.zip.age` et `convex-manifest.json` dans leur format d’origine. La restauration Convex nécessite la clé privée age conservée par Francofil.

Le contrôle quotidien du créneau hebdomadaire est programmé à 4 h 43 (Paris) lorsque `VIGIE_BACKUP_LINKED_FRANCOFIL=1`. Le workflow accepte aussi les lancements manuels.

## Vigie sur Vercel

Le ZIP contient les sources du commit réellement servi en production et un export logique de la base PostgreSQL Neon. La sonde Vercel signée confirme le déploiement et l’identité de la base avant et après la collecte. Le worker lit le dump en entier sans connexion à une cible avant de publier le ZIP dans R2.

L’archive comprend les données et le schéma de la base, dont le catalogue des sauvegardes. Les ZIP référencés dans ce catalogue restent des objets séparés dans R2. Les variables Vercel et les fonctions compilées ne font pas partie de l’archive.
