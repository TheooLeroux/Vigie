import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject } from "../src/lib/db";
import { hostingStorage, readCatalogReports } from "../src/lib/hosting-storage";
import { applyRailwaySnapshot, linkRailwayProject, saveRailwayConnection } from "../src/lib/railway";
import type { RailwayProject, RailwayService } from "../src/lib/railway-types";
import { collectRailwayProductionVersions, planRailwayVersions } from "../src/lib/railway-version-observations";
import { parseRailwayVersions, readRailwayImageVersions, readRailwayStaticVersions } from "../src/lib/updates/railway-version-evidence";
import { createProjectSchema } from "../src/lib/validation";
import "./auth-fixture";

test("Railway : valider la preuve du conteneur et distinguer exécutables et paquets", () => {
  const nonce = randomUUID();
  const deployment = randomUUID();
  const target = { remoteId: randomUUID(), environmentId: randomUUID() };
  const output = [
    ["identity", nonce, deployment, target.remoteId, target.environmentId].join("\t"),
    "runtime\tnode\tv22.14.0",
    "runtime\tpostgres\tpostgres (PostgreSQL) 17.11",
    "runtime\tphp\tAccès refusé",
    "package\tnpm\t@scope/outils\t1.2.3",
    "package\tnpm\t@scope/outils\t1.2.3",
    "package\tdeb\tlibssl3t64\t3.5.4-1~deb13u2",
    "node-packages\tpartial",
  ].join("\n");
  assert.deepEqual(parseRailwayVersions(output, nonce, target, deployment), {
    runtimes: [{ name: "node", version: "22.14.0" }, { name: "postgres", version: "17.11" }],
    packages: [
      { ecosystem: "npm", name: "@scope/outils", version: "1.2.3" },
      { ecosystem: "deb", name: "libssl3t64", version: "3.5.4-1~deb13u2" },
    ],
    nodePackages: "partial",
    truncated: false,
  });
  assert.throws(() => parseRailwayVersions(output, nonce, target, randomUUID()), /ne correspond pas/);
});

test("Railway : inventorier une image publique immuable sans démarrer de conteneur", async () => {
  const image = "docker.io/library/postgres@sha256:" + "a".repeat(64);
  const result = await readRailwayImageVersions(image, async (command, args, options) => {
    assert.equal(command, "trivy");
    assert.equal(args.at(-1), image);
    assert.equal(args[args.indexOf("--image-src") + 1], "remote");
    assert.equal(args[args.indexOf("--format") + 1], "cyclonedx");
    assert.equal(options?.env?.DATABASE_URL, undefined);
    await writeFile(args[args.indexOf("--output") + 1], JSON.stringify({ bomFormat: "CycloneDX", components: [
      { name: "postgresql-17", version: "17.11-1.pgdg13+2", purl: "pkg:deb/debian/postgresql-17@17.11?arch=amd64" },
    ] }));
    return "";
  });
  assert.deepEqual(result, { packages: [{ name: "postgresql-17", version: "17.11-1.pgdg13+2", ecosystem: "deb" }], truncated: false });
  await assert.rejects(readRailwayImageVersions("docker.io/library/postgres:17", async () => assert.fail()), /empreinte/i);
});

