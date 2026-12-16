import { startProductionUpdate, previewStatus } from "@/lib/updates/preview-service";
import { readDailySchedule, saveDailySchedule } from "@/lib/daily-schedule";
import { dailyCatalog } from "@/lib/daily-maintenance";
import { randomUUID } from "node:crypto";
import { observedProjectDetail } from "@/lib/project-observations";
import { collectNewProject } from "@/lib/first-project-collection";
import { addProjectDatabase, availableProjectDatabases, databaseOptions, projectOnboarding, removeProjectDatabase } from "@/lib/project-databases";
import {
  vercelState,
  saveVercelConnection,
  testVercelConnection,
  synchronizeVercel,
  createVercelProject,
  linkVercelProject,
  disconnectVercel,
} from "@/lib/vercel";
import {
  railwayState,
  saveRailwayConnection,
  testRailwayConnection,
  synchronizeRailway,
  linkRailwayProject,
  createRailwayProject,
  disconnectRailway,
} from "@/lib/railway";
import { requireSession } from "@/lib/auth";
import { confirmRailwayServiceMove } from "@/lib/railway-relocations";
import { projectUpdates, startFullProjectUpdate, startPartialPublication, startManualAssessment, startProjectUpdate, configureUpdateSource, closeInterruptedUpdate } from "@/lib/updates/service";
import { readUpdateSource } from "@/lib/updates/storage";
import { updateTargets } from "@/lib/updates/targets";
import { refreshProjectHosting, retryProjectControls } from "@/lib/updates/refresh-hosting";
import { qualificationPending } from "@/lib/updates/preview-targets";
import { projectSummaries } from "@/lib/project-summaries";
import { readProjectRoutings } from "@/lib/production-routing";
import { publicHosting } from "@/lib/production-observation";
import { invalidateMaintenanceCache } from "@/lib/scheduled-maintenance-cache";
import { loadSecurityWatchSnapshot } from "@/lib/security-watch-cache";
import { activityPage, clearActivityFocus } from "@/lib/activity";
import { downloadBackup, listBackups } from "@/lib/backups";
import { backupSiteOptions, requestBackup } from "@/lib/manual-backup";
import {
  hostingConnections,
  saveHostingConnection,
  testHostingConnection,
  disconnectHostingConnection,
  discoverHostingConnection,
} from "@/lib/hosting-connections";
import {
  hostingDiscovery,
  hostingInstallation,
  linkHostingInstallation,
  createProjectFromInstallation,
  resolveHostingInstallation,
  ignoreHostingInstallation,
} from "@/lib/hosting-discovery";
import { withAuditActor } from "@/lib/audit-context";
import {
  collectHostingInventories,
  observerPlan,
  installObserver,
  provisionLinkedObserver,
  provisionLinkedObservers,
} from "@/lib/hosting-inventory";
import { z } from "zod";
import {
  database,
  get,
  list,
  save,
  remove,
  transaction,
  requireProject,
  workspaceData,
  saveInventory,
  log,
  createClient,
  updateClient,
  resolveProjectClient,
} from "@/lib/db";
import {
  projectSchema,
  clientSchema,
  environmentSchema,
  serviceSchema,
  accessSchema,
  resourceSchema,
  inventorySchema,
  manualInventorySchema,
} from "@/lib/validation";
import { parseLockfile, escapeCsv } from "@/lib/inventory";
import { assertLocal, body, ApiError, errorResponse } from "@/lib/http";
import type {
  Workspace,
  Project,
  Service,
  Environment,
  Access,
  Resource,
} from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
type Context = { params: Promise<{ path: string[] }> };

async function addedProject<T extends { projectId: string; created?: boolean; databaseAdded?: boolean }>(result: T) {
  const collection = result.created === false && !result.databaseAdded ? { queued: false }
    : await collectNewProject(result.projectId).catch(() => ({ queued: false }));
  return Response.json({ ...result, collectionQueued: collection.queued });
}

