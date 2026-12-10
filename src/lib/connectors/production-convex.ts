import { z } from "zod";
import { convexTarget } from "../convex-monitor";
import { DatabaseSourceError } from "../database-monitor";
import { railwayConnectionRequest } from "../updates/providers";
import { readConvexMetadata } from "./convex-monitor";

const runningService = (serviceId: string) => z.object({
  serviceId: z.literal(serviceId),
  activeDeployments: z.array(z.object({ status: z.literal("SUCCESS") })).min(1).max(1),
});
const settings = z.object({
  environment: z.object({ id: z.literal(convexTarget.environmentId), projectId: z.literal(convexTarget.railwayProjectId),
    name: z.literal("production"), isEphemeral: z.literal(false) }),
  monitor: runningService(convexTarget.monitorId),
  front: runningService(convexTarget.frontendId),
  existingKey: z.object({ MONITOR_CONVEX_DEPLOY_KEY: z.string().optional() }),
  frontend: z.object({ VITE_CONVEX_URL: z.string() }),
});

const bindingQuery = `query ConvexProductionBindings($project:String!,$env:String!,$monitor:String!,$front:String!){
  environment(id:$env){id projectId name isEphemeral}
  monitor:serviceInstance(serviceId:$monitor,environmentId:$env){serviceId activeDeployments{status}}
  front:serviceInstance(serviceId:$front,environmentId:$env){serviceId activeDeployments{status}}
  existingKey:variables(projectId:$project,environmentId:$env,serviceId:$monitor)
  frontend:variables(projectId:$project,environmentId:$env,serviceId:$front)
}`;

export async function readProductionConvex(connectionId: string) {
  const { railwayProjectId, environmentId, monitorId, frontendId } = convexTarget;
  const result = await railwayConnectionRequest(connectionId, bindingQuery, {
    project: railwayProjectId, env: environmentId, monitor: monitorId, front: frontendId,
  });
  const binding = settings.safeParse(result);
  if (!binding.success) throw new DatabaseSourceError("unavailable");
  return readConvexMetadata(binding.data.frontend.VITE_CONVEX_URL, binding.data.existingKey.MONITOR_CONVEX_DEPLOY_KEY ?? "");
}
