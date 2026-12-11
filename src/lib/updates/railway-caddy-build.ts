import { valid } from "semver";
import { railwayConnectionRequest } from "./providers";
import { boundedSourceJson } from "./source-http";

export const caddyModule = "github.com/caddyserver/caddy/v2";
export type CaddyBuild = { commit: string; version: string };

// Only accept build steps from the Caddy stage that produced the deployed /caddy.
export function caddySourceCommit(logs: { message: string }[]) {
  const steps = new Set(logs.map(row => row.message.trim()));
  const sources = [...steps].filter(line => line.startsWith("[caddy 2/5] "));
  const commit = sources.length === 1 && sources[0].match(/^\[caddy 2\/5\] ADD --checksum=sha256:[a-f0-9]{64} https:\/\/codeload\.github\.com\/caddyserver\/caddy\/tar\.gz\/([a-f0-9]{40}) \/caddy\.tgz$/)?.[1];
  if (!commit || !steps.has("[caddy 3/5] RUN mkdir /src && tar -xzf /caddy.tgz -C /src --strip-components=1") ||
    !steps.has("[caddy 4/5] WORKDIR /src") ||
    ![...steps].some(line => /^\[caddy 5\/5\] RUN (?:go get golang\.org\/x\/crypto@v[\w.-]+ && )?go build -trimpath -buildvcs=false -ldflags="-s -w" -o \/caddy \.\/cmd\/caddy$/.test(line)) ||
    !steps.has("[stage-2 1/3] COPY --from=caddy /caddy /caddy") ||
    !steps.has("[stage-2 2/3] COPY --from=frontend /app/dist /dist") ||
    !steps.has("[stage-2 3/3] COPY Caddyfile /Caddyfile")) return;
  return commit;
}

export async function readCaddyBuild(connectionId: string, deploymentId: string, request = railwayConnectionRequest, transport = fetch): Promise<CaddyBuild | undefined> {
  const data = await request(connectionId, "query($id:String!){buildLogs(deploymentId:$id,limit:500){message}}", { id: deploymentId });
  const commit = caddySourceCommit(data.buildLogs ?? []);
  if (!commit) return;
  const response = await transport("https://proxy.golang.org/" + caddyModule + "/@v/" + commit + ".info", { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok) return;
  const info = await boundedSourceJson(response, 8192);
  if (info?.Origin?.VCS !== "git" || info.Origin.URL !== "https://github.com/caddyserver/caddy" || info.Origin.Hash !== commit ||
    typeof info.Version !== "string" || !info.Version.startsWith("v2.") || !valid(info.Version)) return;
  return { commit, version: info.Version };
}
