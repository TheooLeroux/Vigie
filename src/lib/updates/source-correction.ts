import { parse } from "@babel/parser";
import type { Node, ObjectProperty, ImportDeclaration } from "@babel/types";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { valid, satisfies } from "semver";
import { packageCatalog } from "./versions";
import { safeVersions } from "./advisories";
import type { SourceCorrection } from "./types";

export type Diagnostic = Pick<SourceCorrection, "file" | "line" | "rule">;

// Only the normalized diagnostics produced by dependency-build-error are eligible.
export function correctionDiagnostic(reason: string): Diagnostic | undefined {
  const match = /^Mise à jour bloquée\. ([\w@()/-][\w.@()/-]{0,155}\.tsx?), ligne ([1-9]\d{0,5})(.*)$/.exec(reason);
  if (!match || match[0] !== reason) return;
  const [,file,line,detail] = match;
  const parts = file.split("/");
  if (parts.length > 17 || parts.some(p => !/^[\w@()-][\w.@()-]*$/.test(p) || p === "node_modules") ||
      file.endsWith(".d.ts")) return;
  if (detail === " (TS2769). Zod 4 refuse l’option errorMap. Adaptez le schéma du formulaire.")
    return {file,line:Number(line),rule:"zod4"};
  if (detail === ". Corrigez la règle ESLint @typescript-eslint/no-unused-vars pour que la compilation CI réussisse.")
    return {file,line:Number(line),rule:"unused-import"};
}

function tree(source: string, file: string) {
  return parse(source, { sourceType:"module", plugins:file.endsWith(".tsx") ? ["typescript","jsx"] : ["typescript"] }).program;
}

function* nodes(root: Node, skipScopes = false) {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    if (skipScopes && /Function|Method|Class|BlockStatement/.test(current.type)) continue;
    yield current;
    for (const value of Object.values(current)) {
      for (const v of Array.isArray(value) ? value : [value]) {
        if (v && typeof v === "object" && typeof v.type === "string") stack.push(v);
      }
    }
  }
}

function simpleMessage(property: ObjectProperty) {
  const fn = property.value;
  if (fn.type !== "ArrowFunctionExpression" || fn.async || fn.params.length || fn.body.type !== "ObjectExpression" ||
      fn.body.properties.length !== 1) return false;
  const message = fn.body.properties[0];
  return message.type === "ObjectProperty" && !message.computed && message.key.type === "Identifier" &&
    message.key.name === "message" && message.value.type === "StringLiteral";
}

function zodEdit(program: ReturnType<typeof tree>, line: number) {
  const imports = program.body.filter((n): n is ImportDeclaration => n.type === "ImportDeclaration" &&
    n.source.value === "zod" && n.importKind !== "type");
  const names = new Set(imports.flatMap(n => n.specifiers.filter(s => s.type === "ImportNamespaceSpecifier" ||
    s.type === "ImportSpecifier" && s.importKind !== "type" && s.imported.type === "Identifier" && s.imported.name === "z")
    .map(s => s.local.name)));
  const edits = [];
  // Only inspect top-level schemas. Never rename an arbitrary key or a callback using Zod 3's context.
  for (const statement of program.body) {
    const decl = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue;
    for (const n of nodes(decl,true)) {
      if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression" || n.callee.computed ||
          n.callee.object.type !== "Identifier" || !names.has(n.callee.object.name) ||
          n.callee.property.type !== "Identifier" || !["enum","literal","nativeEnum","string"].includes(n.callee.property.name)) continue;
      const options = n.arguments.at(-1);
      if (options?.type !== "ObjectExpression" || options.properties.length !== 1) continue;
      const p = options.properties[0];
      if (p.type !== "ObjectProperty" || p.computed || p.key.type !== "Identifier" || p.key.name !== "errorMap" ||
          !simpleMessage(p) || ![p.key.loc?.start.line,n.loc?.start.line,options.loc?.start.line].includes(line)) continue;
      edits.push({start:p.key.start!, end:p.key.end!, replacement:"error", symbol:"errorMap",
        callLine:n.loc!.start.line, editLine:p.key.loc!.start.line});
    }
  }
  return edits.length === 1 ? edits[0] : undefined;
}

