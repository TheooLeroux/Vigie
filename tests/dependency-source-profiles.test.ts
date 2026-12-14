import test from "node:test";
import assert from "node:assert/strict";
import { archiveTree, inspectArchive } from "../src/lib/updates/vercel-archive-source";
import { standaloneWorkspace, standaloneBuildHash } from "../src/lib/updates/standalone-pnpm";

test("La reprise pnpm conserve uniquement la preuve du commit et du gestionnaire vérifiés", () => {
  const commit = "a".repeat(40), workspaceHash = "b".repeat(64), receipt = { commit, workspaceHash };
  assert.equal(standaloneBuildHash(receipt, commit, "pnpm"), workspaceHash);
  assert.equal(standaloneBuildHash(receipt, "c".repeat(40), "pnpm"), undefined);
  assert.equal(standaloneBuildHash(receipt, commit, "npm"), undefined);
  assert.equal(standaloneBuildHash({commit, workspaceHash:"incomplete"}, commit, "pnpm"), undefined);
  assert.equal(standaloneBuildHash(undefined, commit, "pnpm"), undefined);
});

test("Un fichier de configuration pnpm seul laisse un verrou indépendant à la racine", () => {
  const config = "allowBuilds:\n  esbuild: true\n";
  assert.match(standaloneWorkspace(config, {}, { importers: { ".": {} } })!, /^[a-f0-9]{64}$/);
  assert.equal(standaloneWorkspace(config, {}, { importers: { ".": {}, "apps/api": {} } }), undefined);
  assert.equal(standaloneWorkspace("packages: ['apps/*']", {}, { importers: { ".": {} } }), undefined);
  assert.equal(standaloneWorkspace(config, { dependencies: { lib: "link:../lib" } }, { importers: { ".": {} } }), undefined);
});
test("Une archive HTML est reconnue en lecture seule et son empreinte dépend des fichiers", async () => {
  const deploy = "dpl_unit", projectId = "prj_unit";
  const file = { type: "file", name: "index.html", uid: "a".repeat(40), mode: 0o100644 };
  const api = async (path: string, method?: string) => {
    assert.ok(!method || method === "GET");
    if (path === "/v9/projects/" + projectId) return { id: projectId, targets: { production: { id: deploy } } };
    if (path === "/v13/deployments/" + deploy) return { id: deploy, projectId, target: "production", readyState: "READY", source: "cli" };
    assert.equal(path, "/v6/deployments/" + deploy + "/files");
    return [{ name: "src", type: "directory", children: [file] }];
  };
  const first = await inspectArchive(api, projectId, deploy);
  assert.equal(first.kind, "html");
  file.uid = "b".repeat(40);
  assert.notEqual((await archiveTree(api, deploy)).tree, first.tree);
  file.mode = 0o120777;
  await assert.rejects(archiveTree(api, deploy));
});
