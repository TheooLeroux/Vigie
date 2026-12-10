// Older Vercel deployments represent generated routes with an opaque team-scoped function name.
export function hostedCraRoutes(deployment: any): number | undefined {
  if (deployment.projectSettings?.framework !== "create-react-app" || !Array.isArray(deployment.lambdas) ||
      deployment.crons?.length || Object.keys(deployment.functions ?? {}).length) return;
  let routes = 0;
  for (const build of deployment.lambdas) {
    if (build.readyState !== "READY" || !Array.isArray(build.output)) return;
    for (const output of build.output) {
      if (output.type === "file") continue;
      if (typeof output.functionName !== "string" || !/^team_[A-Za-z0-9]+-[a-f0-9]+$/.test(output.functionName) ||
          output.path !== "__fn_" + output.functionName + "__" || Object.keys(output).some(k => k !== "path" && k !== "functionName")) return;
      routes++;
    }
  }
  return routes;
}
