import type { Trial } from "./isolated-review";
import { hash } from "./npm-hash";

export type Rehearsal = {
  mode: "aligned" | "receipt" | "preview" | "production" | "workspace";
  commit: string;
  ref: string;
  removeBuild?: boolean;
  removeInstall?: boolean;
};

export function rehearsalPlan(kind:string, reason:string, config:Record<string,unknown>, active:string|undefined,
    exact:string|undefined, commit:string, branch:string|null|undefined, host:Trial) {
  const notes:Trial[]=[];
  const modes:Rehearsal[]=[];
  const ref=branch && /^[\w.-]+(?:\/[\w.-]+)*$/.test(branch) && branch.length<150 ? branch : undefined;
  if (!ref || !/^[a-f0-9]{40}$/.test(commit) || host.scope!=="Configuration Vercel") return {notes,modes};
  const base={commit,ref};
  if (kind==="runtime" && reason.includes("construit le candidat avec Node") && exact && active &&
      exact.split(".")[0]!==active && /^(20|22|24|26)$/.test(active)) {
    notes.push({scope:"Alignement de Node",status:"incomplete",message:
      "Tester engines.node à "+active+".x dans le manifeste et le verrou de la copie. Le dépôt demande "+exact+
      ". La version de construction devra être confirmée sur Vercel."});
    modes.push({...base,mode:"aligned"});
  }
  if (host.status!=="passed") return {notes,modes};
  if (kind==="runtime" && reason.includes("reçu de validation de Vigie")) {
    const removeBuild=config.buildCommand==="npm run build";
    const removeInstall=config.installCommand==="npm ci";
    const keys=[removeBuild && "buildCommand",removeInstall && "installCommand"].filter(Boolean);
    notes.push({scope:"Reçu Vercel",status:"incomplete",message:(keys.length
      ? "vercel.json impose "+keys.join(" et ")+". Essai sans ces paramètres dans la copie."
      : "Aucune commande prioritaire reconnue dans vercel.json. Vérifier la commande effectivement exécutée sur Vercel.")+
      " Les empreintes locales ne remplacent pas le reçu de construction de l’hébergeur."});
    modes.push({...base,mode:"receipt",removeBuild,removeInstall});
  } else if (kind==="custom") {
    notes.push({scope:"Branches Vercel",status:"incomplete",message:
      "Exécuter build:vercel sur une branche de prévisualisation fictive et sur la branche de production simulée. Aucun secret ni déploiement externe."});
    modes.push({...base,mode:"preview",ref:ref==="vigie-preview"?"vigie-preview-2":"vigie-preview"},{...base,mode:"production"});
  } else if (kind==="git") {
    notes.push({scope:"Archive du workspace",status:"incomplete",message:
      "Comparer le verrou déployé et le verrou recalculé dans deux instantanés Git locaux. L’accès à l’historique Git sur Vercel reste à confirmer."});
    modes.push({...base,mode:"workspace"});
  }
  return {notes,modes};
}

// Change only the root engine of a disposable npm pair. Never weaken a dependency's constraint.
export function alignedNpm(manifest:string,lock:string,expected:string,active:string) {
  const pkg=JSON.parse(manifest), graph=JSON.parse(lock);
  const root=graph.packages?.[""];
  if (!/^(?:20|22|24|26)$/.test(active) || !/^(?:20|22|24|26)\.\d+\.\d+$/.test(expected) ||
      expected.split(".")[0]===active || !root || pkg.engines?.node!==expected ||
      (root.engines?.node!==undefined && root.engines.node!==expected) || pkg.workspaces) return;
  const node=active+".x";
  pkg.engines.node=node;
  root.engines={...root.engines,node};
  return {manifest:JSON.stringify(pkg),lock:JSON.stringify(graph),node};
}

export function checkedBuild(trial:Trial, raw:string, command:string, manifest:string, lock:string, git:boolean) {
  if (trial.status!=="passed") return trial;
  const r=JSON.parse(raw);
  if (!r.passed.includes(command) || (git && !r.passed.includes("git")))
    return {...trial,status:"incomplete" as const,message:"Commande "+command+" non confirmée dans la copie."};
  if (r.manifestHash!==hash(manifest) || r.lockHash!==hash(lock))
    return {...trial,status:"blocked" as const,message:"Le manifeste ou le verrou diffère après compilation."};
  return {...trial,message:trial.message+" Empreintes du manifeste et du verrou confirmées."};
}
