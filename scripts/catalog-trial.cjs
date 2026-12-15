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
  const flag=child.error?.code==="ETIMEDOUT"?"timeout":
    /No tests found|No test files found|no test specified/i.test(text)?"empty":
    /next\/font|fonts\.googleapis\.com|Failed to fetch .{0,80} from Google Fonts/i.test(text)?"fonts":
    /ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed|ENOTCACHED|network socket disconnected/i.test(text)?"network":
    /DATABASE_URL|missing.*env|environment variable|not configured|must be set|api key|missing required|is required/i.test(text)?"env":
    /prisma generate|@prisma\/client did not initialize|\.prisma\/client/i.test(text)?"prisma":
    /Cannot find (?:module|package)|Can't resolve|MODULE_NOT_FOUND|Could not resolve/i.test(text)?"module":
    code || /Type error:/.test(text)?"types":
    /\[eslint\]|@typescript-eslint\//.test(text)?"lint":
    /ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED/i.test(text)?"esm":"exit";
  return {flag,code,pkg,...(loc&&{file:loc[1],line:Number(loc[2])})};
}

function run(profile) {
  const cwd=fs.mkdtempSync("/tmp/vigie-");
  const read=p=>JSON.parse(fs.readFileSync(p,"utf8"));
  const app=read("/source/package.json"), plan=read("/prepared/package.json");
  const out=[],env={PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/tmp",CI:"true",HUSKY:"0",
    GIT_CONFIG_NOSYSTEM:"1",npm_config_offline:"true",NEXT_TELEMETRY_DISABLED:"1"};
  fs.cpSync("/source",cwd,{recursive:true});
  fs.cpSync("/prepared",cwd,{recursive:true,verbatimSymlinks:true});
  for (const section of ["dependencies","devDependencies","optionalDependencies"]) {
    for(const n of Object.keys(app[section]||{})) app[section][n]=plan.dependencies[n];
  }
  if(plan.overrides) app.overrides=plan.overrides;
  fs.writeFileSync(join(cwd,"package.json"),JSON.stringify(app));
  // Check real installed root packages, including the downgrade of Node types.
  for(const [name,version] of Object.entries(plan.dependencies)) {
    if(read(join(cwd,"node_modules",name,"package.json")).version!==version) throw Error("version");
  }
  const scripts=app.scripts||{};
  function invoke(step,bin,args) {
    const child=spawnSync(bin,args,{cwd,env,encoding:"utf8",timeout:180000,maxBuffer:6000000});
    const result={step};
    if(child.error||child.status!==0) Object.assign(result,diagnose(child));
    else if(step==="test" && /No tests found|No test files found|0 passing|\btests 0\b/i.test(child.stdout+"\n"+child.stderr))
      result.flag="empty";
    out.push(result);
    return result;
  }
  const has=f=>fs.existsSync(join(cwd,f));
  const script=name=>invoke(name,"npm",["run",name]);
  if (scripts.typecheck) script("typecheck");
  else if (scripts["type-check"]) script("type-check");
  else if(has("tsconfig.json") && has("node_modules/typescript/bin/tsc"))
    invoke("tsc","node",["node_modules/typescript/bin/tsc","--noEmit","--incremental","false","--pretty","false"]);
  if(scripts.test && !/no test specified/i.test(scripts.test)) script("test");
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
    } finally {server?.kill();}
  }
  return {node:process.versions.node,steps:out};
}
module.exports={diagnose};
if(require.main===module)console.log(JSON.stringify(run(JSON.parse(process.argv[2]))));
