import test from "node:test";
import assert from "node:assert/strict";
import { matchesBrowserProof, browserBuildInputs } from "../src/lib/updates/browser-test-proof";
import { qualifiedDependencies } from "../src/lib/updates/qualified-dependencies";
import { applySourceBlocks, qualificationPending } from "../src/lib/updates/preview-targets";
import type { VercelProjectView } from "../src/lib/vercel-types";
import { hostedCraRoutes } from "../src/lib/updates/hosted-cra-output";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pnpmVersion, preserveWorkspaceSettings, lockedPeerFailure } from "../scripts/pnpm-dependency-build";
import { configurationFailure, productionPnpmVersion } from "../src/lib/updates/preview-provider";
import { checkHostedLockSources } from "../scripts/vercel-dependency-lock";
import { sourceBlock, type PreviewRun } from "../src/lib/updates/preview-targets";
import { projectUpdateActions } from "../src/lib/updates/project-actions";
import { dependencyBuildError, sourceBuildFailure, railwayPnpmError } from "../src/lib/updates/dependency-build-error";
import { coversTestScript, invokesPlaywright } from "../scripts/hosted-test-environment";
import { timedOutBackup, signAgentPayload, agentRequestId, type LocalAgentSettings } from "../src/lib/updates/wordpress-agent";
import { observedPnpmNode } from "../src/lib/updates/railway-pnpm";

test("le conflit pnpm doit concerner la version directe verrouillée et le dernier échec", () => {
  const line = '└── ✕ unmet peer eslint@"^8 || ^9": found 10.3.0';
  const reason = lockedPeerFailure(line, {eslint:"10.3.0"});
  assert.match(reason!, /fixe eslint 10.3.0/);
  assert.equal(lockedPeerFailure(line, {eslint:"10.4.0"}), undefined);
  assert.equal(lockedPeerFailure(line.replace("^8 || ^9", ">=8"), {eslint:"10.3.0"}), undefined);
  assert.equal(sourceBuildFailure(["Error: [BUILD_UTILS_SPAWN_1]", reason!]), reason);
  assert.equal(sourceBuildFailure(["incident réseau", reason!]), undefined);
});
test("un conflit de configuration exige deux preuves et se libère après redéploiement", () => {
  const run = {environment: "production", state: "failed", autoPromote: true, nodeVersion: "24.x", commit: "a", productionId: "old"} as PreviewRun;
  const detail = {readyState: "ERROR", projectSettings: {nodeVersion: "26.x"}};
  const lines = ["Node 26.15.0 ne respecte pas la contrainte du projet. Une migration Node distincte est nécessaire."];
  assert.match(configurationFailure(run, detail, lines)!, /Node 26.*Node 24/);
  assert.equal(configurationFailure(run, detail, []), undefined);
  assert.equal(configurationFailure(run, {...detail, projectSettings:{nodeVersion:"24.x"}}, lines), undefined);
  const staged = {readyState: "READY", readySubstate: "STAGED", projectSettings: {buildCommand: "npm run build"}};
  const receipt = ["> app@1.2.3 build"];
  assert.match(configurationFailure(run, staged, receipt)!, /reçu de validation/);
  assert.equal(configurationFailure(run, staged, [...receipt, "VIGIE_NPM_OK"]), undefined);
  assert.equal(configurationFailure({...run, environment:"preview"}, staged, receipt), undefined);
  const blocked = {...run, sourceIncompatible: true, configurationIncompatible: true, message:"bloquée"};
  assert.equal(sourceBlock(blocked, "a", "old"), "bloquée");
  assert.equal(sourceBlock(blocked, "a", "new"), undefined);
  assert.equal(sourceBlock({...blocked, configurationIncompatible:false}, "a", "new"), "bloquée");
});

