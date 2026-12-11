import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject } from "../src/lib/db";
import { readCatalogReports } from "../src/lib/hosting-storage";
import { applyRailwaySnapshot, linkRailwayProject, saveRailwayConnection } from "../src/lib/railway";
import type { RailwayProject, RailwayService } from "../src/lib/railway-types";
import { collectRailwayProductionVersions, planRailwayVersions, readRailwayCaddyInventory } from "../src/lib/railway-version-observations";
import { awaitRailwayCronInstance } from "../src/lib/updates/railway-cron-window";
import { caddySourceCommit, readCaddyBuild } from "../src/lib/updates/railway-caddy-build";
import { parseRailwayVersions, readRailwayBinaryVersions, readRailwayImageVersions } from "../src/lib/updates/railway-version-evidence";
import { createProjectSchema } from "../src/lib/validation";
import "./auth-fixture";

test("Caddy : rattacher le module Go au commit compilé et copié dans l’image finale", async () => {
  const commit = "9ea3108377d2abec102866808133c40ac9582162";
  const version = "v2.11.8-0.20261109032948-9ea3108377d2";
  const logs = [
    `[caddy 2/5] ADD --checksum=sha256:${"f".repeat(64)} https://codeload.github.com/caddyserver/caddy/tar.gz/${commit} /caddy.tgz`,
    "[caddy 3/5] RUN mkdir /src && tar -xzf /caddy.tgz -C /src --strip-components=1",
    "[caddy 4/5] WORKDIR /src",
    '[caddy 5/5] RUN go build -trimpath -buildvcs=false -ldflags="-s -w" -o /caddy ./cmd/caddy',
    "[stage-2 1/3] COPY --from=caddy /caddy /caddy",
    "[stage-2 2/3] COPY --from=frontend /app/dist /dist",
    "[stage-2 3/3] COPY Caddyfile /Caddyfile",
  ].map(message => ({ message }));
  const read = (hash: string) => readCaddyBuild("connection", "deployment", async () => ({ buildLogs: logs }),
    async () => Response.json({ Version: version, Origin: { URL: "https://github.com/caddyserver/caddy", VCS: "git", Hash: hash } }));
  assert.deepEqual(await read(commit), { commit, version });
  assert.equal(await read("b".repeat(40)), undefined);
  assert.equal(caddySourceCommit(logs.filter(line => !line.message.includes("--from=caddy"))), undefined);
  assert.equal(caddySourceCommit([...logs, { message: logs[0].message.replace(commit, "b".repeat(40)) }]), undefined);
});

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
  assert.deepEqual(result, { packages: [{ name: "postgresql-17", version: "17.11-1.pgdg13+2", ecosystem: "deb" }], unversioned: [], truncated: false });
  await assert.rejects(readRailwayImageVersions("docker.io/library/postgres:17", async () => assert.fail()), /empreinte/i);
});