async function handleRequest(request: Request, context: Context) {
  try {
    const url = new URL(request.url);
    const workspace = z
      .literal("live")
      .parse(url.searchParams.get("workspace") || "live") as Workspace;
    const { path } = await context.params;
    const [root, id, child] = path;
    const method = request.method;
    if (root === "daily-schedule" && path.length === 1) {
      if (method === "GET") {
        const [settings, sites] = await Promise.all([readDailySchedule(), dailyCatalog()]);
        return Response.json({ settings, sites });
      }
      if (method === "POST") return Response.json(await saveDailySchedule(await body(request)));
    }
    if (method === "POST" && root === "activity" && id === "clear-focus" && path.length === 2)
      return Response.json(await clearActivityFocus(await body(request), workspace));
    if (method === "POST" && root === "backups" && path.length === 1) {
      return Response.json(await requestBackup(await body(request)), { status: 202 });
    }
    if (method === "GET" && root === "projects" && id === "database-options" && path.length === 2)
      return Response.json(databaseOptions());
    if (root === "projects" && child === "databases") {
      const projectId = z.uuid().parse(id);
      if (method === "GET" && path.length === 3) return Response.json(await availableProjectDatabases(projectId, workspace));
      if (method === "POST" && path.length === 3) return Response.json(await addProjectDatabase(projectId, workspace, await body(request)));
      if (method === "DELETE" && path.length === 4) return Response.json(await removeProjectDatabase(projectId, workspace, z.uuid().parse(path[3])));
    }
    if (method === "POST" && (root === "projects" && !id || root === "import")) {
      throw new ApiError("Sélectionnez un projet détecté chez un hébergeur dans Ajouter un projet.", 410);
    }
    if ((root === "previews" || root === "vercel-updates") && path.length === 4 && ["POST", "GET"].includes(method)) {
      const key = { projectId: z.uuid().parse(id), connectionId: z.uuid().parse(child), remoteId: z.string().regex(/^prj_[\w-]+$/).parse(path[3]) };
      if (method === "GET") return Response.json(await previewStatus(key));
      if (root === "previews") throw new ApiError("Rechargez Vigie pour lancer une mise à jour en production.", 410);
      const { requestId } = z.object({ requestId: z.uuid() }).strict().parse(await body(request));
      return Response.json(await startProductionUpdate(key, requestId), { status: 202 });
    }
    if (method === "POST" && root === "project-summaries" && path.length === 1) {
      const input = z.object({ ids: z.array(z.string().uuid()).max(200) }).parse(await body(request));
      return Response.json(await projectSummaries(input.ids, request.signal));
    }
    if (method === "POST" && root === "updates" && id === "refresh" && path.length === 2) {
      const input = z.object({ projectId: z.string().uuid(), force: z.boolean().optional() }).parse(await body(request));
      const refresh = await refreshProjectHosting(input.projectId, undefined, { wordpress: true, force: input.force });
      const state = await projectUpdates(input.projectId);
      let queued = false;
      if (input.force && (state.automaticControls?.some(control => control.error) ||
          state.targets.some(target => target.sourceBlock === qualificationPending))) {
        try { queued = await retryProjectControls(input.projectId); }
        catch { refresh.errors.push("La relance des analyses GitHub n’a pas pu être confirmée."); }
      }
      return Response.json({ ...refresh, queued, state }, { headers: { "Cache-Control": "private, no-store" } });
    }
    if (method === "GET") {
      if (root === "backups" && id === "targets" && path.length === 2) {
        return Response.json(await backupSiteOptions(), { headers: { "Cache-Control": "private, no-store" } });
      }
      if (root === "security-watch" && path.length === 1) {
        const revision = z.union([z.iso.datetime(), z.literal("missing")]).optional()
          .parse(url.searchParams.get("revision") ?? undefined);
        const { snapshot, source } = await loadSecurityWatchSnapshot(revision === "missing" ? null : revision);
        return Response.json(snapshot
          ? { ...snapshot.watch, savedAt: snapshot.savedAt }
          : { error: "Aucun relevé récent de la veille n’est disponible." }, {
          status: snapshot ? 200 : 503,
          headers: { "Cache-Control": "private, no-store", "X-Vigie-Watch-Source": source },
        });
      }
      if (root === "activity" && path.length === 1) return Response.json(await activityPage(Object.fromEntries(url.searchParams.entries().filter(([key]) => key !== "workspace")), workspace));
      if (root === "backups" && path.length === 1) {
        return Response.json(await listBackups(), { headers: { "Cache-Control": "private, no-store" } });
      }
      if (root === "backups" && id && child === "download" && path.length === 3) {
        return await downloadBackup(z.uuid().parse(id));
      }
      if (root === "updates" && id && child === "source" && path.length === 3) {
        const targets = await updateTargets(z.string().uuid().parse(id));
        const target = targets.find(target => target.id === url.searchParams.get("targetId"));
        if (!target || target.mode !== "archive") throw new ApiError("Sources introuvables.", 404);
        const source = await readUpdateSource(target.id);
        if (!source?.settings.archive) throw new ApiError("Sources introuvables.", 404);
        return new Response(Buffer.from(source.settings.archive, "base64"), { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="vigie-sources.zip"', "Cache-Control": "private, no-store" } });
      }
      if (root === "updates" && path.length === 1)
        return Response.json(await projectUpdates(z.string().uuid().parse(url.searchParams.get("projectId"))));
      if (root === "vercel" && path.length === 1)
        return Response.json((await vercelState({ includeAccess: true })));
      if (root === "railway" && path.length === 1)
        return Response.json((await railwayState({ includeAccess: true })));
      if (
        root === "installations" &&
        id &&
        child === "observer-plan" &&
        path.length === 3
      )
        return Response.json((await observerPlan(id)));
      if (root === "connections" && path.length === 1) {
        const connections = (await hostingConnections(true));
        return Response.json({
          connections,
          discoveries: Object.fromEntries(
            (await Promise.all(connections.map(async (c) => [c.id, (await hostingDiscovery(c.id))]))),
          ),
        });
      }
      if (
        root === "connections" &&
        id &&
        child === "discovery" &&
        path.length === 3
      )
        return Response.json((await hostingDiscovery(id)));
      if (root === "workspace" && path.length === 1) {
        const data = await workspaceData(workspace);
        if (workspace !== "live") return Response.json(data);
        const reports = await readProjectRoutings(data.projects).catch(() => null);
        return Response.json({ ...data, publicHosting: Object.fromEntries([...(reports ?? [])].flatMap(([projectId, report]) => {
          const hosting = publicHosting(report);
          return hosting ? [[projectId, hosting]] : [];
        })) });
      }
      if (root === "projects" && id && path.length === 2)
        return Response.json(await observedProjectDetail(id, workspace));
      if (root === "export" && path.length === 1) {
        const data = (await workspaceData(workspace));
        const projects = data.projects.map((p) => {
          const service =
            data.services.find(
              (s) =>
                s.projectId === p.id &&
                data.environments.find((e) => e.id === s.environmentId)
                  ?.kind === "production",
            ) || data.services.find((s) => s.projectId === p.id);
          return {
            ...p,
            clientId: undefined,
            technology: service?.technology || "",
            provider: service?.provider || "",
            runtime: service?.runtime || "",
            version: service?.version || "",
            repository: service?.repository || "",
          };
        });
        const date = new Date().toISOString().slice(0, 10);
        if (url.searchParams.get("format") === "csv") {
          const columns = [
            "name",
            "url",
            "client",
            "owner",
            "criticality",
            "lifecycle",
            "technology",
            "provider",
            "runtime",
            "version",
            "repository",
            "tags",
            "description",
          ] as const;
          const csv =
            "\uFEFF" +
            [
              columns.join(";"),
              ...projects.map((p) =>
                columns
                  .map((c) => escapeCsv(c === "tags" ? p.tags.join("|") : p[c]))
                  .join(";"),
              ),
            ].join("\r\n");
          return new Response(csv, {
            headers: {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition": `attachment; filename="vigie-${workspace}-${date}.csv"`,
            },
          });
        }
        return new Response(
          JSON.stringify(
            {
              format: "vigie.inventory",
              version: 1,
              exportedAt: new Date().toISOString(),
              workspace,
              scope: "projects-and-primary-service",
              projects,
            },
            null,
            2,
          ),
          {
            headers: {
              "Content-Type": "application/json",
              "Content-Disposition": `attachment; filename="vigie-${workspace}-${date}.json"`,
            },
          },
        );
      }
      if (root === "health")
        return Response.json({
          status: "ok",
          mode: "local",
          database: !!database(),
          version: "0.1.0",
        });
    }
    if (method === "POST") {
      const raw = await body(request);
      if (root === "updates" && id === "assessment" && path.length === 2)
        return Response.json(await startManualAssessment(raw), { status: 202 });
      if (root === "updates" && id === "partial" && path.length === 2)
        return Response.json(await startPartialPublication(raw), { status: 202 });
      if (root === "updates" && id === "project" && path.length === 2)
        return Response.json(await startFullProjectUpdate(raw), { status: 202 });
      if (root === "updates" && path.length === 1)
        return Response.json(await startProjectUpdate(raw), { status: 202 });
      if (root === "updates" && id && child === "source" && path.length === 3)
        return Response.json(await configureUpdateSource(z.string().uuid().parse(id), raw));
      if (root === "updates" && id && child === "close" && path.length === 3)
        return Response.json(await closeInterruptedUpdate(z.string().uuid().parse(id), raw));
      if (root === "vercel" && path.length === 1)
        return Response.json((await saveVercelConnection(raw)), { status: 201 });
      if (root === "vercel" && id && child === "sync" && path.length === 3)
        return Response.json(await synchronizeVercel(id));
      if (root === "vercel" && id && child === "test" && path.length === 3)
        return Response.json(await testVercelConnection(id));
      if (
        root === "vercel" &&
        id &&
        child === "projects" &&
        path.length === 5
      ) {
        const remote = z
          .string()
          .regex(/^prj_[a-zA-Z0-9]+$/)
          .parse(path[3]);
        if (path[4] === "create")
          return await addedProject(await createVercelProject(id, remote, projectOnboarding.parse(raw).database));
        if (path[4] === "link")
          return Response.json(
            (await linkVercelProject(
              id,
              remote,
              z.object({ projectId: z.string().uuid() }).parse(raw).projectId,
            )),
          );
      }
      if (root === "railway" && id === "service-moves" && path.length === 2) {
        await confirmRailwayServiceMove(raw);
        return Response.json({ ok: true });
      }
      if (root === "railway" && path.length === 1)
        return Response.json((await saveRailwayConnection(raw)), { status: 201 });
      if (root === "railway" && id && child === "sync" && path.length === 3)
        return Response.json(await synchronizeRailway(id));
      if (root === "railway" && id && child === "test" && path.length === 3)
        return Response.json(await testRailwayConnection(id));
      if (
        root === "railway" &&
        id &&
        child === "projects" &&
        path.length === 5
      ) {
        const remoteId = z.string().uuid().parse(path[3]);
        if (path[4] === "link")
          return Response.json(
            (await linkRailwayProject(
              id,
              remoteId,
              z.object({ projectId: z.string().uuid() }).parse(raw).projectId,
            )),
          );
        if (path[4] === "create")
          return await addedProject(await createRailwayProject(id, remoteId, projectOnboarding.parse(raw).database));
      }
      if (
        root === "connections" &&
        id &&
        child === "inventory" &&
        path.length === 3
      )
        return Response.json(await collectHostingInventories(id));
      if (root === "installations" && id && path.length === 3) {
        if (child === "inventory") {
          const item = (await hostingInstallation(id));
          return Response.json(
            await collectHostingInventories(
              item.connectionId,
              fetch,
              fetch,
              id,
            ),
          );
        }
        if (child === "observer") {
          const input = z.object({ confirm: z.literal(true) }).parse(raw);
          return Response.json(await installObserver(id, input.confirm));
        }
      }
      if (
        root === "connections" &&
        id &&
        child === "discover" &&
        path.length === 3
      ) {
        const result = await discoverHostingConnection(id);
        const provisioned = await provisionLinkedObservers(id);
        return Response.json({
          ...result,
          discovery: provisioned.discovery,
          observerIssues: provisioned.issues,
        });
      }
      if (root === "installations" && id && path.length === 3) {
        if (child === "resolve") {
          const result = await resolveHostingInstallation(id);
          if (!result.projectId) return Response.json(result);
          await provisionLinkedObserver(id);
          return Response.json({ ...result, discovery: await hostingDiscovery(result.discovery.connectionId) });
        }
        if (child === "link") {
          (await linkHostingInstallation(id, raw));
          await provisionLinkedObserver(id);
          return Response.json(
            (await hostingDiscovery((await hostingInstallation(id)).connectionId)),
          );
        }
        if (child === "create") {
          const result = await createProjectFromInstallation(id, projectOnboarding.parse(raw).database);
          await provisionLinkedObserver(id);
          return await addedProject({
            ...result,
            discovery: (await hostingDiscovery((await hostingInstallation(id)).connectionId)),
          });
        }
        if (child === "ignore")
          return Response.json((await ignoreHostingInstallation(id, raw)));
      }
      if (root === "connections" && path.length === 1)
        return Response.json((await saveHostingConnection(raw)), { status: 201 });
      if (root === "connections" && id && child === "test" && path.length === 3)
        return Response.json(await testHostingConnection(id));
      if (root === "clients" && !id) {
        const input = clientSchema.parse(raw);
        return Response.json(
          (await transaction(async () => (await createClient(workspace, input)))),
          { status: 201 },
        );
      }

      if (root === "projects" && id && child === "environments") {
        (await requireProject(id, workspace));
        const input = environmentSchema.parse(raw);
        const env = (await transaction(async () => {
          const env = (await save<Environment>(
            "environments",
            workspace,
            { ...input, id: randomUUID(), projectId: id },
            id,
          ));
          (await log(
            workspace,
            "environment.created",
            `Environnement « ${env.name} » ajouté.`,
            id,
          ));
          return env;
        }));
        return Response.json(env, { status: 201 });
      }
      if (root === "projects" && id && child === "services") {
        (await requireProject(id, workspace));
        const input = serviceSchema.parse(raw);
        const env = (await get<Environment>(
          "environments",
          input.environmentId,
          workspace,
        ));
        if (!env || env.projectId !== id)
          throw new ApiError("Environnement introuvable pour ce projet.");
        const s = (await transaction(async () => {
          const s = (await save<Service>(
            "services",
            workspace,
            { ...input, id: randomUUID(), projectId: id },
            id,
          ));
          (await log(
            workspace,
            "service.created",
            `Service « ${s.name} » ajouté.`,
            id,
          ));
          return s;
        }));
        return Response.json(s, { status: 201 });
      }
      if (root === "projects" && id && child === "accesses") {
        (await requireProject(id, workspace));
        const input = accessSchema.parse(raw);
        const a = (await transaction(async () => {
          const a = (await save<Access>(
            "accesses",
            workspace,
            { ...input, id: randomUUID(), projectId: id },
            id,
          ));
          (await log(
            workspace,
            "access.created",
            `Référence d’accès « ${a.label} » ajoutée.`,
            id,
          ));
          return a;
        }));
        return Response.json(a, { status: 201 });
      }
      if (root === "projects" && id && child === "review") {
        const p = (await requireProject(id, workspace));
        const next = (await transaction(async () => {
          const next = (await save<Project>("projects", workspace, {
            ...p,
            reviewedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }));
          (await log(
            workspace,
            "project.reviewed",
            "Documentation relue manuellement. Ce n’est pas un contrôle de sécurité.",
            id,
          ));
          return next;
        }));
        return Response.json(next);
      }
      if (root === "resources" && !id) {
        const input = resourceSchema.parse(raw);
        input.projectIds = [...new Set(input.projectIds)];
        for (const p of input.projectIds) (await requireProject(p, workspace));
        const r = (await transaction(async () => {
          const r = (await save<Resource>("resources", workspace, {
            ...input,
            id: randomUUID(),
          }));
          (await log(
            workspace,
            "resource.created",
            `Ressource « ${r.name} » ajoutée.`,
          ));
          return r;
        }));
        return Response.json(r, { status: 201 });
      }
      if (root === "inventories" && !id) {
        const input = inventorySchema.parse(raw);
        const parsed = parseLockfile(input.filename, input.content);
        return Response.json(
          (await saveInventory(
            workspace,
            input.serviceId,
            "lockfile",
            input.filename,
            input.commitRef,
            parsed,
          )),
          { status: 201 },
        );
      }
      if (root === "inventories" && id === "manual") {
        const input = manualInventorySchema.parse(raw);
        return Response.json(
          (await saveInventory(
            workspace,
            input.serviceId,
            "manual",
            "Saisie manuelle",
            "",
            input.components,
          )),
          { status: 201 },
        );
      }
    }
    if (method === "PATCH") {
      const raw = await body(request);
      if (root === "vercel" && id && path.length === 2)
        return Response.json((await saveVercelConnection(raw, id)));
      if (root === "railway" && id && path.length === 2)
        return Response.json((await saveRailwayConnection(raw, id)));
      if (root === "connections" && id && path.length === 2)
        return Response.json((await saveHostingConnection(raw, id)));
      if (root === "clients" && id && path.length === 2) {
        const input = clientSchema.partial().parse(raw);
        for (const key of Object.keys(input) as (keyof typeof input)[])
          if (!Object.hasOwn(raw, key)) delete input[key];
        return Response.json(
          (await transaction(async () => (await updateClient(workspace, id, input)))),
        );
      }
      if (root === "projects" && id) {
        const current = (await requireProject(id, workspace));
        const patch = projectSchema.partial().parse(raw);
        for (const key of Object.keys(patch) as (keyof typeof patch)[])
          if (!Object.hasOwn(raw, key)) delete patch[key];
        const next = (await transaction(async () => {
          const next = (await save<Project>("projects", workspace, {
            ...current,
            ...patch,
            ...("clientId" in patch || "client" in patch
              ? (await resolveProjectClient(workspace, patch))
              : {}),
            updatedAt: new Date().toISOString(),
          }));
          (await log(
            workspace,
            patch.lifecycle && patch.lifecycle !== current.lifecycle
              ? "project.archived"
              : "project.updated",
            patch.lifecycle === "archived"
              ? "Projet archivé."
              : patch.lifecycle === "active" && current.lifecycle === "archived"
                ? "Projet réactivé."
                : "Informations du projet modifiées.",
            id,
          ));
          return next;
        }));
        return Response.json(next);
      }
      if (root === "services" && id) {
        const current = (await get<Service>("services", id, workspace));
        if (!current) throw new ApiError("Service introuvable.", 404);
        const patch = serviceSchema.parse(raw);
        const env = (await get<Environment>(
          "environments",
          patch.environmentId,
          workspace,
        ));
        if (!env || env.projectId !== current.projectId)
          throw new ApiError("Environnement introuvable pour ce projet.");
        return Response.json(
          (await transaction(async () => {
            const s = (await save<Service>(
              "services",
              workspace,
              { ...current, ...patch },
              current.projectId,
            ));
            (await log(
              workspace,
              "service.updated",
              `Service « ${s.name} » modifié.`,
              s.projectId,
            ));
            return s;
          })),
        );
      }
      if (root === "resources" && id) {
        const current = (await get<Resource>("resources", id, workspace));
        if (!current) throw new ApiError("Ressource introuvable.", 404);
        const input = resourceSchema.parse(raw);
        input.projectIds = [...new Set(input.projectIds)];
        for (const p of input.projectIds) (await requireProject(p, workspace));
        return Response.json(
          (await transaction(async () => {
            const r = (await save<Resource>("resources", workspace, { ...input, id }));
            (await log(
              workspace,
              "resource.updated",
              `Ressource « ${r.name} » modifiée.`,
            ));
            return r;
          })),
        );
      }
    }
    if (
      method === "DELETE" &&
      root === "vercel" &&
      id &&
      child === "token" &&
      path.length === 3
    )
      return Response.json((await disconnectVercel(id)));
    if (
      method === "DELETE" &&
      root === "railway" &&
      id &&
      child === "token" &&
      path.length === 3
    )
      return Response.json((await disconnectRailway(id)));
    if (
      method === "DELETE" &&
      root === "connections" &&
      id &&
      path.length === 2
    )
      return Response.json((await disconnectHostingConnection(id)));
    if (method === "DELETE" && root === "accesses" && id) {
      const a = (await get<Access>("accesses", id, workspace));
      if (!a) throw new ApiError("Accès introuvable.", 404);
      (await transaction(async () => {
        (await remove("accesses", id, workspace));
        (await log(
          workspace,
          "access.removed",
          `Référence d’accès « ${a.label} » retirée.`,
          a.projectId,
        ));
      }));
      return Response.json({ ok: true });
    }
    throw new ApiError("Route introuvable.", 404);
  } catch (error) {
    return errorResponse(error);
  }
}
async function handler(request: Request, context: Context) {
  try {
    assertLocal(request);
    const session = await requireSession(request.headers);
    const response = await withAuditActor(
      { name: session.user.name, email: session.user.email },
      () => handleRequest(request, context),
    );
    if (response.ok && ["POST", "PATCH", "DELETE"].includes(request.method)) {
      const { path: [root] } = await context.params;
      if (["projects", "connections", "installations", "vercel", "railway", "updates", "services", "environments", "accesses", "import"].includes(root)) {
        await invalidateMaintenanceCache();
      }
    }
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}
export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