test("une tentative pnpm qui ajoute des exceptions est rejetée et restaure les règles du projet", () => {
  const dir = mkdtempSync(join(tmpdir(), "vigie-pnpm-settings-"));
  const file = join(dir, "pnpm-workspace.yaml");
  try {
    const absent = preserveWorkspaceSettings(file);
    writeFileSync(file, "minimumReleaseAgeExclude: [example]");
    assert.throws(absent, /règles/);
    assert.equal(existsSync(file), false);
    writeFileSync(file, "minimumReleaseAge: 1440");
    const verify = preserveWorkspaceSettings(file);
    writeFileSync(file, "minimumReleaseAge: 0");
    assert.throws(verify, /règles/);
    assert.equal(readFileSync(file, "utf8"), "minimumReleaseAge: 1440");
    verify();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("Railpack reprend la version Node attestée par tous les processus et réplicas", () => {
  const a = { id: "a", node: "22.14.0", running: ["22.14.0"] };
  assert.equal(observedPnpmNode([a, { ...a, id: "b" }]), a.node);
  assert.throws(() => observedPnpmNode([]));
  assert.throws(() => observedPnpmNode([{ ...a, running: [] }]));
  assert.throws(() => observedPnpmNode([a, { ...a, running: ["18.20.5"] }]));
});
import type { AutomaticControl } from "../src/lib/automatic-control-state";
import type { UpdateTarget } from "../src/lib/updates/types";

test("Le bilan et la publication attendent le contrôle du dernier déploiement, même à commit inchangé", () => {
  const commit = "b".repeat(40);
  const target = {id:"web",remoteId:"prj_a",provider:"vercel",projectId:"p",connectionId:"c",repository:"owner/repo",root:"",mode:"git"} as UpdateTarget;
  const remote = {id:"prj_a",connectionId:"c",production:{state:"READY",id:"dpl_active",commit}} as VercelProjectView;
  const control = (id: string, revision: string) => ({targetId:"web",
    identity: JSON.stringify(["web","p","c","owner/repo","",[[id, revision]]]),
    sourceQualification:{schema:1,family:"node",repository:"owner/repo",root:"",commit:revision,
      manifests:["package.json"],lock:"package-lock.json",scripts:["build"],sharedLock:false,checkedAt:new Date().toISOString()}
  } as AutomaticControl);
  for (const [id, revision] of [["dpl_previous",commit],["dpl_active","a".repeat(40)]]) {
    const item = {...target};
    applySourceBlocks([item],[remote],[],[control(id,revision)]);
    assert.equal(item.sourceBlock,qualificationPending);
    assert.equal(projectUpdateActions({targets:[item],runs:[],enabled:true}).regular.length,0);
  }
  const item = {...target};
  applySourceBlocks([item],[remote],[],[control("dpl_active", commit)]);
  assert.equal(item.sourceBlock,undefined);
});

test("Deux services d’un dépôt utilisent chacun le commit et le verrou de leur propre production", () => {
  for (const [root, commit] of [["frontend", "a".repeat(40)], ["backend", "b".repeat(40)]]) {
    const target = { id: root, projectId: "p", connectionId: "c", repository: "owner/repo", root, mode: "git" } as UpdateTarget;
    const q = { schema: 1 as const, family: "node" as const, repository: "owner/repo", root, commit, manifests: ["package.json"],
      lock: "pnpm-lock.yaml", scripts: ["build"], sharedLock: false, checkedAt: new Date().toISOString() };
    const control = { identity: JSON.stringify([root, "p", "c", "owner/repo", root, [[root + "-live", commit]]]), sourceQualification: q } as AutomaticControl;
    assert.equal(qualifiedDependencies(target, control)?.commit, commit);
    assert.equal(qualifiedDependencies(target, control)?.deploymentId, root + "-live");
    assert.equal(qualifiedDependencies(target, { ...control, sourceQualification: { ...q, sharedLock: true } }), undefined);
    assert.throws(() => qualifiedDependencies(target, { ...control, sourceQualification: { ...q, commit: "c".repeat(40) } }));
    assert.throws(() => qualifiedDependencies({ ...target, root: "other" }, control));
  }
});

test("Le worker respecte le gestionnaire déclaré et le format du verrou pnpm", () => {
  assert.equal(pnpmVersion({ packageManager: "pnpm@10.20.0+sha512.abc" }, "lockfileVersion: '9.0'"), "10.20.0");
  assert.equal(pnpmVersion({}, "lockfileVersion: '6.0'"), "8.15.9");
  const observed = productionPnpmVersion([{ text: "Done in 1s using pnpm v10.28.0" }]);
  assert.equal(pnpmVersion({}, "lockfileVersion: '9.0'", observed), "10.28.0");
  assert.equal(pnpmVersion({ packageManager: "pnpm@9.15.9" }, "lockfileVersion: '9.0'", observed), "9.15.9");
  assert.equal(productionPnpmVersion([{ text: "Done in 1s using pnpm v10.28.0" }, { text: "Done in 2s using pnpm v9.15.9" }]), undefined);
  assert.throws(() => pnpmVersion({ packageManager: "yarn@1.2.3" }, "lockfileVersion: '9.0'"));
  assert.throws(() => pnpmVersion({}, "lockfileVersion: '?'"));
});

test("Railway expose le code du contrôle pnpm en échec, sans les sorties des essais précédents", () => {
  const failure = ["Échec du contrôle pnpm run typecheck"];
  const earlier = "VIGIE_PNPM_STEP install\nERR_PNPM_PEER_DEP_ISSUES\n";
  assert.equal(railwayPnpmError(failure, earlier), failure[0]);
  assert.equal(railwayPnpmError(failure, earlier + "VIGIE_PNPM_STEP run typecheck\nprivate.ts(1,1): error TS2345: private"),
    "Échec du contrôle pnpm run typecheck (TS2345).");
});

test("Une entrée npm embarquée hérite uniquement de l’archive publique vérifiée de son parent", () => {
  const parent = "node_modules/parent", child = parent + "/node_modules/child";
  const source = { resolved: "https://registry.npmjs.org/parent/-/parent-1.0.0.tgz", integrity: "sha512-AAAA" };
  checkHostedLockSources({ [parent]: source, [child]: { inBundle: true } });
  assert.throws(() => checkHostedLockSources({ [parent]: source, [child]: {} }), /child.*origine absente/);
  assert.throws(() => checkHostedLockSources({ [parent]: source, [child]: { inBundle: true, link: true } }), /child.*lien local/);
  assert.throws(() => checkHostedLockSources({ [child]: { inBundle: true } }), /origine absente/);
  assert.throws(() => checkHostedLockSources({ [child]: { inBundle: true }, [parent]: { ...source, resolved: "https://example.org/parent" } }), /origine non admise/);
});

test("Le parcours CRA distingue la route générée par Vercel d’une fonction applicative", () => {
  const name = "team_ab12-deadbeef";
  const deployment = (output: unknown[]) => ({ projectSettings: { framework: "create-react-app" }, lambdas: [{ readyState: "READY", output }] });
  assert.equal(hostedCraRoutes(deployment([{ type: "file" }])), 0);
  assert.equal(hostedCraRoutes(deployment([{ path: "__fn_" + name + "__", functionName: name }])), 1);
  assert.equal(hostedCraRoutes(deployment([{ path: "api/report", functionName: name }])), undefined);
  assert.equal(hostedCraRoutes({ ...deployment([]), crons: [{}] }), undefined);
});

test("Une erreur source confirmée bloque uniquement le code refusé et ne divulgue pas les logs", () => {
  const end = "Échec du build sans régression attribuable à une seule dépendance directe.";
  const ts = "components/contact-content.tsx(45,14): error TS2769: private-value";
  const zod = "Object literal may only specify known properties, and 'errorMap' does not exist in type ZodLiteral";
  const message = sourceBuildFailure([end, zod, ts, "Running TypeScript ..."]);
  assert.match(message!, /ligne 45 \(TS2769\).*Zod 4/);
  assert.ok(!message!.includes("private-value"));
  assert.equal(sourceBuildFailure([end, "Running TypeScript ...", ts]), undefined);
  assert.equal(sourceBuildFailure([end, "../../secrets.ts(2,1): error TS2345: text"]), undefined);
  assert.equal(sourceBuildFailure([ts]), undefined);
  assert.match(sourceBuildFailure([end, ts.replace("TS2769", "TS2305")])!, /Export introuvable/);
  assert.match(sourceBuildFailure([end, ts.replace("TS2769", "TS2339")])!, /Propriété introuvable/);
  assert.doesNotMatch(sourceBuildFailure([end, ts.replace("TS2769", "TS2339")])!, /private-value/);
  const run = { state: "failed", environment: "production", commit: "a", sourceIncompatible: true, message } as PreviewRun;
  assert.equal(sourceBlock(run, "a"), message);
  assert.equal(sourceBlock(run, "b"), undefined);
  assert.equal(sourceBlock({ ...run, environment: "preview" }, "a"), undefined);
  const target = { id: "v", provider: "vercel", connectionId: "c", remoteId: "r", sourceBlock: message } as UpdateTarget;
  const actions = projectUpdateActions({ enabled: true, targets: [target], runs: [],
    previews: [{ connectionId: "c", remoteId: "r", name: "site", reason: "" }] });
  assert.equal(actions.hosted.length + actions.regular.length, 0);
  assert.equal(actions.reasons.get("v"), message);
});

test("Le lint CRA doit provenir de la compilation CI terminale", () => {
  const end = "Échec du build sans régression attribuable à une seule dépendance directe.";
  const migration = "Mise à jour bloquée. La plage ^2.2.3 de @tinacms/cli ne propose aucune version stable sans alerte à partir du verrou. Alignez react pour migrer ce paquet.";
  assert.equal(sourceBuildFailure([migration]),migration);
  assert.equal(sourceBuildFailure(["incident",migration]),undefined);
  const output = [end, "Line 6:17: private-value  @typescript-eslint/no-unused-vars", "src/pages/Results.tsx",
    "[eslint]", "Failed to compile.", "Treating warnings as errors because process.env.CI = true."];
  assert.match(sourceBuildFailure(output)!, /src\/pages\/Results.tsx, ligne 6/);
  assert.ok(!sourceBuildFailure(output)!.includes("private-value"));
  assert.equal(sourceBuildFailure(["Incident réseau", ...output]), undefined);
  assert.equal(sourceBuildFailure(output.slice(0,-1)), undefined);
  assert.equal(sourceBuildFailure(output.map(s => s.replace("src/pages", "src/.."))), undefined);
});

test("Les tests navigateur restent obligatoires pour les chaînes conditionnelles", () => {
  assert.ok(coversTestScript("npm run test:unit && npm run test:e2e", "test:e2e"));
  assert.ok(!coversTestScript("npm run test:unit || npm run test:e2e", "test:e2e"));
  assert.ok(!coversTestScript("echo npm run test:e2e", "test:e2e"));
  assert.ok(invokesPlaywright({"test:e2e":"npm run prep && playwright test --project=webkit"}));
  assert.ok(!invokesPlaywright({build:"playwright test", test:"echo playwright test"}));
});

test("Un blocage de sauvegarde exige le reçu signé de la même opération et du même site", async () => {
  const run = "8504218e-6da4-48ea-8db0-2b505c17c263", root = "/home/test/site";
  const agent = { secret:"ab".repeat(32) } as LocalAgentSettings;
  const receipt = {id: agentRequestId(run,"backup"), runId:run, operation:"backup",root,stage:"failed",
    error:"process_limit",startedAt:100,finishedAt:401};
  const check = (diff: Partial<typeof receipt>) => timedOutBackup({read: async () => JSON.stringify(signAgentPayload({...receipt,...diff},agent.secret))},agent,root,run);
  assert.equal(await check({}),true);
  for (const change of [{operation:"inspect"},{root:root+"s"},{stage:"running"},{error:"command_failed"},{finishedAt:399}])
    assert.equal(await check(change),false);
});

test("Une preuve navigateur lie la source, la production, le runtime et les deux fichiers exacts", () => {
  const now=Date.now(), proof={commit:"a".repeat(40),production:"dpl_ab12",node:"24.14.0",manifest:"a".repeat(64),lock:"b".repeat(64),checkedAt:now};
  assert.ok(matchesBrowserProof(proof,proof,now));
  for (const change of [{commit:"b".repeat(40)},{production:"dpl_next"},{node:"24.15.0"},{manifest:proof.lock},{lock:proof.manifest}])
    assert.equal(matchesBrowserProof(proof,{...proof,...change},now),false);
  assert.equal(matchesBrowserProof(proof,proof,now+30*24*60*60_000),true);
  assert.equal(matchesBrowserProof({...proof,checkedAt:0},proof,now),false);
  assert.equal(matchesBrowserProof({...proof,checkedAt:now+1},proof,now),false);
});

test("Les bibliothèques navigateur suivent la version complète de Node observée chez Vercel", () => {
  const hash="a".repeat(64), line=["VIGIE_BROWSER_INPUT","24.24.0",hash,hash,"different"].join(" ");
  assert.deepEqual(browserBuildInputs([line],"24.x"),{node:"24.24.0",manifest:hash,lock:hash});
  assert.equal(browserBuildInputs([line],"22.x"),undefined);
  assert.equal(browserBuildInputs(["texte "+line],"24.x"),undefined);
});

test("Une variante sans preuve navigateur est un échec de qualification distinct des erreurs du projet", () => {
  const message="Ce candidat diffère de la version validée par les tests navigateur isolés.";
  assert.equal(dependencyBuildError([message]),message);
  assert.equal(sourceBuildFailure([message]),undefined);
});
