// The production target and accepted redirect paths are fixed on both runners.
export const pilotOrigin = "https://vigie-azure.vercel.app";
export const pilotAvailabilityKey = "production:availability:1:vigie";
export type PilotAvailability = Awaited<ReturnType<typeof observeAvailability>>;
const expectedTitle = "Connexion — Vigie";
const maxBytes = 32 * 1024;
type State = "available" | "unavailable" | "protected" | "rate-limited" | "unexpected-page" | "unexpected-redirect" | "network-error";

async function matchesTitle(response: Response) {
  if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/html") || !response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let head = "", bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, maxBytes - bytes);
      bytes += part.length;
      head += decoder.decode(part, { stream: true });
      const title = /<title\b[^<>]*>([^<>]*)<\/title\s*>/i.exec(head);
      if (title) return title[1].trim() === expectedTitle;
    }
    return false;
  } finally { await reader.cancel(); }
}

export async function observeAvailability(transport: typeof fetch = fetch) {
  const checkedAt = new Date().toISOString();
  const signal = AbortSignal.timeout(10_000);
  const redirects: { code: number; path: string }[] = [];
  let url = new URL("/", pilotOrigin);
  let status: number | null = null;
  const result = (state: State, titleMatches: boolean | null = null) =>
    ({ checkedAt, state, status, redirects, path: url.pathname, titleMatches });
  try {
    for (;;) {
      const response = await transport(url, { signal, redirect: "manual", cache: "no-store",
        headers: { "User-Agent": "Vigie-public-monitor/1.0", Accept: "text/html" } });
      status = response.status;
      if ([301, 302, 303, 307, 308].includes(status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        const next = location && URL.parse(location, url);
        if (!next || next.origin !== pilotOrigin || next.username || next.password || next.search ||
          next.pathname !== "/connexion" || redirects.length >= 1) return result("unexpected-redirect");
        redirects.push({ code: status, path: next.pathname });
        url = next;
        continue;
      }
      if (status === 200) {
        const valid = await matchesTitle(response);
        return result(valid ? "available" : "unexpected-page", valid);
      }
      await response.body?.cancel();
      if ([401, 403].includes(status)) return result("protected");
      if (status === 429) return result("rate-limited");
      return result("unavailable");
    }
  } catch { return result("network-error"); }
}
