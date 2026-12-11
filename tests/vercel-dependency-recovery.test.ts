import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { compilerBranchAfterError, generatesPrismaClient, hasMultipleTypeFailures, jsxImportAt, needsTailwind3 } from "../scripts/vercel-dependency-diagnostic";
import { changedEntries, compareLocks } from "../scripts/vercel-dependency-lock";
import { affectedParents, priorityAlerts } from "../scripts/vercel-dependency-security";
import { compatibleVersions, type PackageVersion } from "../src/lib/updates/versions";
import { packageIdentity } from "../src/lib/updates/advisories";

const parse = createRequire(resolve("package.json"))("next/dist/compiled/babel/parser").parse;

test("L’essai sur les branches compatibles exige plusieurs fichiers TypeScript en échec", () => {
  const chart = "components/chart.tsx(119,7): error TS2339: Property 'payload' does not exist";
  assert.equal(hasMultipleTypeFailures(chart + "\n" + chart), false);
  assert.equal(hasMultipleTypeFailures(chart + "\ncomponents/calendar.tsx(45,5): error TS2353: Unknown property"), true);
  assert.equal(hasMultipleTypeFailures("Build failed"), false);
});

test("Une option tsconfig obsolète borne le nouvel essai à partir du compilateur en production", () => {
  const error = "tsconfig.json(3,15): error TS5107: Option 'target=ES5' is deprecated";
  assert.equal(compilerBranchAfterError(error, "6.0.3", "5.9.2"), "^5.9.2");
  assert.equal(compilerBranchAfterError(error, "6.0.3", "6.0.1"), undefined);
  assert.equal(compilerBranchAfterError(error.replace("5107","2345"), "6.0.3", "5.9.2"), undefined);
  assert.equal(compilerBranchAfterError(error, "6.0.3", undefined), undefined);
});

test("La comparaison TypeScript reproduit la génération Prisma déclarée dans le build", () => {
  for (const script of ["prisma generate && next build", "(prisma generate && next build) && node scripts/collect-installed-build-log.mjs"])
    assert.ok(generatesPrismaClient(script));
  for (const script of ["next build", "echo prisma generate && next build", "prisma generate --schema=custom && next build", undefined])
    assert.equal(generatesPrismaClient(script), false);
});

test("La reprise PostCSS exige le diagnostic de migration et une production Tailwind 3", () => {
  const error = "It looks like you're trying to use `tailwindcss` directly as a PostCSS plugin. Install `@tailwindcss/postcss`.";
  assert.ok(needsTailwind3(error, "4.3.5", "3.4.19"));
  assert.equal(needsTailwind3(error, "3.4.20", "3.4.19"), false);
  assert.equal(needsTailwind3(error, "4.3.5", "4.1.0"), false);
  assert.equal(needsTailwind3("Unknown PostCSS error", "4.3.5", "3.4.19"), false);
});

test("le diagnostic JSX désigne le composant importé dont la prop contient l’erreur", () => {
  const jsx =
    'import {Box} from "layout"; import {Widget as Chart} from "@scope/charts/widget";\nconst v = <Box><Chart label={value => new Date(value)} /></Box>;';
  assert.equal(jsxImportAt(jsx, 2, jsx.split("\n")[1].indexOf("new Date") + 1, parse), "@scope/charts");
  assert.equal(jsxImportAt(jsx, 2, 1, parse), undefined);
});
test("audit du verrou : gravité puis nombre de changements, intégrité comprise", () => {
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  assert.ok(compareLocks({ counts, changes: 40 }, { counts: { ...counts, high: 1 }, changes: 2 }) < 0);
  assert.ok(compareLocks({ counts, changes: 2 }, { counts, changes: 40 }) < 0);
  assert.equal(
    changedEntries(
      { "": {}, a: { version: "1", integrity: "abc" }, b: { version: "2" } },
      { "": {}, a: { version: "1", integrity: "def" }, c: { version: "3" } },
    ),
    3,
  );
});


