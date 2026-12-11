import test from "node:test";
import assert from "node:assert/strict";
import { originalPeerCandidates, compatibleVersions, previousConsumerLines, verifiedPeerConflicts, type PackageVersion } from "../src/lib/updates/versions";
import { npmPeerConflicts, PeerResolutionError, runCommand } from "../src/lib/updates/process";
import { dockerBaseAlternatives, dockerPackages, repairAlpineDockerfile, rewriteDockerfile, validatedDockerfileChange, versionOnlyDockerfile } from "../src/lib/updates/dockerfile";
import { prepareNodeSources } from "../src/lib/updates/node";
import { nodeTestEnvironment } from "../src/lib/updates/node-test-profile";
import { hostedTestEnvironment } from "../scripts/hosted-test-environment";

test("Les tests hébergés utilisent le runtime de test et aucun accès de production", () => {
  const clean = hostedTestEnvironment({ NODE_ENV: "production", PATH: "/bin", DATABASE_URL: "fixture", VERCEL_OIDC_TOKEN: "fixture" });
  assert.deepEqual(clean, { NODE_ENV: "test", CI: "true", PATH: "/bin" });
});

function registry(packages: Record<string, PackageVersion[]>) {
  const requests: string[] = [];
  const transport: typeof fetch = async input => {
    const path = new URL(String(input)).pathname.slice(1), all = !path.endsWith("/latest"), name = decodeURIComponent(all ? path : path.slice(0, -7));
    requests.push(name + (all ? "/all" : "/latest"));
    const versions = packages[name];
    assert.ok(versions, `Catalogue de test absent : ${name}`);
    return Response.json(all ? { versions: Object.fromEntries(versions.map(item => [item.version, item])) } : versions[0]);
  };
  return { transport, requests };
}

test("Un pair mixte accepte uniquement les alternatives numériques prouvées", async () => {
  const solve = (range: string, version: string) => compatibleVersions(
    { dependencies: { plugin: "1.0.0", tailwindcss: version } }, "24.22.2",
    registry({ plugin: [{ version: "1.0.0", peerDependencies: { tailwindcss: range } }], tailwindcss: [{ version }] }).transport,
  );
  assert.equal((await solve(">=3.0.0 || insiders", "3.4.17")).versions.tailwindcss, "3.4.17");
  for (const range of [">=4 || insiders", "insiders", ">=4 broken || insiders"])
    await assert.rejects(solve(range, "3.4.17"), /Aucun ensemble.*(?:plugin|tailwindcss)/);
});

test("Versions compatibles : un délai réseau est retenté sans accepter un catalogue absent", async () => {
  let requests = 0;
  const transport: typeof fetch = async () => {
    if (++requests === 1) throw new DOMException("timeout", "TimeoutError");
    return Response.json({ version: "2.0.0" });
  };
  assert.equal((await compatibleVersions({ dependencies: { library: "1.0.0" } }, "24.14.0", transport)).versions.library, "2.0.0");
  assert.equal(requests, 2);
  requests = 0;
  const unavailable: typeof fetch = async () => { requests++; throw new DOMException("timeout", "TimeoutError"); };
  await assert.rejects(compatibleVersions({ dependencies: { library: "1.0.0" } }, "24.14.0", unavailable), /library.*deux tentatives/);
  assert.equal(requests, 2);
});

test("Versions compatibles : TypeScript respecte le parseur récent sans bloquer les autres paquets", async () => {
  const { transport, requests } = registry({ typescript: [{ version: "7.0.2" }, { version: "6.0.4" }, { version: "5.9.3" }], parser: [{ version: "8.72.0", peerDependencies: { typescript: ">=4.8.4 <6.1.0" } }, { version: "8.45.0", peerDependencies: { typescript: "<6" } }], unrelated: [{ version: "3.0.0" }] });
  const source = { devDependencies: { typescript: "~5.9.3", parser: "^8.45.0", unrelated: "1.0.0" } };
  const result = await compatibleVersions(source, "24.14.0", transport);
  assert.deepEqual(result.manifest.devDependencies, { typescript: "6.0.4", parser: "8.72.0", unrelated: "3.0.0" });
  assert.ok(result.warnings.some(warning => warning.includes("typescript") && warning.includes("6.0.4")));
  assert.ok(!requests.includes("unrelated/all"));
  assert.equal(source.devDependencies.typescript, "~5.9.3");
});