function unusedEdit(program: ReturnType<typeof tree>, source: string, line: number) {
  const edits = [];
  const used = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") continue;
    for (const n of nodes(statement)) {
      if (n.type === "Identifier" || n.type === "JSXIdentifier") used.add(n.name);
    }
  }
  for (const decl of program.body) {
    if (decl.type !== "ImportDeclaration" || decl.attributes?.length || decl.assertions?.length) continue;
    const specs = decl.specifiers;
    for (const [i,s] of specs.entries()) {
      const symbol = s.local.name;
      if (s.local.loc?.start.line !== line || !/^[a-zA-Z_$][\w$]{0,63}$/.test(symbol) || symbol === "React") continue;
      // Count type references, JSX names and shorthand properties too. False negatives are preferable to deleting a use.
      if (used.has(symbol)) continue;
      let start = s.start!, end = s.end!;
      const adjacent = specs[i + 1]?.type === s.type ? specs[i+1] : undefined;
      if (specs.length === 1) {
        start = decl.start!;
        end = decl.end!;
      } else if (adjacent && /^\s*,\s*$/.test(source.slice(end,adjacent.start!))) {
        end = adjacent.start!;
      } else if (i && specs[i-1].type === s.type && /^\s*,\s*$/.test(source.slice(specs[i-1].end!,start))) {
        start = specs[i-1].end!;
      } else if (s.type === "ImportDefaultSpecifier" && /^\s*,\s*/.test(source.slice(end))) {
        end += /^\s*,\s*/.exec(source.slice(end))![0].length;
      } else continue;
      if (/\/[*/]/.test(source.slice(start,end))) continue;
      edits.push({start,end,replacement:"",symbol,callLine:line,editLine:line});
    }
  }
  return edits.length === 1 ? edits[0] : undefined;
}

export function correctedSource(diagnostic: Diagnostic, source: string) {
  if (source.length > 256000 || source.includes("\uFFFD")) return;
  try {
    const program = tree(source,diagnostic.file);
    const edit = diagnostic.rule === "zod4" ? zodEdit(program,diagnostic.line) : unusedEdit(program,source,diagnostic.line);
    if (!edit) return;
    const content = source.slice(0,edit.start) + edit.replacement + source.slice(edit.end);
    tree(content,diagnostic.file);
    return {content,symbol:edit.symbol,callLine:edit.callLine,editLine:edit.editLine};
  } catch { return; }
}

export type CorrectionTrial = { description: SourceCorrection; content: string; changes: string[]; callLine: number };

export async function planCorrection(diagnostic: Diagnostic, commit: string, root: string, files: string[],
  lock: string, manifest: string, node: string, catalog = packageCatalog, screen = safeVersions): Promise<CorrectionTrial | undefined> {
  if (!files.includes(diagnostic.file) || !/^[a-f0-9]{40}$/.test(commit) ||
      diagnostic.file.split("/").some(part => !/^[\w@()-][\w.@()-]*$/.test(part))) return;
  const path = join(root,diagnostic.file);
  if ((await stat(path)).size > 256000) return;
  const edit = correctedSource(diagnostic, await readFile(path,"utf8"));
  if (!edit) return;
  const description: SourceCorrection = {...diagnostic, line:edit.editLine, commit, symbol:edit.symbol, status:"incomplete"};
  const changes: string[] = [];
  if (diagnostic.rule === "zod4") {
    const pkg = JSON.parse(manifest);
    const current = JSON.parse(lock).packages?.["node_modules/zod"]?.version;
    if (!valid(current) || !current.startsWith("3.") || !pkg.dependencies?.zod || pkg.devDependencies?.zod ||
        !satisfies(current,pkg.dependencies.zod)) return;
    const choices = (await catalog("zod")).filter(p => p.version.startsWith("4.") &&
      (!p.engines?.node || satisfies(node,p.engines.node))).slice(0,6);
    if (!choices.length) return;
    const [next] = await screen("zod",choices);
    if (!next) return;
    description.zod = {before:current,after:next.version};
    changes.push("zod · "+current+" → "+next.version);
  }
  // The text stays in the disposable working directory. Only description is saved with the assessment.
  return {description, changes, content:edit.content, callLine:edit.callLine};
}