test("la recherche traite une critique avant plusieurs élevées et ignore les alertes héritées", () => {
  const finding = (name: string, severity: string) => ({
    via: [{ dependency: name, severity, range: "<1.2.0" }], nodes: ["node_modules/" + name],
  });
  const alerts = priorityAlerts({
    first: finding("first", "high"), second: finding("second", "high"),
    medium: finding("medium", "moderate"), urgent: finding("urgent", "critical"),
    wrapper: { nodes: ["node_modules/wrapper"], via: ["urgent"] },
  });
  assert.deepEqual(alerts.map(a => a.name), ["urgent", "first", "second"]);
  const counts = { critical: 0, high: 12, moderate: 10, low: 100, info: 0 };
  assert.ok(compareLocks({ counts, changes: 100 }, { counts: { ...counts, critical: 1, high: 0, moderate: 0, low: 0 }, changes: 1 }) < 0);
});

test("l’exception suit le parent réel même si npm a remonté la dépendance à la racine", () => {
  const packages = {
    "": { dependencies: { parent: "2.0.0" } },
    "node_modules/parent": { version: "2.0.0", dependencies: { leaf: "1.0.0" } },
    "node_modules/leaf": { version: "1.0.0" },
    "node_modules/other": { version: "3.0.0", dependencies: { leaf: "^1.3.0" } },
    "node_modules/other/node_modules/leaf": { version: "1.3.2" },
  };
  assert.deepEqual(affectedParents(packages, {
    name: "leaf", severity: "critical", ranges: ["<1.2.0"], nodes: ["node_modules/leaf"],
  }), [{ scope: "parent@2.0.0", path: "node_modules/parent", version: "1.0.0" }]);
});

function catalog(head: string, releases: PackageVersion[], tag = head): typeof fetch {
  const entries = Object.fromEntries(releases.map((x) => [x.version, x]));
  return async (url) =>
    Response.json(
      String(url).endsWith("/latest")
        ? entries[head]
        : { name: "lib", "dist-tags": { latest: tag }, versions: entries },
    );
}
const manifest = { dependencies: { lib: "1.0.0" } };
test("une préversion déclenche une recherche stable soumise aux contrôles Node et OSV", async () => {
  const versions = [
    { version: "4.0.0-rc.3" },
    { version: "3.0.0", deprecated: "obsolete" },
    { version: "2.3.0", engines: { node: ">=28" } },
    { version: "2.2.0" },
    { version: "2.1.0" },
  ];
  const options = {
    recoverPrereleaseTag: true,
    screen: async (items: { name: string; version: string }[]) =>
      new Set(items.filter((x) => x.version !== "2.2.0").map(packageIdentity)),
  };
  const run = (api: typeof fetch) => compatibleVersions(manifest, "24.22.3", api, {}, {}, options);
  assert.equal((await run(catalog(versions[0].version, versions))).versions.lib, "2.1.0");
  await assert.rejects(run(catalog(versions[0].version, versions, "2.1.0")), /divergent/);
  await assert.rejects(run(catalog(versions[0].version, versions.slice(0, 1))), /Aucune version stable/);
});
test("la conservation ne permet que la version verrouillée et exige le filtrage de sécurité", async () => {
  const versions = [
    { version: "2.0.0" },
    { version: "1.0.1", deprecated: "eol" },
    { version: "1.0.0", deprecated: "eol" },
  ];
  const api = catalog("2.0.0", versions);
  const options = { lockedVersions: { lib: "1.0.0" }, retainLockedDeprecated: new Set(["lib"]) };
  const run = (screen?: (items: { name: string; version: string }[]) => Promise<Set<string>>) =>
    compatibleVersions(manifest, "24.22.3", api, {}, { lib: "<2" }, { ...options, screen });
  await assert.rejects(run(), /Aucun ensemble/);
  await assert.rejects(
    run(async () => new Set()),
    /Aucun ensemble/,
  );
  assert.equal((await run(async (xs) => new Set(xs.map(packageIdentity)))).versions.lib, "1.0.0");
});