test("Versions compatibles : React et son renderer sont choisis ensemble selon le framework", async () => {
  const { transport } = registry({ framework: [{ version: "3.0.0", peerDependencies: { react: "^18" } }], react: [{ version: "19.3.0" }, { version: "18.3.1" }], "react-dom": [{ version: "19.3.0", peerDependencies: { react: "^19.3.0" } }, { version: "18.3.1", peerDependencies: { react: "^18.3.1" } }] });
  const result = await compatibleVersions({ dependencies: { framework: "2.0.0", react: "^18.0.0", "react-dom": "^18.0.0" } }, "24.14.0", transport);
  assert.deepEqual(result.manifest.dependencies, { framework: "3.0.0", react: "18.3.1", "react-dom": "18.3.1" });
});

test("Résolution npm : pairs indirects structurés, confirmés au registre et recalcul coordonné", async () => {
  const diagnostic = 'npm error code ERESOLVE\nnpm error   peer react@"^16.13.1 || ^17.0.0 || ^18.0.0" from nested-view@1.5.0\nnpm error secret-fixture';
  const conflicts = npmPeerConflicts(diagnostic);
  assert.deepEqual(conflicts, [{ peer: "react", range: "^16.13.1 || ^17.0.0 || ^18.0.0", consumer: "nested-view", version: "1.5.0" }]);
  const { transport } = registry({ "nested-view": [{ version: "1.5.0", peerDependencies: { react: conflicts[0].range } }], react: [{ version: "19.0.0" }, { version: "18.3.1" }], "react-dom": [{ version: "19.0.0", peerDependencies: { react: "^19" } }, { version: "18.3.1", peerDependencies: { react: "^18" } }] });
  const verified = await verifiedPeerConflicts(conflicts, { react: "19.0.0" }, transport);
  assert.deepEqual(verified, conflicts);
  const result = await compatibleVersions({ dependencies: { react: "^18", "react-dom": "^18" } }, "24.14.0", transport, {}, { react: [verified[0].range, ">=18.3.1 <19"] });
  assert.deepEqual(result.versions, { react: "18.3.1", "react-dom": "18.3.1" });
  await assert.rejects(verifiedPeerConflicts([{ ...conflicts[0], range: "^17" }], { react: "19.0.0" }, transport), /ne confirme pas/);
  await assert.rejects(compatibleVersions({ dependencies: { react: "^19", "react-dom": "^19" } }, "24.14.0", transport, {}, { react: [verified[0].range] }), /Aucun ensemble/);
  assert.deepEqual(npmPeerConflicts(diagnostic.replace("ERESOLVE", "NETWORK")), []);
  assert.deepEqual(npmPeerConflicts('ERESOLVE\nnpm error peer react@"https://secret.invalid/token" from nested-view@1.5.0'), []);
  const args = ["-e", `process.stderr.write(${JSON.stringify(diagnostic)});process.exit(1)`];
  await assert.rejects(runCommand(process.execPath, args, { peerResolution: true }), error => error instanceof PeerResolutionError && error.conflicts.length === 1 && !error.message.includes("secret-fixture"));
  await assert.rejects(runCommand(process.execPath, args), error => !(error instanceof PeerResolutionError) && error instanceof Error && !error.message.includes("secret-fixture"));
});

