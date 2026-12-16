// Offline only. No upstream Git checkout, project credentials or network.
// Nothing leaves this process except bounded, structured diagnostics.
const {spawnSync,spawn}=require("node:child_process");
const {join}=require("node:path");
const fs=require("node:fs");

function diagnose(child) {
  const text=(String(child.stderr||"")+"\n"+String(child.stdout||"")).replace(/\x1b\[[0-9;]*m/g,"");
  const code=text.match(/\bTS\d{4,5}\b/)?.[0];
  const loc=text.match(/(?:^|\n)\s*(?:\.\/)?([\w@./()-]{1,160}\.[jt]sx?)(?:\(|:)(\d{1,6})[,:]/);
  const pkg=text.match(/(?:Cannot find (?:module|package)|Can't resolve|Could not resolve)\s+["']((?:@[\w.-]+\/)?[\w.-]+)["']/)?.[1];
  const flag=/Timeout .*waiting .*webServer|webServer.*timed out|Timed out waiting .*config.webServer/i.test(text)?"server":
    /Executable doesn't exist|missing dependencies to run browsers|browserType.launch:/i.test(text)?"browser":
    child.error?.code==="ETIMEDOUT"?"timeout":
    /No tests found|No test files found|no test specified/i.test(text)?"empty":
    code || /Type error:/.test(text)?"types":
    /not a git repository|fatal: .*HEAD|ambiguous argument .*HEAD/i.test(text)?"git":
    /command not found|[/:] (?:[\w.-]+): not found|spawn \S+ ENOENT/i.test(text)?"command":
    /heap out of memory|allocation failed|exit code 137/i.test(text)?"memory":
    /tailwindcss.{0,60}directly as a PostCSS plugin|@tailwindcss\/postcss/i.test(text)?"postcss":
    /next\/font|fonts\.googleapis\.com|Failed to fetch .{0,80} from Google Fonts/i.test(text)?"fonts":
    /binaries\.prisma\.sh/i.test(text)?"prismaEngine":
    /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|ENOTCACHED|network socket disconnected/i.test(text)?"network":
    /DATABASE_URL|missing.*env|environment variable|not configured|must be set|api key|missing required|is required|configuration must contain|missing.*(?:dataset|projectId)|NEXT_PUBLIC_/i.test(text)?"env":
    /(?:run|execute) .?prisma generate|@prisma\/client did not initialize|\.prisma\/client/i.test(text)?"prisma":
    /Cannot find (?:module|package)|Can't resolve|MODULE_NOT_FOUND|Could not resolve/i.test(text)?"module":
    /Error occurred prerendering|Failed to collect page data|Export encountered errors/i.test(text)?"prerender":
    /\[eslint\]|@typescript-eslint\//.test(text)?"lint":
    /ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED/i.test(text)?"esm":"exit";
  return {flag,code,pkg,...(loc&&{file:loc[1],line:Number(loc[2])})};
}

function staticHome(html) {
  const content=html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,"");
  return /<body\b[^>]*>[\s\S]*?<(main|h1|form|nav|header)\b/i.test(content) &&
    !!content.split(/<body\b[^>]*>/i)[1]?.replace(/<[^>]+>/g,"").trim();
}

function probe(cwd,env,versions) {
  if(versions.astro) {
    const html=fs.readFileSync(join(cwd,"dist/index.html"),"utf8");
    return staticHome(html)?{step:"staticPage"}:{step:"staticPage",flag:"unconfirmed"};
  }
  const step=versions.next?"nextPage":versions["react-scripts"]?"reactPage":null;
  if(!step)return;
  const child=spawnSync("node",["/behavior.cjs",step,"{}","--catalog"],{cwd,env,timeout:25000,stdio:"ignore"});
  const flags={1:"render",10:"redirect",11:"httpClient",12:"httpServer",13:"html",14:"startup",15:"scriptError",16:"emptyRoot"};
  if(child.error || child.status!==0) return {step,flag:flags[child.status]||"unconfirmed"};
  return {step};
}

function run(profile) {
  const cwd=fs.mkdtempSync("/tmp/vigie-");
  const read=p=>JSON.parse(fs.readFileSync(p,"utf8"));
  const app=read("/source/package.json"), plan=read("/prepared/package.json");
  const out=[],env={PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/tmp",CI:"true",HUSKY:"0",
    GIT_CONFIG_NOSYSTEM:"1",npm_config_offline:"true",NEXT_TELEMETRY_DISABLED:"1"};
  fs.cpSync("/source",cwd,{recursive:true});
  fs.cpSync("/prepared",cwd,{recursive:true,verbatimSymlinks:true,filter:file=>file!=="/prepared/.vigie-cli"});
  if(profile.pnpm)env.PATH="/prepared/.vigie-cli/.bin:"+env.PATH;
  for (const section of ["dependencies","devDependencies","optionalDependencies"]) {
    for(const n of Object.keys(app[section]||{})) app[section][n]=plan.dependencies[n];
  }
  if(!profile.pnpm) app.overrides=plan.overrides||{};
  fs.writeFileSync(join(cwd,"package.json"),JSON.stringify(app));
  const digest=file=>require("node:crypto").createHash("sha256").update(fs.readFileSync(join(cwd,file))).digest("hex");
  const inputs=()=>({manifest:digest("package.json"),lock:digest("package-lock.json")});
  const browser=profile.browser && !profile.pnpm ? inputs() : undefined;
  // Check real installed root packages, including the downgrade of Node types.
  for(const [name,version] of Object.entries(plan.dependencies)) {
    if(read(join(cwd,"node_modules",name,"package.json")).version!==version) throw Error("version");
  }
  const scripts=app.scripts||{};
  function invoke(step,bin,args) {
    const testing=step==="test";
    const child=spawnSync(bin,args,{cwd,env:testing?{...env,NODE_ENV:"test",...(profile.browser && {PLAYWRIGHT_BROWSERS_PATH:"/ms-playwright"})}:env,
      encoding:"utf8",timeout:testing && profile.browser?360000:180000,maxBuffer:6000000});
    const result={step};
    if(child.error||child.status!==0) Object.assign(result,diagnose(child));
    else if(testing && /No tests found|No test files found|\b0 passing|\btests 0\b/i.test(child.stdout+"\n"+child.stderr))
      result.flag="empty";
    else if(testing && profile.browser && !/\b[1-9]\d* passed\b/.test(child.stdout+"\n"+child.stderr))result.flag="unverified";
    out.push(result);
    return result;
  }
  const has=f=>fs.existsSync(join(cwd,f));
  const script=name=>invoke(name,"npm",["run",name]);
  if(profile.engine)env.PRISMA_SCHEMA_ENGINE_BINARY="/schema-engine";
  if(profile.generate)invoke("generate","node",["node_modules/prisma/build/index.js","generate"]);
  if (scripts.typecheck) script("typecheck");
  else if (scripts["type-check"]) script("type-check");
  else if(has("tsconfig.json") && has("node_modules/typescript/bin/tsc"))
    invoke("tsc","node",["node_modules/typescript/bin/tsc","--noEmit","--incremental","false","--pretty","false"]);
  if(profile.browser){
    if(browser && JSON.stringify(inputs())!==JSON.stringify(browser)) throw Error("inputs");
    invoke("test","sh",["-ec",profile.tests.map(name=>"npm run "+name).join(" && ")]);
    if(browser && JSON.stringify(inputs())!==JSON.stringify(browser)) throw Error("inputs");
  }
  else if(scripts.test && !/no test specified/i.test(scripts.test)) script("test");
  else out.push({step:"test",flag:"absent"});
  if(!scripts.build) out.push({step:"build",flag:"absent"});
  else {
    let server, turbo=false;
    try {
      if(profile.fonts) {
        const version=read(join(cwd,"node_modules/next/package.json")).version;
        turbo=!scripts.build.includes("--webpack") && (parseInt(version)>=16 || scripts.build.includes("--turbo"));
        env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES=turbo?"/fonts/turbo.cjs":"/fonts/sheets.cjs";
        if(turbo)server=spawn("node",["/review.cjs","--fonts"],{env,stdio:"ignore"});
      }
      const artifact=plan.dependencies.next?".next/BUILD_ID":plan.dependencies["react-scripts"]?"build/index.html":"dist/index.html";
      fs.rmSync(join(cwd,artifact),{force:true});
      const b=script("build");
      if(!b.flag && (!has(artifact) || !fs.statSync(join(cwd,artifact)).size)) b.flag="artifact";
      if(!b.flag && profile.fonts && !require("/review.cjs").verifiedFonts(cwd)) b.flag="fonts";
      if(!b.flag) {
        const page=probe(cwd,env,plan.dependencies);
        if(page)out.push(page);
      }
    } finally {server?.kill();}
  }
  if(browser && JSON.stringify(inputs())!==JSON.stringify(browser)) throw Error("inputs");
  return {node:process.versions.node,steps:out,browser};
}
module.exports={diagnose,staticHome};
if(require.main===module)console.log(JSON.stringify(run(JSON.parse(process.argv[2]))));
