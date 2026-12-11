import { createRequire } from "node:module";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { major, valid } from "semver";

type Ast = { type: string; start: number; end: number; [key: string]: any };
type Parse = (code: string, options: object) => { program: Ast };
export function jsxImportAt(code: string, line: number, column: number, parse: Parse) {
  const lines = code.split("\n");
  if (line < 1 || line > lines.length || column < 1 || column > lines[line - 1].length + 1) return;
  const offset = lines.slice(0, line - 1).reduce((n, s) => n + s.length + 1, 0) + column - 1;
  const tree = parse(code, { sourceType: "unambiguous", plugins: ["typescript", "jsx"] }).program;
  const bindings = new Map<string, string>();
  for (const node of tree.body)
    if (node.type === "ImportDeclaration") {
      const name = node.source.value.match(/^((?:@[\w.-]+\/)?[\w.-]+)(?:\/|$)/)?.[1];
      if (name && !name.startsWith(".")) for (const spec of node.specifiers) bindings.set(spec.local.name, name);
    }
  function visit(node: Ast): string | undefined {
    if (!node || typeof node.start !== "number" || offset < node.start || offset >= node.end) return;
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child?.type && typeof child === "object") {
          const found = visit(child);
          if (found) return found;
        }
      }
    }
    if (node.type === "JSXOpeningElement") {
      let tag = node.name;
      while (tag?.type === "JSXMemberExpression") tag = tag.object;
      return bindings.get(tag?.name);
    }
  }
  return visit(tree);
}

export function buildSuspect(output: string, versions: Record<string, string>, locked: Record<string, string>) {
  const log = output.replace(/\u001b\[[0-9;]*m/g, "");
  const errors = [
    ...log.matchAll(
      /^\s*(?:\.\/)?([\w./()@ -]+\.tsx?)\((\d+),(\d+)\): error TS\d+:|^\s*(?:\.\/)?([\w./()@ -]+\.tsx?):(\d+):(\d+)\s*\r?\n\s*Type error:/gm,
    ),
  ];
  if (!errors.length) return;
  try {
    const names = new Set<string>();
    const parse: Parse = createRequire(resolve("package.json"))("next/dist/compiled/babel/parser").parse;
    for (const item of errors) {
      const file = realpathSync(item[1] || item[4]);
      const rel = relative(realpathSync("."), file);
      if (isAbsolute(rel) || rel.startsWith("..") || rel.split(/[\\/]/).includes("node_modules")) return;
      const name = jsxImportAt(
        readFileSync(file, "utf8"),
        Number(item[2] || item[5]),
        Number(item[3] || item[6]),
        parse,
      );
      if (!name || !Object.hasOwn(versions, name) || versions[name] === locked[name]) return;
      names.add(name);
    }
    if (names.size === 1) return [...names][0];
  } catch {
    /* Missing parser or unsupported source: keep the original build error. */
  }
}
export function generatesPrismaClient(build: unknown) {
  return typeof build === "string" && /^\s*\(*\s*prisma\s+generate\s*&&/.test(build);
}

export function compilerBranchAfterError(output: string, candidate?: string, locked?: string) {
  if (locked && candidate && valid(locked) && valid(candidate) && major(candidate) > major(locked) &&
      /(?:^|\n)\s*(?:[\w./-]*tsconfig[\w.-]*\.json\(\d+,\d+\):\s*)?error TS510[127]:/m.test(output)) return "^" + locked;
}

export function hasMultipleTypeFailures(output: string) {
  const files = new Set(Array.from(output.matchAll(/^\s*(?:\.\/)?([\w./()@ -]+\.tsx?)\(\d+,\d+\): error TS\d+:/gm), m => m[1].trim()));
  return files.size > 1;
}

export function needsTailwind3(output: string, candidate: string | undefined, locked: string | undefined) {
  return /^3\.\d+\.\d+$/.test(locked ?? "") && /^4\.\d+\.\d+$/.test(candidate ?? "") &&
    output.includes("trying to use `tailwindcss` directly as a PostCSS plugin") &&
    output.includes("@tailwindcss/postcss");
}