test("Un conflit transitif peut réessayer la branche du consommateur direct confirmé au registre", async () => {
  const peer = { consumer: "editor", version: "4.0.5", peer: "react", range: ">=18 <20" };
  const registryData = registry({ editor: [{ version: "4.0.5", peerDependencies: { react: ">=18 <20" } }] });
  const recover = (edges: typeof peer[], lock: string) => previousConsumerLines(edges, { editor: "4.0.5" }, { editor: lock }, registryData.transport);
  assert.deepEqual({ ...await recover([peer], "2.2.3") }, { editor: "^2.2.3" });
  assert.deepEqual({ ...await recover([{ ...peer, range: "^17" }, { ...peer, consumer: "indirect" }], "2.2.3") }, {});
  assert.deepEqual({ ...await recover([peer], "4.0.0") }, {});
  const middle = registry({ editor: [{ version:"4.0.5", peerDependencies:{react:peer.range} }, {version:"3.1.0"}] });
  assert.deepEqual({...await previousConsumerLines([peer],{editor:"4.0.5"},{editor:"2.2.3"},middle.transport)}, {editor:"<4.0.0"});
});
test("Versions compatibles : les pairs peuvent monter ensemble et les versions ne sont pas rétrogradées", async () => {
  const { transport } = registry({ first: [{ version: "2.0.0", peerDependencies: { second: "^2" } }], second: [{ version: "2.0.0", peerDependencies: { first: "^2" } }] });
  assert.deepEqual((await compatibleVersions({ dependencies: { first: "1.0.0", second: "1.0.0" } }, "24.14.0", transport)).versions, { first: "2.0.0", second: "2.0.0" });
  const impossible = registry({ first: [{ version: "2.0.0", peerDependencies: { second: "^1" } }], second: [{ version: "2.0.0" }, { version: "1.0.0" }] });
  await assert.rejects(compatibleVersions({ dependencies: { first: "1.0.0", second: "2.0.0" } }, "24.14.0", impossible.transport), /Aucun ensemble/);
});

test("Versions compatibles : moteur Node, préversions, dépréciations et dist-tag respectés", async () => {
  const { transport } = registry({ tool: [{ version: "3.0.0", engines: { node: ">=26" } }, { version: "4.0.0" }, { version: "3.1.0-beta.1" }, { version: "2.9.0", deprecated: "unsafe" }, { version: "2.8.0", engines: { node: ">=22" } }, { version: "2.0.0" }] });
  assert.equal((await compatibleVersions({ dependencies: { tool: "2.0.0" } }, "24.14.0", transport)).versions.tool, "2.8.0");
});

test("Versions compatibles : un repli après tests sélectionne le dernier correctif sans bloquer les autres paquets", async () => {
  const { transport } = registry({ library: [{ version: "2.0.0" }, { version: "1.9.3" }, { version: "1.5.0" }], other: [{ version: "3.0.0" }] });
  const result = await compatibleVersions({ dependencies: { library: "^1.5.0", other: "1.0.0" } }, "24.14.0", transport, {}, { library: "^1.5.0" });
  assert.deepEqual(result.versions, { library: "1.9.3", other: "3.0.0" });
  await assert.rejects(prepareNodeSources("unused", ["docs"], [], "24.14.0", transport, ["docs"]), /Dockerfile est absent/);
});

test("Versions compatibles : les types Node restent alignés sur le runtime LTS retenu", async () => {
  const { transport } = registry({ "@types/node": [{ version: "26.0.0" }, { version: "24.19.2" }, { version: "22.0.0" }] });
  const result = await compatibleVersions({ devDependencies: { "@types/node": "^22.0.0" } }, "24.14.0", transport);
  assert.equal(result.manifest.devDependencies["@types/node"], "24.19.2");
});

test("Un build hébergé conserve uniquement les types de développement verrouillés et contrôlés", async () => {
  const name = "@types/node", runtime = "22.14.0", locked = "24.1.0";
  const { transport } = registry({ [name]: [{ version: "26.0.0" }, { version: "24.2.0" }, { version: locked }, { version: "22.0.0" }] });
  const limits = { migrateNode: false, lockedVersions: { [name]: locked }, screen: async () => new Set([JSON.stringify([name, locked])]) };
  const manifest = { devDependencies: { [name]: "^24.0.0" } };
  assert.equal((await compatibleVersions(manifest, runtime, transport, {}, {}, limits)).versions[name], locked);
  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    await assert.rejects(compatibleVersions({ ...manifest, [section]: manifest.devDependencies }, runtime, transport, {}, {}, limits));
  }
  const direct = { dependencies: manifest.devDependencies };
  assert.equal((await compatibleVersions(direct, runtime, transport, {}, {}, { ...limits, verifiedNodeTypesTarball: true })).versions[name], locked);
  await assert.rejects(compatibleVersions(direct, runtime, transport, {}, {}, { ...limits, verifiedNodeTypesTarball: true, screen: async () => new Set() }));
  await assert.rejects(compatibleVersions(manifest, runtime, transport, {}, {}, { ...limits, screen: async () => new Set() }));
});