test("Railway : lire le binaire du frontend statique par SFTP sans shell", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vigie-caddy-test-"));
  try {
    const binary = join(directory, "fixture");
    await writeFile(binary, "binaire de test");
    const deploymentId = randomUUID();
    const target = { provider: "railway" as const, connectionId: randomUUID(), remoteId: randomUUID(), environmentId: randomUUID(), root: null };
    const report = await readRailwayStaticVersions(target, deploymentId, async (service, id, inspect) => {
      assert.equal(service.connectionId, target.connectionId);
      assert.equal(id, deploymentId);
      await inspect(binary, "caddy\nCaddyfile\ndist\netc\n");
      return [{ id: "instance" }];
    }, async (command, args) => {
      assert.equal(command, "trivy");
      assert.equal(args[0], "rootfs");
      await writeFile(args[args.indexOf("--output") + 1], JSON.stringify({ bomFormat: "CycloneDX", components: [
        { name: "github.com/caddyserver/caddy/v2", version: "2.11.9", purl: "pkg:golang/github.com/caddyserver/caddy/v2@2.11.9" },
      ] }));
      return "";
    });
    assert.match(report.binaryHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(report.packages, [{ ecosystem: "golang", name: "github.com/caddyserver/caddy/v2", version: "2.11.9" }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Railway : enregistrer les versions par déploiement de production et écarter un déploiement remplacé", async t => {
  const oldKey = process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
  process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  t.after(() => {
    if (oldKey === undefined) delete process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY;
    else process.env.VIGIE_CONNECTOR_ENCRYPTION_KEY = oldKey;
  });
  const workspaceId = randomUUID(), environmentId = randomUUID(), previewId = randomUUID();
  const railwayProjectId = randomUUID();
  const now = new Date();
  t.mock.timers.enable({ apis: ["Date"], now });
  const project = await createProject("live", createProjectSchema.parse({ name: "Parc Railway test", url: "https://railway.test/" }));
  const connection = await saveRailwayConnection({ name: "Railway test", workspaceId, secret: "jeton-de-test" });
  function makeService(name: string, image: string | null, env = environmentId, cronSchedule: string | null = null): RailwayService {
    const deployment = {
      id: randomUUID(), status: "SUCCESS", createdAt: now.toISOString(), updatedAt: now.toISOString(),
      evidence: {
        repository: null, branch: null, commit: null, rootDirectory: null,
        imageDigest: "sha256:" + "a".repeat(64), railpackVersion: null, framework: null, staticSite: false, packages: [],
      },
    };
    return {
      id: randomUUID(), name, environmentId: env, environmentName: env === environmentId ? "production" : "preview",
      domains: [], repository: null, image, builder: "RAILPACK", region: null, replicas: 1,
      rootDirectory: null, healthcheckPath: null, cronSchedule, latestDeployment: deployment, activeDeployments: [deployment],
    };
  }
  const web = makeService("Web", null);
  const db = makeService("Postgres", "postgres:17");
  const cron = makeService("Sauvegarde", null, environmentId, "0 1 * * *");
  const changing = makeService("Maintenance", null);
  const preview = makeService("Préversion", null, previewId);
  const remote: RailwayProject = {
    id: railwayProjectId, name: "Parc", workspaceId, workspaceName: "Test", productionEnvironmentId: environmentId,
    environments: [{ id: environmentId, name: "production", ephemeral: false }, { id: previewId, name: "preview", ephemeral: true }],
    services: [web, db, cron, changing, preview],
  };
  await applyRailwaySnapshot(connection.id, [remote]);
  await linkRailwayProject(connection.id, remote.id, project.id);
  const reads: string[] = [];
  let images = 0;
  const readers = {
    async image(reference: string) {
      images++;
      assert.equal(reference, "docker.io/library/postgres@sha256:" + "a".repeat(64));
      return { packages: [{ name: "postgresql-17", version: "17.11", ecosystem: "deb" }], truncated: false };
    },
    async container(target: { remoteId: string }, deploymentId: string) {
      reads.push(target.remoteId);
      assert.notEqual(target.remoteId, preview.id);
      if (target.remoteId === cron.id) throw new Error("Pas d’instance en exécution");
      assert.equal(deploymentId, remote.services.find(service => service.id === target.remoteId)?.activeDeployments[0].id);
      return [{ id: "instance", runtimes: [{ name: target.remoteId === db.id ? "postgres" : "node", version: "22.14.0" }],
        packages: [], nodePackages: null, truncated: false }];
    },
    async instance(target: { remoteId: string }) {
      const service = remote.services.find(item => item.id === target.remoteId)!;
      const { id, status, evidence } = service.activeDeployments[0];
      return {
        service: { projectId: railwayProjectId },
        serviceInstance: { source: { image: service.image }, activeDeployments: [{
          id: service === changing ? randomUUID() : id, status, meta: { imageDigest: evidence!.imageDigest },
        }] },
      };
    },
  };
  assert.deepEqual(await planRailwayVersions(project.id), { needed: true, images: true });
  const summary = await collectRailwayProductionVersions(project.id, readers);
  assert.deepEqual(summary, { checked: 3, failed: 0, known: 0, deferred: 1, limited: 1 });
  assert.equal(images, 1);
  assert.equal(reads.length, 4);
  const key = (service: RailwayService) => `production:versions:railway:1:${connection.id}:${service.id}:${service.environmentId}`;
  const reports = await readCatalogReports<{ deployments: { id: string; issues: string[]; imageInventory: { packages: unknown[] } | null }[] }>(remote.services.map(key));
  assert.equal(reports.size, 3);
  assert.equal(reports.get(key(web))?.deployments[0].id, web.activeDeployments[0].id);
  assert.equal(reports.get(key(db))?.deployments[0].imageInventory?.packages.length, 1);
  assert.match(reports.get(key(cron))!.deployments[0].issues[0], /tâche planifiée/);
  assert.equal(reports.has(key(changing)), false);
  assert.equal(reports.has(key(preview)), false);

  const webId = `railway:${connection.id}:${web.id}:${web.environmentId}`;
  const webDeployment = web.activeDeployments[0];
  await (await hostingStorage()).prepare("INSERT INTO wordpress_catalog VALUES(?,?,?)").run(
    `railpack:scan:1:${webId}`, JSON.stringify({
      projectId: project.id, caddy: "minimal-static", deploymentId: webDeployment.id,
      imageDigest: webDeployment.evidence!.imageDigest, report: {},
    }), "9999-12-31T00:00:00.000Z",
  );
  assert.deepEqual(await planRailwayVersions(project.id), { needed: true, images: true });
  const augmentedReaders = {
    ...readers,
    async staticVersions(target: { remoteId: string }, deploymentId: string) {
      assert.equal(target.remoteId, web.id);
      assert.equal(deploymentId, webDeployment.id);
      return { packages: [{ name: "github.com/caddyserver/caddy/v2", version: "2.11.9", ecosystem: "golang" }], binaryHash: "a".repeat(64), truncated: false };
    },
  };
  const repaired = await collectRailwayProductionVersions(project.id, augmentedReaders);
  assert.equal(repaired.checked, 1);
  assert.equal(repaired.failed, 0);

  t.mock.timers.tick(61 * 60_000);
  await applyRailwaySnapshot(connection.id, [remote]);
  assert.deepEqual(await planRailwayVersions(project.id), { needed: true, images: true });
  await collectRailwayProductionVersions(project.id, augmentedReaders);
  assert.equal(images, 1);
});
