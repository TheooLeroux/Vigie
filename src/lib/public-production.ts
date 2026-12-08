import { lookup, Resolver } from "node:dns/promises";
import { request } from "node:https";
import { publicAddress } from "./connectors/wordpress-observer";

export type PublicProduction = {
  status?: number;
  provider?: "vercel" | "railway" | "o2switch" | "shopify";
  redirect?: "followed" | "outside-scope";
  htmlTitle?: boolean;
};

export function publicUrl(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password &&
    (!url.port || url.port === "443") && url.hostname.includes(".") && !url.hostname.endsWith(".") ? url : null;
}

// Capture only whether an HTML title is present and bound the read.
export async function readPublicHtmlTitle(body: AsyncIterable<Buffer>) {
  const maxBytes = 32 * 1024;
  let head = "";
  for await (const chunk of body) {
    head += chunk.subarray(0, maxBytes - head.length).toString("latin1");
    if (/<title\b[^<>]*>\s*[^\s<][^<]*<\/title\s*>/i.test(head)) return true;
    if (head.length === maxBytes) break;
  }
  return false;
}

function readHttps(url: URL, address: { address: string; family: number }, signal: AbortSignal, readTitle: boolean) {
  return new Promise<{ status: number; server?: string; location?: string; challenge: boolean; htmlTitle?: boolean }>((resolve, reject) => {
    const req = request({
      hostname: address.address, family: address.family, servername: url.hostname, port: 443,
      path: url.pathname + url.search, headers: { Host: url.hostname, "User-Agent": "Vigie-public-monitor/1.0" },
      signal,
    }, response => {
      const result = {
        status: response.statusCode || 502, server: typeof response.headers.server === "string" ? response.headers.server : undefined,
        location: response.headers.location,
        challenge: response.headers["cf-mitigated"] === "challenge" || (!!response.headers["tiger-protect-security"] && response.statusCode === 503),
      };
      if (readTitle && result.status === 200 && !result.challenge &&
          /^text\/html\b/i.test(response.headers["content-type"] ?? "") &&
          (!response.headers["content-encoding"] || response.headers["content-encoding"] === "identity")) {
        readPublicHtmlTitle(response).then(htmlTitle => resolve({ ...result, htmlTitle }), reject);
        return;
      }
      resolve(result);
      response.destroy();
    });
    req.on("error", reject);
    req.end();
  });
}

export async function inspectPublicProduction(value: string, readTitle = false): Promise<PublicProduction> {
  const url = publicUrl(value);
  if (!url) return {};
  url.search = "";
  const canonicalHost = url.hostname.replace(/^www\./, "");
  const resolver = new Resolver({ timeout: 1_500, tries: 1 });
  const signal = AbortSignal.timeout(6_000);
  async function inspect(current: URL, redirects: number): Promise<PublicProduction> {
    const [addresses, aliases] = await Promise.all([
      lookup(current.hostname, { all: true }).catch(() => []),
      resolver.resolveCname(current.hostname).catch(() => []),
    ]);
    if (!addresses.length || addresses.some(address => !publicAddress(address.address))) return {};
    const dns = [current.hostname, ...aliases].map(name => name.toLowerCase().replace(/\.$/, ""));
    const dnsProvider =
      dns.some(name => name === "shops.myshopify.com" || name.endsWith(".myshopify.com")) ||
      addresses.some(item => item.address === "23.227.38.65") ? "shopify" :
      dns.some(name => name.endsWith(".railway.app")) ? "railway" :
      dns.some(name => name.endsWith(".vercel.app") || /(?:^|\.)vercel-dns(?:-\d+)?\.com$/.test(name)) ? "vercel" : undefined;
    const address = addresses.find(item => item.family === 4) ?? addresses[0];
    const result = await readHttps(current, address, signal, readTitle).catch(() => null);
    if (!result) return { provider: dnsProvider };
    const server = result.server?.toLowerCase();
    const httpProvider = server === "vercel" ? "vercel" : server?.startsWith("railway-") ? "railway" :
      server?.startsWith("o2switch-") ? "o2switch" : undefined;
    // A redirect between the bare domain and www still serves the same website.
    if ([301, 302, 303, 307, 308].includes(result.status) && result.location && redirects < 2) {
      const next = publicUrl(URL.parse(result.location, current)?.href ?? "");
      if (next && next.hostname.replace(/^www\./, "") === canonicalHost) {
        next.search = "";
        const redirected = await inspect(next, redirects + 1);
        return { ...redirected, redirect: redirected.redirect ?? "followed" };
      }
    }
    const provider = dnsProvider && httpProvider && dnsProvider !== httpProvider ? undefined : dnsProvider ?? httpProvider;
    const redirect = result.status >= 300 && result.status < 400 && result.location ? "outside-scope" : undefined;
    return { provider, status: result.challenge ? 403 : result.status, redirect, htmlTitle: result.htmlTitle };
  }
  let end: () => void = () => {};
  try {
    return await Promise.race([
      inspect(url, 0).catch(() => ({})),
      new Promise<PublicProduction>(resolve => {
        end = () => resolve({});
        signal.addEventListener("abort", end, { once: true });
      }),
    ]);
  } finally { signal.removeEventListener("abort", end); resolver.cancel(); }
}