test("Versions compatibles : les noms ne peuvent pas devenir des contraintes héritées du prototype", async () => {
  const { transport } = registry({ constructor: [{ version: "2.0.0" }] });
  const result = await compatibleVersions({ dependencies: { constructor: "1.0.0" } }, "24.14.0", transport);
  assert.equal(result.versions.constructor, "2.0.0");
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "version"), false);
});

test("Dockerfile : toutes les étapes Node et la dépendance runtime sont actualisées sans modifier les instructions", () => {
  const original = "FROM node:20-slim AS builder\nRUN npm install --no-audit --no-fund\nFROM node:20-slim AS runner\nRUN npm install --no-save express@4.21.2\nCOPY --from=builder /app/build ./build\nEXPOSE 8080\nCMD [\"node\",\"server.js\"]\n";
  assert.deepEqual(dockerPackages(original), { express: "4.21.2" });
  assert.deepEqual(dockerPackages(original + "RUN npm install --no-save express@5.0.0\nRUN npm install --no-save express@4.21.2\n"), { express: "5.0.0" });
  const candidate = rewriteDockerfile(original, "24.14.0", { express: "5.2.0" });
  assert.equal(candidate.match(/node:24\.14\.0-slim/g)?.length, 2);
  assert.ok(candidate.includes("express@5.2.0"));
  assert.ok(versionOnlyDockerfile(original, candidate));
  assert.ok(!versionOnlyDockerfile(original, candidate + "RUN echo unexpected\n"));
  assert.ok(!versionOnlyDockerfile(original, candidate.replace("-slim", "-alpine")));
  assert.throws(() => rewriteDockerfile("FROM attacker/node:20\n", "24.14.0", {}), /officielles/);
  assert.throws(() => rewriteDockerfile("# syntax=attacker/frontend\nFROM node:20\n", "24.14.0", {}), /validation dédiée/);
  assert.throws(() => rewriteDockerfile("FROM node:20\nRUN npm install express@latest\n", "24.14.0", {}), /version explicite/);
  assert.throws(() => rewriteDockerfile("FROM node:20\nRUN --mount=type=ssh npm ci\n", "24.14.0", {}), /validation dédiée/);
  assert.equal(rewriteDockerfile("FROM node:20\nRUN npm install\n", "24.14.0", {}), "FROM node:24.14.0\nRUN npm install\n");
});

test("Docker : alternatives Debian officielles, étapes coordonnées et instructions protégées", () => {
  const original = "FROM node:22-bookworm AS builder\nWORKDIR /app\nFROM node:22-slim\nRUN npm install --no-save express@4.21.2\n";
  const candidates = dockerBaseAlternatives(original, "24.14.0");
  assert.equal(candidates.length, 2);
  assert.ok(candidates[0].includes("node:24.14.0-trixie AS builder"));
  assert.ok(candidates[0].includes("node:24.14.0-trixie-slim"));
  assert.ok(candidates[0].includes("express@4.21.2"));
  assert.ok(versionOnlyDockerfile(original, candidates[0]));
  assert.ok(!versionOnlyDockerfile(original, candidates[0].replace("-trixie-slim", "-trixie")));
  assert.ok(!versionOnlyDockerfile(original, candidates[0] + "RUN echo changed\n"));
  assert.deepEqual(dockerBaseAlternatives("FROM node:22-alpine\n", "24.14.0"), []);
  assert.throws(() => rewriteDockerfile("FROM node:22-alpine\n", "24.14.0", {}, "trixie"), /Alpine/);
  const portable = 'FROM node:22-slim AS builder\nRUN npm ci\nFROM node:22-slim\nENV NODE_ENV=production\nCOPY --from=builder /app/build ./build\nCMD ["node","server.js"]\n';
  const alpine = dockerBaseAlternatives(portable, "24.14.0").at(-1)!;
  assert.equal(alpine.match(/node:24\.14\.0-alpine/g)?.length, 2);
  assert.ok(versionOnlyDockerfile(portable, alpine));
  for (const extra of ["RUN apt-get update\n", "RUN ldd --version\n", "SHELL [\"bash\",\"-c\"]\n", "ENV LD_PRELOAD=/lib/library.so\n"]) {
    assert.equal(dockerBaseAlternatives(portable + extra, "24.14.0").length, 2);
    assert.ok(!versionOnlyDockerfile(portable + extra, alpine + extra));
  }
  assert.ok(!versionOnlyDockerfile(portable, alpine + "RUN npm run changed\n"));
});

