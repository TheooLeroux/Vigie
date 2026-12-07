import { mkdir, writeFile } from "node:fs/promises";
import { dependencyBundle } from "./vercel-dependency-bundle";

async function main() {
  const bundle = await dependencyBundle();
  await mkdir("generated", { recursive: true });
  await writeFile("generated/vercel-worker.b64", bundle);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