test("Railway : découvrir un exécutable sans shell et conserver les composants sans version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vigie-binaries-test-"));
  try {
    const deploymentId = randomUUID();
    const target = { provider: "railway" as const, connectionId: randomUUID(), remoteId: randomUUID(), environmentId: randomUUID(), root: null };
    const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    const report = await readRailwayBinaryVersions(target, deploymentId, false, async (service, id, inspect) => {
      assert.equal(service.connectionId, target.connectionId);
      assert.equal(id, deploymentId);
      const observed = await inspect("instance", directory, async commands => {
        if (commands === "@-ls -lan /\n") return [
          "-rwx******    ? 0 0 4 Nov 24 16:05 /service-compiler",
          "lrwxrwxrwx    1 0 0 4 Nov 24 16:05 /link -> /service-compiler",
          "-rwxr-xr-x    1 0 0 4 Nov 24 16:05 /file with spaces",
        ].join("\n");
        if (commands.startsWith("@-ls ")) return "";
        assert.equal(commands, "@get /service-compiler instance-1\n");
        await writeFile(join(directory, "instance-1"), elf);
        return "";
      });
      return [{ id: "instance", ...observed }];
    }, async (command, args) => {
      assert.equal(command, "trivy");
      assert.equal(args[0], "rootfs");
      await writeFile(args[args.indexOf("--output") + 1], JSON.stringify({ bomFormat: "CycloneDX", components: [
        { name: createHash("sha256").update(elf).digest("hex"), type: "application" },
        { name: "example.org/tool", purl: "pkg:golang/example.org/tool" },
        { name: "example.org/library", version: "2.1.0", purl: "pkg:golang/example.org/library@2.1.0" },
      ] }));
      return "";
    });
    assert.deepEqual(report, {
      packages: [{ ecosystem: "golang", name: "example.org/library", version: "2.1.0" }],
      executables: 1, unidentifiedExecutables: 0, truncated: false, unversioned: ["example.org/tool"],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Railway : suivre la prochaine exécution annoncée et borner l’attente", async () => {
  const start = Date.parse("2026-12-08T14:43:00.000Z");
  let now = start, polls = 0;
  const clock = { now: () => now, pause: async (duration: number) => { now += duration; } };
  const nextRunAt = "2026-12-08T14:47:00.000Z";
  const inputs = {
    instances: [{ status: "EXITED" }], nextRunAt, deadline: start + 7 * 60_000,
    read: async () => {
      polls++;
      return [{ status: now >= start + 5 * 60_000 ? "RUNNING" : "EXITED" }];
    },
  };
  assert.equal(await awaitRailwayCronInstance(inputs, clock), "running");
  assert.equal(now, start + 5 * 60_000);
  assert.equal(polls, 13);
  assert.equal(await awaitRailwayCronInstance({ ...inputs, nextRunAt: "2026-12-08T15:17:00.000Z", read: async () => assert.fail() }, clock), "outside-window");
  assert.equal(await awaitRailwayCronInstance({
    ...inputs, nextRunAt: "2026-12-08T15:17:00.000Z", previousRunAt: nextRunAt,
    read: async () => [{ status: "EXITED" }],
  }, clock), "missed");
  assert.equal(now, inputs.deadline);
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
  let images = 0, cronRunning = false, cronReads = 0, binaryReads = 0, changingReads = 0;
  const readers = {
    async caddyBuild() { return { commit: "a".repeat(40), version: "v2.11.9" }; },
    async image(reference: string) {
      images++;
      assert.equal(reference, "docker.io/library/postgres@sha256:" + "a".repeat(64));
      return { packages: [{ name: "postgresql-17", version: "17.11", ecosystem: "deb" }], truncated: false, unversioned: [] };
    },
    async container(target: { remoteId: string }, deploymentId: string) {
      reads.push(target.remoteId);
      assert.notEqual(target.remoteId, preview.id);
      if (target.remoteId === web.id) throw new Error("Pas de shell");
      if (target.remoteId === cron.id) {
        cronReads++;
        if (!cronRunning) throw new Error("Pas d’instance en exécution");
      }
      assert.equal(deploymentId, remote.services.find(service => service.id === target.remoteId)?.activeDeployments[0].id);
      return [{ id: "instance", runtimes: [{ name: target.remoteId === db.id ? "postgres" : "node", version: "22.14.0" }],
        packages: [], nodePackages: null, truncated: false }];
    },
    async binaries(target: { remoteId: string }, deploymentId: string, shellAvailable: boolean) {
      assert.equal(deploymentId, remote.services.find(service => service.id === target.remoteId)?.activeDeployments[0].id);
      if (target.remoteId === web.id) {
        assert.equal(shellAvailable, false);
        binaryReads++;
        return { packages: [{ name: "stdlib", ecosystem: "golang", version: "v1.27.3" }], executables: 1, minimalCaddy: true,
          unidentifiedExecutables: 0, truncated: false, unversioned: ["github.com/caddyserver/caddy/v2"] };
      }
      assert.equal(shellAvailable, true);
      return { packages: [], executables: 0, unidentifiedExecutables: 0, truncated: false, unversioned: [] };
    },
    async instance(target: { remoteId: string }) {
      const service = remote.services.find(item => item.id === target.remoteId)!;
      const { id, status, evidence } = service.activeDeployments[0];
      return {
        service: { projectId: railwayProjectId },
        serviceInstance: { source: { image: service.image }, cronSchedule: service.cronSchedule,
          nextCronRunAt: service === cron ? new Date(Date.now() + 30 * 60_000).toISOString() : null, activeDeployments: [{
          id: service === changing && ++changingReads % 2 === 0 ? randomUUID() : id, status, meta: { imageDigest: evidence!.imageDigest },
          instances: [{ status: service !== cron || cronRunning ? "RUNNING" : "EXITED" }],
        }] },
      };
    },
    cronWindow: awaitRailwayCronInstance,
    async cronInstances() { return assert.fail("Aucune requête pendant l’attente hors fenêtre"); },
  };
  assert.deepEqual(await planRailwayVersions(project.id), { needed: true, images: true });
  const summary = await collectRailwayProductionVersions(project.id, readers);
  assert.deepEqual(summary, { checked: 3, failed: 0, known: 0, deferred: 1, limited: 1 });
  assert.equal(images, 1);
  assert.equal(reads.length, 3);
  const key = (service: RailwayService) => `production:versions:railway:1:${connection.id}:${service.id}:${service.environmentId}`;
  const reports = await readCatalogReports<{ deployments: { id: string; issues: string[]; imageInventory: { packages: unknown[] } | null }[] }>(remote.services.map(key));
  assert.equal(reports.size, 3);
  const front = { projectId: project.id, connectionId: connection.id, remoteId: web.id, environmentId, root: "" };
  const publication = { deploymentId: web.activeDeployments[0].id, imageDigest: web.activeDeployments[0].evidence!.imageDigest! };
  const inventory = await readRailwayCaddyInventory(front, publication);
  assert.ok(inventory?.packages.some(pkg => pkg.name === "github.com/caddyserver/caddy/v2" && pkg.version === "v2.11.9"));
  assert.equal(await readRailwayCaddyInventory(front, { ...publication, imageDigest: "sha256:" + "c".repeat(64) }), undefined);
  assert.equal(await readRailwayCaddyInventory(front, { ...publication, deploymentId: randomUUID() }), undefined);
  assert.equal(reports.get(key(web))?.deployments[0].id, web.activeDeployments[0].id);
  assert.equal(reports.get(key(db))?.deployments[0].imageInventory?.packages.length, 1);
  assert.match(reports.get(key(cron))!.deployments[0].issues[0], /tâche planifiée/);
  assert.equal(reports.has(key(changing)), false);
  assert.equal(reports.has(key(preview)), false);

  t.mock.timers.tick(61 * 60_000);
  await applyRailwaySnapshot(connection.id, [remote]);
  assert.deepEqual(await planRailwayVersions(project.id), { needed: true, images: true });
  await collectRailwayProductionVersions(project.id, readers);
  assert.equal(images, 1);
  assert.equal(binaryReads, 1);

  const cronReport = async () => {
    const stored = await readCatalogReports<{ deployments: { containerAt?: string; issues: string[] }[] }>([key(cron)]);
    return stored.get(key(cron))!.deployments[0];
  };
  t.mock.timers.tick(5 * 60_000);
  cronRunning = true;
  await collectRailwayProductionVersions(project.id, readers);
  const observed = (await cronReport()).containerAt;
  assert.ok(observed);

  t.mock.timers.tick(61 * 60_000);
  await applyRailwaySnapshot(connection.id, [remote]);
  cronRunning = false;
  const before = cronReads;
  await collectRailwayProductionVersions(project.id, readers);
  const cachedCron = await cronReport();
  assert.equal(cachedCron.containerAt, observed);
  assert.deepEqual(cachedCron.issues, []);
  assert.equal(cronReads, before);

  cron.activeDeployments[0].id = randomUUID();
  cron.activeDeployments[0].evidence!.imageDigest = "sha256:" + "c".repeat(64);
  await applyRailwaySnapshot(connection.id, [remote]);
  t.mock.timers.tick(1000);
  await collectRailwayProductionVersions(project.id, readers);
  assert.equal((await cronReport()).containerAt, undefined);
  assert.match((await cronReport()).issues[0], /tâche planifiée/);

  const auditRows: string[] = [];
  // An incomplete scan of an unchanged binary must be retried after its short expiry.
  web.activeDeployments[0].id = randomUUID();
  await applyRailwaySnapshot(connection.id, [remote]);
  await collectRailwayProductionVersions(project.id, { ...readers, binaries: async (target, id, shellAvailable) => target.remoteId === web.id
    ? { packages: [], executables: 1, truncated: true, unidentifiedExecutables: 1, unversioned: [] }
    : readers.binaries(target, id, shellAvailable) });
  const readsBeforeRetry = binaryReads;
  t.mock.timers.tick(16 * 60_000);
  await applyRailwaySnapshot(connection.id, [remote]);
  await collectRailwayProductionVersions(project.id, readers);
  assert.equal(binaryReads, readsBeforeRetry + 1);
  assert.ok(await readRailwayCaddyInventory(front, { ...publication, deploymentId: web.activeDeployments[0].id }));

  const beforeAudit = await cronReport();
  db.cronSchedule = "0 2 * * *";
  await applyRailwaySnapshot(connection.id, [remote]);
  const dbReads = reads.filter(id => id === db.id).length;
  cronRunning = true;
  const auditSummary = await collectRailwayProductionVersions(project.id, readers, row => auditRows.push(row.service));
  assert.equal(auditSummary.checked, 3);
  assert.deepEqual(auditRows.sort(), [web.name, db.name, cron.name, changing.name].sort());
  assert.equal(reads.filter(id => id === db.id).length, dbReads);
  assert.deepEqual(await cronReport(), beforeAudit);
});