test("Profil de test Node : valeurs explicites et indépendantes du nom et des dépendances du site", () => {
  const manifest = { name: "catalogue", vigie: { testEnv: { SEARCH_URL: "http://127.0.0.1:9", FIXTURE_TOKEN: "local-fixture" } } };
  assert.deepEqual(nodeTestEnvironment(manifest), manifest.vigie.testEnv);
  assert.deepEqual(nodeTestEnvironment({}), {});
  for (const testEnv of [{ PATH: "/tmp" }, { NODE_OPTIONS: "--import=./test.js" }, { NPM_CONFIG_IGNORE_SCRIPTS: "true" }, { PORT: 8080 }]) {
    assert.throws(() => nodeTestEnvironment({ vigie: { testEnv } }), /vigie.testEnv/);
  }
});
test("Docker Alpine : correction bornée au dernier stage et réutilisable lors d’un nouveau correctif", () => {
  const base = "FROM node:26.13.0-alpine AS build\r\nFROM node:26.13.0-alpine AS runner\r\nUSER node\r\n";
  const finding = { id: "CVE-2026-4738", aliases: [], package: "zlib", version: "1.3.2-r1", severity: "moderate" as const, packageManager: "apk" as const, fixedVersions: ["1.4-r0"] };
  const repair = { base, findings: [finding] };
  const patched = repairAlpineDockerfile(repair)!;
  assert.equal(patched, base.replace("AS runner\r\n", "AS runner\r\n# Vigie: correctifs de sécurité Alpine\r\nRUN apk add --no-cache --upgrade 'zlib>=1.4-r0'\r\n"));
  assert.equal(validatedDockerfileChange(base, patched), false);
  assert.equal(validatedDockerfileChange(base, patched, repair), true);
  assert.equal(validatedDockerfileChange(base, patched + "RUN echo unexpected\r\n", repair), false);
  assert.equal(validatedDockerfileChange(base.replace("USER node", "USER 1000"), patched, repair), false);
  assert.equal(repairAlpineDockerfile({ base: patched, findings: [finding] }), null);
  const next = { base: patched, findings: [{ ...finding, fixedVersions: ["1.4-r2"] }, { ...finding, fixedVersions: ["1.4-r10"] }] };
  assert.equal(repairAlpineDockerfile(next), patched.replace("1.4-r0", "1.4-r10"));
  for (const rejected of [
    { ...finding, packageManager: undefined },
    { ...finding, package: "zlib' && curl evil" },
    { ...finding, fixedVersions: ["1.4-r0", "1.5-r0"] },
    { ...finding, fixedVersions: ["1.4-r0' && curl evil"] },
  ]) assert.equal(repairAlpineDockerfile({ base, findings: [rejected] }), null);
  assert.equal(repairAlpineDockerfile({ ...repair, base: base.replace(/-alpine/g, "-bookworm") }), null);
  assert.equal(repairAlpineDockerfile({ ...repair, base: base.replace("node:26.13.0-alpine AS runner", "build AS runner") }), null);
});

test("Les pairs de reprise doivent correspondre au verrou et à la contrainte du registre", () => {
  const entry = {version:"3.1.0", peerDependencies:{react:">=18 <20", renderer:"^18", types:"^19", other:"^18", declared:"^18"}, peerDependenciesMeta:{other:{optional:true}}};
  const originals = Object.fromEntries(["react","renderer","types","other","declared"].map(n=>["node_modules/"+n,{version:"18.3.1"}]));
  const {hints,direct} = originalPeerCandidates(entry, originals, {renderer:"19.2.0"},{declared:"^18"});
  assert.deepEqual({...hints},{react:"18.3.1"});
  assert.deepEqual({...direct},{renderer:"18.3.1"});
});
