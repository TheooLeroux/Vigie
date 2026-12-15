// Run only as a child of the offline trial. Project imports and test output
// never leave the disposable container. Only the exit code is interpreted.
const fs = require("node:fs");
const path = require("node:path");
const local = require("node:module").createRequire(path.join(process.cwd(),"package.json"));
const {spawn}=require("node:child_process");
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Other callers keep their boolean result. The catalog gets a bounded exit
// code, without the page, destination URL, stack trace or server output.
function pageFailure(code) { return process.argv[4]==="--catalog" ? code : false; }

async function nextPage() {
  if (!fs.existsSync(".next/BUILD_ID")) return;
  const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","39881"],{stdio:"ignore"});
  try {
    const origin="http://127.0.0.1:39881";
    let url=new URL("/",origin);
    for(let i=0;i<35 && server.exitCode===null;i++) {
      const response=await fetch(url,{redirect:"manual",signal:AbortSignal.timeout(6000)}).catch(()=>null);
      if (!response) {await wait(250); continue;}
      if (response.status>=300 && response.status<400 && response.headers.has("location")) {
        url=new URL(response.headers.get("location"),url);
        if (url.origin!==origin) return pageFailure(10);
        continue;
      }
      if (response.status>=500) return pageFailure(12);
      if (response.status>=400) return pageFailure(11);
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return pageFailure(13);
      const html=await response.text();
      return (/<body\b/i.test(html) && /<main\b|<h1\b|<form\b|<nav\b|<header\b/i.test(html)) || pageFailure(13);
    }
    return pageFailure(14);
  } finally {server.kill();}
}

function projectTS(file,raw) {
  const ts=local("typescript");
  const source=ts.createSourceFile(file,raw,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const items=[];
  function walk(n){items.push(n);ts.forEachChild(n,walk);}
  walk(source);
  return {ts,source,items};
}

function schemaCheck({file,line}) {
  // A project's TypeScript version may be CLI-only. Parse the field with Vigie's
  // standalone Babel parser, mounted read-only in the disposable container.
  const parser=require.main===module ? require("/parser.cjs") : require("@babel/parser");
  const raw=fs.readFileSync(file,"utf8");
  const {program}=parser.parse(raw,{sourceType:"module",plugins:["typescript","jsx"]});
  const fields=[];
  const constants=[];
  for (const statement of program.body) {
    const decl=statement.type==="ExportNamedDeclaration" ? statement.declaration : statement;
    if (decl?.type==="VariableDeclaration" && decl.kind==="const") constants.push(...decl.declarations);
  }
  function visit(n) {
    if (!n || typeof n.type!=="string") return;
    if (n.type==="CallExpression" && n.callee.type==="MemberExpression" && !n.callee.computed) {
      const options=n.arguments.at(-1);
      const key=options?.type==="ObjectExpression" && options.properties.length===1 && options.properties[0];
      if (key?.type==="ObjectProperty" && !key.computed && key.key.name==="error" &&
          key.key.loc.start.line===line) fields.push({call:n,options,fn:key.value});
    }
    for (const item of Object.values(n)) {
      if (Array.isArray(item)) item.forEach(visit);
      else visit(item);
    }
  }
  constants.forEach(visit);
  if (fields.length!==1) return;
  const [{call,options,fn}]=fields;
  if (fn.type!=="ArrowFunctionExpression" || fn.async || fn.params.length ||
      fn.body.type!=="ObjectExpression" || fn.body.properties.length!==1) return;
  const msg=fn.body.properties[0];
  if (msg.type!=="ObjectProperty" || msg.computed || msg.key.name!=="message" ||
      msg.value.type!=="StringLiteral") return;
  const method=call.callee.property.name;
  if (!["literal","enum","string"].includes(method)) return;
  let arg=call.arguments[0];
  if (arg.type==="Identifier") {
    const refs=constants.filter(d=>d.id.type==="Identifier" && d.id.name===arg.name);
    if (refs.length!==1 || !refs[0].init) return;
    arg=refs[0].init;
  }
  if (arg.type==="TSAsExpression") arg=arg.expression;
  const values=[];
  if (method==="string") {
    if (call.arguments.length!==1) return;
    values.push("exemple");
  } else {
    if (call.arguments.length!==2) return;
    for (const n of arg.type==="ArrayExpression"?arg.elements:[arg]) {
      if (n?.type==="StringLiteral" || method==="literal" && ["BooleanLiteral","NumericLiteral"].includes(n?.type))
        values.push(n.value);
      else return;
    }
  }
  if (!values.length) return;
  // Only the static arguments and literal error callback, never the component.
  const args=(method==="string" ? "" : raw.slice(arg.start,arg.end)+",")+raw.slice(options.start,options.end);
  const schema=Function("z","return z."+method+"("+args+")")(local("zod").z);
  if (!values.every(value=>{
    const checked=schema.safeParse(value);
    return checked.success && Object.is(checked.data,value);
  })) return false;
  const invalid=[null,undefined,true,false];
  if (method!=="string") invalid.push("__vigie_invalid__");
  return invalid.filter(value=>!values.includes(value)).every(value=>{
    const checked=schema.safeParse(value);
    return !checked.success && checked.error.issues[0]?.message===msg.value.value;
  });
}

// Render the compiled CRA entry point, with no live session, API or remote assets.
async function reactPage() {
  if (!fs.existsSync("build/index.html")) return;
  let library;
  try {library=local("jsdom");}
  catch {library=require("node:module").createRequire(local.resolve("jest-environment-jsdom"))("jsdom");}
  const {JSDOM,ResourceLoader,VirtualConsole}=library;
  let errors=0;
  const console=new VirtualConsole();
  console.on("jsdomError",e=>{if(e.type==="unhandled exception") errors++;});
  class Assets extends ResourceLoader {
    fetch(url) {
      const u=new URL(url);
      if (u.origin!=="http://localhost" || !/^\/static\/js\/[\w.-]+\.js$/.test(u.pathname)) return null;
      return Promise.resolve(fs.readFileSync(path.join("build",u.pathname)));
    }
  }
  const dom=new JSDOM(fs.readFileSync("build/index.html","utf8"),{
    url:"http://localhost/",resources:new Assets(),runScripts:"dangerously",pretendToBeVisual:true,virtualConsole:console,
    beforeParse(w) {
      Object.assign(w,{TextEncoder,TextDecoder,matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}})});
      w.addEventListener("error",()=>errors++);
    }
  });
  try {
    await wait(1800);
    const root=dom.window.document.getElementById("root");
    if (errors) return pageFailure(15);
    return (!!root?.querySelector("input,button,main,h1,form,a[href]") && !!root.textContent.trim()) || pageFailure(16);
  } finally {dom.window.close();}
}

