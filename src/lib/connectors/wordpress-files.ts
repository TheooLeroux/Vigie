import { posix } from "node:path";
import { createHash } from "node:crypto";
import type { SiteInventory, WordPressComponent } from "../types";
import type { cpanelReadClient } from "./cpanel-read";
import { catalogUpdate, unknownUpdate } from "./wordpress-catalog";
import { wordPressUpdateOrigin } from "../wordpress-component-policy";
export function readHeader(source: string, label: string): string | null {
  const field = label.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&");
  return (
    source
      .slice(0, 8192)
      .match(new RegExp("^(?:[ \\t]*<\\?(?:php)?)?[ \\t/*#@]*" + field + ":[ \\t]*([^\\r\\n]*)", "im"))?.[1]
      ?.replace(/[ \t]*(?:\*\/|\?>).*$/, "")
      .replace(/<[^>]*>/g, "")
      .trim()
      .slice(0, 500) || null
  );
}
export function componentFromHeader(
  source: string,
  file: string,
  kind: "plugin" | "theme",
  mustUse = false,
  fallbackName = mustUse ? file : null,
): WordPressComponent | null {
  const name = readHeader(source, kind === "plugin" ? "Plugin Name" : "Theme Name") ?? fallbackName;
  if (!name) return null;
  return {
    file,
    slug: file.includes("/") ? file.split("/")[0] : file.replace(/\.php$/, ""),
    name,
    version: readHeader(source, "Version"),
    active: mustUse ? true : null,
    mustUse,
    autoUpdate: null,
    requiresPhp: readHeader(source, "Requires PHP"),
    requiresWordPress: readHeader(source, "Requires at least"),
    template: kind === "theme" ? readHeader(source, "Template") : null,
    updateOrigin: wordPressUpdateOrigin(readHeader(source, "Update URI"), file.includes("/") ? file.split("/")[0] : file.replace(/\.php$/, ""), kind),
    ...unknownUpdate(),
  };
}
// A custom component can legitimately omit its version. Preserve that fact
// and fingerprint only the public metadata file, never the whole site.
export async function collectMissingMetadata(client: Pick<ReturnType<typeof cpanelReadClient>, "read" | "list">, root: string, snapshot: SiteInventory) {
  const directories = new Map<string, Awaited<ReturnType<typeof client.list>>>();
  let remaining = 20;
  for (const kind of ["plugins", "themes"] as const) {
    for (const item of snapshot[kind]) {
      if (item.version || remaining <= 0) continue;
      const path = item.file;
      if (kind === "themes" ? !/^[\w-][\w.-]*\/style\.css$/.test(path) :
          !/^(?:[\w-][\w.-]*\/)?[\w-][\w.-]*\.php$/.test(path)) continue;
      const file = posix.basename(path);
      if (file === "wp-config.php" || file === "vigie-observer.php") continue;
      const base = posix.join(root, "wp-content", kind === "plugins" && item.mustUse ? "mu-plugins" : kind);
      const dir = posix.join(base, posix.dirname(path));
      remaining--;
      try {
        if (dir !== base && !directories.has(dir)) {
          if (!directories.has(base)) directories.set(base, await client.list(base));
          if (!directories.get(base)?.some(f => f.file === posix.basename(dir) && f.type === "dir")) continue;
        }
        if (!directories.has(dir)) directories.set(dir, await client.list(dir));
        if (!directories.get(dir)?.some(f => f.file === file && f.type === "file" && f.size > 0 && f.size <= 1_000_000)) continue;
        const content = await client.read(dir, file);
        if (!content || Buffer.byteLength(content) > 1_000_000) continue;
        const version = readHeader(content, "Version");
        if (version && /^[0-9][\w.+-]{0,79}$/.test(version)) item.version = version;
        item.metadataSha256 = createHash("sha256").update(content).digest("hex");
      } catch { /* Leave the component visibly unidentified if cPanel is unavailable. */ }
    }
  }
}
export async function collectWordPressFiles(
  client: ReturnType<typeof cpanelReadClient>,
  root: string,
  catalogTransport: typeof fetch | null = fetch,
): Promise<SiteInventory> {
  const now = new Date().toISOString();
  const result: SiteInventory = {
    source: "cpanel-files",
    observedAt: now,
    lastAttemptAt: now,
    error: null,
    wordpress: null,
    php: null,
    site: null,
    configuration: null,
    database: null,
    plugins: [],
    themes: [],
    warnings: catalogTransport ? [
      "L’activité des extensions et thèmes ainsi que le PHP web nécessitent le connecteur WordPress.",
    ] : [],
  };
  const source = await client.read(
    posix.join(root, "wp-includes"),
    "version.php",
  );
  const version = source.match(
    /\$wp_version\s*=\s*['"]([0-9][0-9A-Za-z.+_-]{0,40})['"]/,
  )?.[1];
  if (version)
    result.wordpress = {
      version,
      ...(catalogTransport ? await catalogUpdate("core", version, version, catalogTransport) : unknownUpdate()),
    };
  else
    result.warnings.push("La version WordPress n’a pas pu être interprétée.");
  async function plugins(folder: "plugins" | "mu-plugins") {
    const dir = posix.join(root, "wp-content", folder);
    let entries;
    try {
      entries = await client.list(dir);
    } catch {
      if (folder === "plugins")
        result.warnings.push(
          "Le répertoire des extensions n’a pas pu être lu.",
        );
      return;
    }
    for (const entry of entries.slice(0, 200)) {
      if (entry.file.startsWith(".") || entry.file === "index.php" && (folder === "plugins" || entry.size <= 30) ||
        (!catalogTransport && folder === "mu-plugins" && entry.file === "vigie-observer.php")) continue;
      try {
        const files =
          entry.type === "dir" && folder === "plugins"
            ? (await client.list(posix.join(dir, entry.file)))
                .filter((f) => f.type === "file" && f.file.endsWith(".php"))
                .sort(
                  (a, b) =>
                    Number(b.file === entry.file + ".php") -
                    Number(a.file === entry.file + ".php"),
                )
            : [entry];
        if (files.length > 40)
          result.warnings.push(
            `Analyse limitée à 40 fichiers pour ${entry.file}.`,
          );
        let found = false;
        for (const file of files.slice(0, 40)) {
          if (file.type !== "file" || !file.file.endsWith(".php")) continue;
          if (file.size > 1_000_000) {
            result.warnings.push(
              `En-tête non lu : ${entry.file}/${file.file} (fichier volumineux).`,
            );
            continue;
          }
          const path = entry.type === "dir" ? posix.join(dir, entry.file) : dir;
          const text = await client.read(path, file.file),
            key =
              entry.type === "dir" ? `${entry.file}/${file.file}` : file.file;
          const component = componentFromHeader(
            text,
            key,
            "plugin",
            folder === "mu-plugins",
          );
          if (!component) continue;
          found = true;
          if (
            catalogTransport && !component.mustUse &&
            component.updateOrigin !== "external"
          )
            Object.assign(
              component,
              await catalogUpdate(
                "plugin",
                component.slug,
                component.version,
                catalogTransport,
              ),
            );
          result.plugins.push(component);
        }
        if (!found && entry.type === "dir" && folder === "plugins")
          result.warnings.push(
            `Aucun en-tête d’extension identifiable dans ${entry.file}.`,
          );
      } catch {
        result.warnings.push(
          `Extension non entièrement lisible : ${entry.file}.`,
        );
      }
    }
    if (entries.length > 200)
      result.warnings.push(
        "Inventaire des extensions partiel : plus de 200 entrées.",
      );
  }
  await plugins("plugins");
  await plugins("mu-plugins");
  const dir = posix.join(root, "wp-content/themes");
  try {
    const entries = (await client.list(dir)).filter(f => f.type === "dir" && !f.file.startsWith("."));
    if (entries.length > 100) result.warnings.push("Inventaire des thèmes partiel : plus de 100 entrées.");
    for (const entry of entries.slice(0, 100)) {
      try {
        const text = await client.read(
            posix.join(dir, entry.file),
            "style.css",
          ),
          theme = componentFromHeader(text, entry.file + "/style.css", "theme", false, catalogTransport ? null : entry.file);
        if (theme) {
          if (catalogTransport && !theme.template && theme.updateOrigin !== "external")
            Object.assign(
              theme,
              await catalogUpdate(
                "theme",
                theme.slug,
                theme.version,
                catalogTransport,
              ),
            );
          result.themes.push(theme);
        } else {
          result.warnings.push("En-tête du thème non identifié : " + entry.file + ".");
        }
      } catch {
        result.warnings.push(`Thème non lisible : ${entry.file}.`);
      }
    }
  } catch {
    result.warnings.push("Le répertoire des thèmes n’a pas pu être lu.");
  }
  return result;
}
