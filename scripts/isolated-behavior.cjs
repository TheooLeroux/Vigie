// Run only as a child of the offline trial. Project imports and test output
// never leave the disposable container. Only the exit code is interpreted.
const fs = require("node:fs");
const path = require("node:path");
const local = require("node:module").createRequire(path.join(process.cwd(),"package.json"));
const {spawn}=require("node:child_process");
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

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
        if (url.origin!==origin) return false;
        continue;
      }
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return false;
      const html=await response.text();
      return /<body\b/i.test(html) && /<main\b|<h1\b|<form\b|<nav\b|<header\b/i.test(html);
    }
    return false;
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
  const {ts,source,items}=projectTS(file,fs.readFileSync(file,"utf8"));
  const key=items.find(n=>ts.isPropertyAssignment(n) && n.name.getText(source)==="error" &&
    source.getLineAndCharacterOfPosition(n.name.getStart(source)).line+1===line);
  const call=key?.parent?.parent;
  if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return;
  const method=call.expression.name.text;
  let arg=call.arguments[0];
  let literal;
  if (ts.isIdentifier(arg)) {
    const declarations=items.filter(n=>ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) &&
      n.name.text===arg.text && n.initializer && (n.parent.flags & ts.NodeFlags.Const));
    if (declarations.length!==1) return;
    literal=declarations[0].initializer;
    arg=literal;
  }
  if (ts.isAsExpression(arg)) arg=arg.expression;
  const msg=items.find(n=>ts.isPropertyAssignment(n) && n.name.getText(source)==="message" &&
    n.getStart(source)>key.getStart(source) && n.end<=key.end && ts.isStringLiteral(n.initializer));
  if (!msg || !["literal","enum"].includes(method)) return;
  const values=ts.isArrayLiteralExpression(arg)?[...arg.elements]:[arg];
  if (!values.length || !values.every(n=>ts.isStringLiteral(n))) return;
  const definition=(literal ? "const "+call.arguments[0].getText(source)+"="+literal.getText(source)+";\n" : "")+
    "module.exports = z."+call.getText(source).slice(call.expression.name.getStart(source)-call.getStart(source));
  const js=ts.transpileModule(definition,
    {compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText;
  const output={};
  Function("module","z",js)(output,local("zod").z);
  const schema=output.exports;
  if (!values.every(v=>schema.safeParse(v.text).success)) return false;
  return [null,undefined,"__vigie_invalid__"].every(value=>{
    const checked=schema.safeParse(value);
    return !checked.success && checked.error.issues[0]?.message===msg.initializer.text;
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
    return !errors && !!root?.querySelector("input,button,main,h1,form,a[href]") && !!root.textContent.trim();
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
  process.exit(ok===true ? 0 : ok===false ? 1 : 2);
}
if (require.main===module) main().catch(()=>process.exit(2));
