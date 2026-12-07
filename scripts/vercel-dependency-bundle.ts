import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { build } from "esbuild";

export async function dependencyBundle() {
  const { outputFiles } = await build({ entryPoints: [join(__dirname, "vercel-dependency-install.ts")],
    bundle: true, minify: true, platform: "node", format: "cjs", target: "node22", write: false });
  const encoded = gzipSync(outputFiles[0].contents).toString("base64");
  if (encoded.length > 60_000) throw new Error("Le programme dépasse la taille autorisée pour le build Vercel.");
  return encoded;
}
