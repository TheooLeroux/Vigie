// Match the complete source title so that additional conditions in a revised
// advisory are never silently dropped from its French wording.
const frenchTitles = new Map([
  ["plugins/wp-rocket — WP Rocket < 3.24.2 - Unauthenticated Remote Code Execution", "WP Rocket — avant la version 3.24.2, une exécution de code à distance est possible sans authentification"],
  ["WP Rocket < 3.24.2 - Unauthenticated Remote Code Execution", "WP Rocket — avant la version 3.24.2, une exécution de code à distance est possible sans authentification"],
  ["jsonpath has Arbitrary Code Injection via Unsafe Evaluation of JSON Path Expressions", "jsonpath — l’évaluation d’une expression JSONPath peut permettre l’injection de code"],
  ["proxy-addr vulnerable to IP spoofing via IPv4-mapped IPv6 trust subnet", "proxy-addr — un sous-réseau de confiance IPv6 avec adresses IPv4 mappées peut permettre l’usurpation d’une adresse IP"],
  ["websocket-driver — Message corruption and denial of service triggered by crafted client message", "websocket-driver — un message client malformé peut corrompre les échanges ou interrompre le service"],
  ["websocket-driver — Message corruption via abuse of protocol length headers", "websocket-driver — des en-têtes de longueur manipulés peuvent corrompre les messages"],
  ["form-data uses unsafe random function in form-data for choosing boundary", "form-data — la frontière entre les champs d’un formulaire peut être prédite"],
  ["websocket-driver: Message corruption and denial of service triggered by crafted client message", "websocket-driver — un message client malformé peut corrompre les échanges ou interrompre le service"],
  ["cross-spawn: Command injection on Windows when spawning batch files", "cross-spawn sous Windows — le lancement d’un fichier batch peut exécuter des commandes imprévues"],
  ["node-tar: Decompression/parse DoS via unlimited input", "tar — une archive peut épuiser les ressources du serveur lors de sa lecture ou de sa décompression"],
  ["Next.js: Unauthenticated Remote Code Execution on windows-hosted servers", "Next.js sous Windows sans Cache Components — exécution de code à distance possible sans authentification"],
  ["Next.js: Unauthenticated Remote Code Execution in Image Optimization API when SVG files are used", "Next.js sous Linux avec glibc — l’optimisation d’images SVG peut permettre l’exécution de code à distance sans authentification"],
]);

const riskNames = new Map([
  ["denial of service", "interruption de service possible"],
  ["remote code execution", "exécution de code à distance possible"],
  ["unauthenticated remote code execution", "exécution de code à distance possible sans authentification"],
  ["command injection", "injection de commandes possible"],
  ["sql injection", "injection SQL possible"],
  ["path traversal", "accès possible à des chemins hors du répertoire prévu"],
  ["authentication bypass", "contournement possible de l’authentification"],
  ["prototype pollution", "modification possible du prototype des objets JavaScript"],
]);

export function descriptiveTitle(value: unknown, ids: readonly string[]): string | undefined {
  if (typeof value !== "string") return;
  const text = value.replace(/\s+/gu, " ").trim();
  if (!text || text.length > 2000 || /^(?:vulnérabilité (?:connue|signalée)|security advisory|vulnerability)$/i.test(text)) return;
  const words = text.toUpperCase().split(/[\s,;:/|()[\]·]+/u).filter(word => /[\p{L}\p{N}]/u.test(word));
  if (!words.length || words.every(word => ids.some(id => id.toUpperCase() === word) || /^(?:CVE-\d{4}-\d+|GHSA-[\w-]+)$/i.test(word))) return;
  return text;
}

export function displayAdvisoryTitle(title: string, component?: string) {
  if (component === "websocket-driver" && title === "Message corruption and denial of service triggered by crafted client message") {
    title = `websocket-driver: ${title}`;
  }
  const reviewed = frenchTitles.get(title);
  if (reviewed) return reviewed;
  const risk = riskNames.get(title.toLowerCase());
  if (risk) return component ? `${component} — ${risk}` : risk[0].toUpperCase() + risk.slice(1);
  if (component) {
    // Translate only complete statements about this exact package. Preserve
    // qualifiers (platform, configuration, privileges) in all other summaries.
    const name = component.toLowerCase(), text = title.toLowerCase();
    for (const [source, french] of riskNames) {
      if ([`${source} in ${name}`, `${name}: ${source}`, `${name} is vulnerable to ${source}`].includes(text)) {
        return `${component} — ${french}`;
      }
    }
    if (!text.includes(name)) return `${component} — ${title}`;
  }
  return title;
}
