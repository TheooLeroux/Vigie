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

function unusedEdit(program: ReturnType<typeof tree>, source: string, line: number, grouped: boolean) {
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
    const candidates = specs.filter(s => s.local.loc?.start.line === line &&
      /^[a-zA-Z_$][\w$]{0,63}$/.test(s.local.name) && s.local.name !== "React" && !used.has(s.local.name));
    // A group is tested only if the container reproduces the ESLint warning for every symbol.
    if (grouped && candidates.length && candidates.length <= 8 && specs.length > 1 &&
        (candidates.length > 1 || specs[0].type === "ImportDefaultSpecifier") &&
        !/\/[*/]/.test(source.slice(decl.start!,decl.end!))) {
      const remaining = specs.filter(s => !candidates.includes(s));
      const named = remaining.filter(s => s.type === "ImportSpecifier");
      const plain = remaining.filter(s => s.type !== "ImportSpecifier");
      const original = (s:Node) => source.slice(s.start!,s.end!);
      const parts = plain.map(original);
      if (named.length) parts.push("{ "+named.map(original).join(", ")+" }");
      const replacement = parts.length ? "import "+(decl.importKind === "type" ? "type " : "")+
        parts.join(", ")+" from "+original(decl.source)+";" : "";
      edits.push({start:decl.start!,end:decl.end!,replacement,symbol:candidates.map(s=>s.local.name).join(", "),callLine:line,editLine:line});
      continue;
    }
    for (const [i,s] of specs.entries()) {
      const symbol = s.local.name;
      if (!candidates.includes(s)) continue;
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

// Only propose local const edits in a statement list. The original warning
// must still be reproduced for each binding in the disposable container.
function variableEdit(program: ReturnType<typeof tree>, source: string, line: number) {
  const occurrences = new Map<string, Set<number>>();
  const statements = [];
  for (const n of nodes(program)) {
    if (n.type === "Identifier" || n.type === "JSXIdentifier") {
      // Babel represents a shorthand property as two nodes at the same offset.
      const offsets = occurrences.get(n.name) ?? new Set<number>();
      offsets.add(n.start!);
      occurrences.set(n.name, offsets);
    }
    if (n.type === "Program" || n.type === "BlockStatement") {
      for (const s of n.body) {
        if (s.type === "VariableDeclaration" && s.kind === "const" && s.declarations.length === 1 &&
            s.declarations[0].id.loc!.start.line <= line && s.declarations[0].id.loc!.end.line >= line) statements.push(s);
      }
    }
  }
  if (statements.length !== 1) return;
  const statement = statements[0];
  const {id,init} = statement.declarations[0];
  const start = statement.start!, end = statement.end!;
  if (!init || /\/[*/]/.test(source.slice(start,end))) return;
  const candidate = (n:Node) => n.type === "Identifier" && n.loc?.start.line === line &&
    /^[a-zA-Z_$][\w$]{0,63}$/.test(n.name) && n.name !== "React" && occurrences.get(n.name)?.size === 1;
  const trial = (symbol:string, variable:NonNullable<SourceCorrection["variable"]>, replacement:string,
    from = start, to = end) => ({start:from,end:to,replacement,symbol,variable,callLine:line,editLine:line});
  if (id.type === "Identifier" && candidate(id)) {
    if (["StringLiteral","NumericLiteral","BooleanLiteral","NullLiteral","BigIntLiteral",
         "ArrowFunctionExpression","FunctionExpression"].includes(init.type))
      return trial(id.name,"constant","");
    if (init.type === "CallExpression" || init.type === "AwaitExpression" || init.type === "NewExpression")
      return trial(id.name,"call","void ("+source.slice(init.start!,init.end!)+");");
  }
  if (id.type === "ArrayPattern" && id.elements.every(n => !n || n.type === "Identifier")) {
    const targets = id.elements.filter(n => n && candidate(n));
    if (targets.length !== 1 || targets[0]?.type !== "Identifier") return;
    const target = targets[0];
    // An elision must still advance the iterator, including for the last element.
    const comma = /^\s*,/.test(source.slice(target.end!,id.end!)) ? "" : ",";
    return trial(target.name,"array",comma,target.start!,target.end!);
  }
  if (id.type === "ObjectPattern" && id.properties.length > 1) {
    const names = [];
    const retained = [];
    for (const p of id.properties) {
      if (p.type !== "ObjectProperty" || p.computed || p.value.type !== "Identifier") return;
      if (candidate(p.value)) names.push(p.value.name);
      else retained.push(source.slice(p.start!,p.end!));
    }
    if (names.length && names.length <= 8 && retained.length)
      return trial(names.join(", "),"object",retained.join(", "),id.properties[0].start!,id.properties.at(-1)!.end!);
  }
}

export function explainUnmatched(diagnostic: Diagnostic, source: string) {
  if (source.length > 256000 || source.includes("\uFFFD")) return "Taille ou encodage du fichier à vérifier.";
  const {file,line,rule} = diagnostic;
  try {
    const program = tree(source,file);
    if (rule === "zod4") return "La forme du schéma ou la version admissible de Zod reste à vérifier.";
    for (const n of nodes(program)) {
      if (!n.loc || n.loc.start.line > line || n.loc.end.line < line) continue;
      if (n.type === "ImportDeclaration")
        return "Import à examiner. La ligne ne permet pas de retirer un nom sans ambiguïté. Vérifier les références JSX et les types.";
      if (n.type === "VariableDeclarator" && n.id.loc?.start.line === line)
        return "ESLint vise une déclaration de variable. Vérifier ses usages et les effets de son initialisation avant de la retirer.";
      if (n.type === "TSInterfaceDeclaration" || n.type === "TSTypeAliasDeclaration")
        return "Déclaration TypeScript à vérifier. Examiner les références au type avant de le retirer.";
    }
    return "Aucun import ou variable admissible à cette ligne. Vérifier le diagnostic ESLint sur la révision active.";
  } catch { return "Le fichier ne peut pas être analysé comme source TypeScript."; }
}

export function correctedSource(diagnostic: Diagnostic, source: string, grouped = false) {
  if (source.length > 256000 || source.includes("\uFFFD")) return;
  try {
    const program = tree(source,diagnostic.file);
    const edit = diagnostic.rule === "zod4" ? zodEdit(program,diagnostic.line) : unusedEdit(program,source,diagnostic.line,grouped);
    const local = !edit && grouped && diagnostic.rule === "unused-import" ? variableEdit(program,source,diagnostic.line) : undefined;
    const selected = edit ?? local;
    if (!selected) return;
    const {start,end,replacement,symbol,callLine,editLine} = selected;
    const content = source.slice(0,start) + replacement + source.slice(end);
    tree(content,diagnostic.file);
    return {content,symbol,callLine,editLine,variable:local?.variable};
  } catch { return; }
}

export type LintIssue = {file:string;line:number;rule:string;name?:string;
  suggestion?:{start:number;end:number;deps:string[]}};

// A fresh array or function in a dependency list would rerun the effect
// on every render. Limit edits to declarations in the same statement list.
function scopedDependency(program:ReturnType<typeof tree>, source:string, effect:Node, callback:Node,
  name:string, withDeps:string) {
  if (callback.type!=="ArrowFunctionExpression" && callback.type!=="FunctionExpression") return;
  for (const block of nodes(program)) {
    if (block.type!=="BlockStatement") continue;
    const statement=block.body.find(s=>s.type==="ExpressionStatement" && s.expression===effect);
    if (!statement) continue;
    for (const decl of block.body) {
      const variable=decl.type==="VariableDeclaration" && decl.kind==="const" && decl.declarations.length===1
        ? decl.declarations[0] : undefined;
      const init=variable?.id.type==="Identifier" && variable.id.name===name ? variable.init :
        decl.type==="FunctionDeclaration" && decl.id?.name===name ? decl : undefined;
      if (!init || !["ArrowFunctionExpression","FunctionExpression","FunctionDeclaration","ArrayExpression"].includes(init.type)) continue;
      const start=decl.start!, end=decl.end!, before=start<statement.start!;
      const value=source.slice(start,end);
      if (/eslint-|@ts-|\/\*/.test(value) || decl.leadingComments?.some(c=>/eslint-|@ts-/.test(c.value))) return;
      const shared=[...nodes(block)].some(n=>(n.type==="Identifier" || n.type==="JSXIdentifier") && n.name===name &&
        (n.start!<start || n.start!>=end) && (n.start!<callback.start! || n.start!>=callback.end!));
      const isArray=init.type==="ArrayExpression";
      if (isArray && [...nodes(init)].some(n=>/CallExpression|NewExpression|SpreadElement|Assignment|UpdateExpression|Await/.test(n.type))) return;
      if (!shared && callback.body.type==="BlockStatement" && !callback.body.directives.length) {
        const pos=callback.body.start!+1;
        const insert="\n"+value+(value.endsWith(";")?"":";")+"\n";
        const content=before ? source.slice(0,start)+source.slice(end,pos)+insert+source.slice(pos)
          : source.slice(0,pos)+insert+source.slice(pos,start)+source.slice(end);
        return {content,mode:"inside" as const};
      }
      if (isArray && !before) return;
      const mode=isArray ? "useMemo" as const : "useCallback" as const;
      const react=program.body.find((n):n is ImportDeclaration=>n.type==="ImportDeclaration" &&
        n.source.value==="react" && n.importKind!=="type");
      if (!react || react.end!>Math.min(start,statement.start!)) return;
      const already=react.specifiers.find(s=>s.type==="ImportSpecifier" && s.importKind!=="type" &&
        s.imported.type==="Identifier" && s.imported.name===mode);
      if (!already && [...nodes(program)].some(n=>n.type==="Identifier" && n.name===mode)) return;
      const helper=already?.local.name ?? mode;
      const initText=source.slice(init.start!,init.end!);
      const prefix=init===decl ? "const "+name+" = " : source.slice(start,init.start!);
      const replacement=prefix+helper+"("+(isArray?"() => ":"")+initText+", []);";
      // The dependency array is inside the effect. All subsequent offsets
      // shift by exactly its length difference.
      const delta=withDeps.length-source.length;
      let content=before ? withDeps.slice(0,start)+replacement+withDeps.slice(end)
        : withDeps.slice(0,statement.start!)+replacement+"\n"+withDeps.slice(statement.start!,start+delta)+withDeps.slice(end+delta);
      if (!already) {
        const first=react.specifiers.find(s=>s.type==="ImportSpecifier");
        if (first) content=content.slice(0,first.start!)+mode+", "+content.slice(first.start!);
        else content=content.slice(0,react.end!)+"\nimport { "+mode+" } from 'react';\n"+content.slice(react.end!);
      }
      return {content,mode};
    }
  }
}

// Independently check the exact range against the source before applying
// an ESLint suggestion. No deletion, executable expression or suppression.
export function hookEdit(source:string, issue:LintIssue) {
  const fix=issue.suggestion;
  if (!fix || issue.rule!=="react-hooks/exhaustive-deps" || source.length>256000 ||
      fix.deps.length>15 || new Set(fix.deps).size!==fix.deps.length ||
      !fix.deps.every(d=>/^[a-zA-Z_$][\w$]{0,62}(?:\.[a-zA-Z_$][\w$]{0,62}){0,3}$/.test(d))) return;
  try {
    const program=tree(source,issue.file);
    for (const n of nodes(program)) {
      if (n.type!=="CallExpression" || n.arguments.length!==2) continue;
      const hook=source.slice(n.callee.start!,n.callee.end!);
      if (!/^(React\.)?use(Effect|LayoutEffect|Memo|Callback)$/.test(hook)) continue;
      const [fn,arr]=n.arguments;
      if ((fn.type!=="ArrowFunctionExpression" && fn.type!=="FunctionExpression") ||
          arr.type!=="ArrayExpression" || arr.start!==fix.start || arr.end!==fix.end ||
          arr.loc?.start.line!==issue.line || /\/[*/]/.test(source.slice(arr.start,arr.end))) continue;
      const old=arr.elements.map(e=>e ? source.slice(e.start!,e.end!) : "");
      if (old.some(dep=>!fix.deps.includes(dep))) continue;
      const added=fix.deps.filter(dep=>!old.includes(dep));
      if (!added.length || added.length>6) continue;
      const refs=new Set<string>();
      for (const part of nodes(fn)) {
        if (part.type==="Identifier" || part.type==="MemberExpression")
          refs.add(source.slice(part.start!,part.end!));
      }
      if (!added.every(dep=>refs.has(dep))) continue;
      const withDeps=source.slice(0,fix.start)+"["+fix.deps.join(", ")+"]"+source.slice(fix.end);
      const scoped=added.length===1 && /Effect$/.test(hook)
        ? scopedDependency(program,source,n,fn,added[0],withDeps) : undefined;
      const content=scoped?.content ?? withDeps;
      tree(content,issue.file);
      return {content,symbol:added.join(", "),hook,...(scoped && {mode:scoped.mode})};
    }
  } catch { /* Leave uncertain forms for manual review. */ }
}

// An optional second pass is restricted to warnings reproduced by the CI build.
// Work backwards so earlier diagnostic line numbers still refer to the same source.
export async function additionalEdits(root:string, files:string[], trial:CorrectionTrial, issues:LintIssue[], prior?:Map<string,string>) {
  const sources = new Map(prior);
  const edits: NonNullable<SourceCorrection["additional"]> = [];
  const groups = new Map<string,LintIssue[]>();
  for (const issue of issues) {
    const candidate=issue.name && issue.rule==="@typescript-eslint/no-unused-vars" ||
      issue.suggestion && issue.rule==="react-hooks/exhaustive-deps";
    if (!candidate || !files.includes(issue.file) ||
      !/^src\/(?:[\w@()-][\w.@()-]*\/){0,14}[\w@()-][\w.@()-]*\.tsx?$/.test(issue.file) ||
      issue.file.endsWith(".d.ts") || issue.file.split("/").includes("node_modules")) continue;
    const key = issue.file+":"+issue.line;
    groups.set(key,[...groups.get(key) ?? [],issue]);
  }
  for (const group of [...groups.values()].sort((a,b)=>b[0].line-a[0].line).slice(0,12)) {
    const {file,line} = group[0];
    const path = join(root,file);
    if ((await stat(path)).size>256000) continue;
    const source = sources.get(file) ?? (file===trial.description.file ? trial.content : await readFile(path,"utf8"));
    const hook = group.length===1 && hookEdit(source,group[0]);
    if (hook) {
      sources.set(file,hook.content);
      edits.push({file,line,symbol:hook.symbol,hook:hook.hook,...(hook.mode && {mode:hook.mode})});
      continue;
    }
    const edit = correctedSource({file,line,rule:"unused-import"},source,true);
    if (!edit || !edit.symbol.split(", ").every(name=>group.some(w=>w.name===name))) continue;
    sources.set(file,edit.content);
    edits.push({file,line,symbol:edit.symbol});
  }
  return {sources,edits};
}

export type CorrectionTrial = { description: SourceCorrection; content: string; changes: string[]; callLine: number };

export async function planCorrection(diagnostic: Diagnostic, commit: string, root: string, files: string[],
  lock: string, manifest: string, node: string, catalog = packageCatalog, screen = safeVersions): Promise<CorrectionTrial | undefined> {
  if (!files.includes(diagnostic.file) || !/^[a-f0-9]{40}$/.test(commit) ||
      diagnostic.file.split("/").some(part => !/^[\w@()-][\w.@()-]*$/.test(part))) return;
  const path = join(root,diagnostic.file);
  if ((await stat(path)).size > 256000) return;
  const edit = correctedSource(diagnostic, await readFile(path,"utf8"), true);
  if (!edit) return;
  const description: SourceCorrection = {...diagnostic, line:edit.editLine, commit, symbol:edit.symbol, status:"incomplete"};
  if (edit.variable) description.variable = edit.variable;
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
