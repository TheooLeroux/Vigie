import { mkdir, writeFile } from "node:fs/promises";
import { dependencyBundle } from "./vercel-dependency-bundle";

async function main() {
  const [bundle, pnpm] = await Promise.all([dependencyBundle(), dependencyBundle("pnpm")]);
  await mkdir("generated", { recursive: true });
  await Promise.all([writeFile("generated/vercel-worker.b64", bundle), writeFile("generated/vercel-pnpm-worker.b64", pnpm)]);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