// Compare the original list and its memoized initializer with synthetic data.
// This exercises the actual expressions, not the entire onboarding flow.
function listCheck({file,symbol}) {
  const current=projectTS(file,fs.readFileSync(file,"utf8"));
  const prior=projectTS(file,fs.readFileSync(path.join("/source",file),"utf8"));
  const get=({items,ts,source})=>items.find(n=>ts.isVariableDeclaration(n) && n.name.getText(source)===symbol)?.initializer;
  const old=get(prior), updated=get(current);
  const {ts}=current;
  if (!old || !updated || !ts.isArrayLiteralExpression(old) || !ts.isCallExpression(updated) ||
      updated.expression.getText(current.source)!=="useMemo") return;
  const deps=updated.arguments[1];
  if (!deps || !ts.isArrayLiteralExpression(deps) || !deps.elements.length) return;
  const names=deps.elements.map(n=>n.getText(current.source));
  if (!names.every(name=>/^data\.[a-zA-Z]\w{0,62}$/.test(name))) return;
  const data=Object.fromEntries(names.map(name=>[name.slice(5),"Alpha"]));
  const expr=(init,doc)=> {
    const js=ts.transpileModule("module.exports = "+init.getText(doc),{compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText;
    return Function("module","data","useMemo",js);
  };
  const initial=expr(old,prior.source), candidate=expr(updated,current.source);
  let priorDeps, cached;
  function memo(fn,inputs) {
    if (!priorDeps || inputs.some((v,i)=>!Object.is(v,priorDeps[i]))) cached=fn();
    priorDeps=inputs;
    return cached;
  }
  function evaluate(fn){const mod={};fn(mod,{...data},memo);return mod.exports;}
  let previous=evaluate(candidate);
  if (!Array.isArray(previous) || !previous.length || JSON.stringify(previous)!==JSON.stringify(evaluate(initial))) return false;
  for (const key of Object.keys(data)) {
    if (previous!==evaluate(candidate)) return false;
    data[key]="Beta";
    const next=evaluate(candidate);
    if (next===previous || JSON.stringify(next)!==JSON.stringify(evaluate(initial))) return false;
    previous=next;
  }
  return previous===evaluate(candidate);
}

async function main() {
  const fn=({nextPage,reactPage,schemaCheck,listCheck})[process.argv[2]];
  const ok=await fn(JSON.parse(process.argv[3]));
  process.exit(ok===true ? 0 : ok===false ? 1 : typeof ok==="number" && ok>=10 && ok<=16 ? ok : 2);
}
module.exports={schemaCheck};
if (require.main===module) main().catch(()=>process.exit(2));
