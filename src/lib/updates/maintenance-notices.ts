import type { DeprecatedPackage } from "../automatic-control-state";

export type MaintenanceNotice = {
  targetId: string;
  title: string;
  action: string;
  components: string[];
};

const guidance = {
  direct: ["Dépendance directe obsolète", "Vérifiez les usages dans le code. Testez une version maintenue ou un remplacement avant tout retrait."],
  indirect: ["Dépendance indirecte obsolète", "Identifiez le paquet parent avec npm explain, puis mettez à jour ce parent. Un retrait direct peut casser la compilation."],
  latest: ["Dernière version déclarée obsolète", "L’éditeur déconseille la dernière version publiée sur npm. Vérifiez les versions maintenues avant de migrer. Cette alerte concerne le catalogue."],
  build: ["Obsolescence signalée à la compilation", "Le journal npm signale cette version présente dans le build. Confirmez son statut et identifiez le paquet qui l’utilise avant de le remplacer."],
  closed: ["Extension fermée sur WordPress.org", "Vérifiez le motif de fermeture, les fonctions utilisées et les alternatives. Testez le remplacement et la reprise des données avant tout retrait."],
  runtime: ["Fin de support", "Planifiez une migration vers une version maintenue et testez l’application avec cette version avant publication."],
  php: ["Fin du support officiel de PHP", "Vérifiez la couverture de l’hébergeur et testez le thème et les extensions sur une version de PHP maintenue."],
} as const;

export function maintenanceReport() {
  const notices = new Map<string, MaintenanceNotice>();
  function add(targetId: string, type: keyof typeof guidance, component: string) {
    const key = JSON.stringify([targetId, type]);
    const [title, action] = guidance[type];
    const group: MaintenanceNotice = notices.get(key) || { targetId, title, action, components: [] };
    if (!group.components.includes(component)) group.components.push(component);
    notices.set(key, group);
  }
  function packages(targetId: string, items: DeprecatedPackage[]) {
    for (const item of items) add(targetId, item.kind, item.name + "@" + item.version);
  }
  function source(targetId: string, reason: string | undefined) {
    if (!reason || !/^(?:Mise à jour bloquée\.|Node \d+\.x en production et |Railway utilise NIXPACKS en production|Le script build:vercel doit être qualifié)/.test(reason)) return;
    const title = /TypeScript|ESLint|\bTS\d{4,5}\b/.test(reason) ? "Code à adapter" :
      /verrou|incompatible avec la contrainte|aucune version stable/.test(reason) ? "Dépendances à corriger" :
      /[Ss]auvegarde/.test(reason) ? "Sauvegarde à vérifier" : "Configuration à vérifier";
    notices.set(JSON.stringify([targetId, "source"]), { targetId, title, action: reason, components: [] });
  }
  return { add, packages, source, items: () => [...notices.values()] };
}
