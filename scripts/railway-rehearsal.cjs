// Loaded only for recognized pnpm recipes in an isolated Docker namespace.
const {spawn,spawnSync}=require("node:child_process");
const {existsSync,readFileSync,cpSync}=require("node:fs");
const {join}=require("node:path");

function testReason(output) {
  const clean=output.replace(/\x1b\[[0-9;]*m/g,"");
  if (/no tests (?:found|to run|matching|were found)|no test files|\b0 tests? (?:found|executed)/i.test(clean)) return "no-tests";
  if (/42P01|42703|(?:relation|column) .{1,160} does not exist/i.test(clean)) return "schema";
  if (/23505|23503|violates (?:foreign key|unique) constraint/i.test(clean)) return "constraint";
  if (/EADDRINUSE/.test(clean)) return "port";
  if (/E_(?:INVALID|MISSING)_ENV|EnvValidationException|Invalid environment variables/i.test(clean)) return "environment";
  if (/AssertionError|assertion failed|expected .{0,180} to (?:be|equal|deep)|\b[1-9]\d* failed\b/i.test(clean)) return "assertion";
  if (/timeout of |timed out|test timeout/i.test(clean)) return "timeout";
}

function selectDatabase(env,database) {
  const pg="postgresql://trial:trial@127.0.0.1:5432/"+database;
  Object.assign(env,{DATABASE_URL:pg,DATABASE_PRIVATE_URL:pg,DB_DATABASE:database,DB_NAME:database,
    PG_DB_NAME:database,PGDATABASE:database});
}

function configure(env,recipe) {
  Object.assign(env,{PORT:"3389",HOST:"127.0.0.1",NO_UPDATE_NOTIFIER:"1",
    PATH:"/rail-tools/bin/node_modules/.bin:"+env.PATH,
    npm_config_manage_package_manager_versions:"false",npm_config_offline:"true"});
  if (recipe!=="adonis") return;
  const url="http://127.0.0.1:3389";
  selectDatabase(env,"trial_checks");
  Object.assign(env,{NODE_ENV:"test",TZ:"UTC",LOG_LEVEL:"error",APP_NAME:"Trial",
    APP_KEY:require("node:crypto").randomBytes(32).toString("hex"),APP_URL:url,API_URL:url,
    FRONTEND_URL:url,CLIENT_URL:url,BACKEND_URL:url,SESSION_DRIVER:"memory",
    DB_CONNECTION:"pg",DB_HOST:env.HOST,DB_PORT:"5432",
    DB_USER:"trial",DB_PASSWORD:"trial",DB_SSL:"false",
    PG_HOST:env.HOST,PG_PORT:"5432",PG_USER:"trial",PG_PASSWORD:"trial",
    PGHOST:env.HOST,PGPORT:"5432",PGUSER:"trial",PGPASSWORD:"trial",
    RESEND_API_KEY:"re_trial",MAIL_FROM:"trial@example.invalid",MAIL_FROM_ADDRESS:"trial@example.invalid",
    MAIL_FROM_NAME:"Trial",SMTP_HOST:env.HOST,SMTP_PORT:"2525",SMTP_USERNAME:"trial",SMTP_PASSWORD:"trial"});
}

// Read the response only on the container loopback. Never follow redirects.
// For a static service the exact compiled HTML must be served.
function probe() {
  const fs=require("node:fs");
  (async()=>{
    for (let i=0;i<80;i++) {
      try {
        const r=await fetch("http://127.0.0.1:3389/",{redirect:"manual",signal:AbortSignal.timeout(1000)});
        if (process.argv[1]==="static" && (r.status!==200 ||
            !fs.readFileSync("dist/index.html").equals(Buffer.from(await r.arrayBuffer())))) process.exit(1);
        console.log(r.status);
        return;
      } catch { await new Promise(resolve=>setTimeout(resolve,250)); }
    }
    process.exit(1);
  })().catch(()=>process.exit(1));
}

// Use the service's installed pg client, inside the disconnected sandbox.
// The digest only compares migration ledgers within this one exercise.
async function ledger() {
  const db=new (require("pg").Client)({connectionString:process.env.DATABASE_URL});
  await db.connect();
  try {
    const {rows}=await db.query("SELECT to_jsonb(m)::text AS entry FROM public.adonis_schema m ORDER BY 1");
    if (!rows.length) throw Error();
    console.log(require("node:crypto").createHash("sha256").update(JSON.stringify(rows)).digest("hex"));
  } finally { await db.end(); }
}

function start(recipe,cwd,env,invoke,passed) {
  const api=recipe==="adonis";
  const dir=api?join(cwd,"build"):cwd;
  const fail=(step,reason)=>{throw Object.assign(new Error("Railway"),{step,reason});};
  env.NODE_ENV="production";
  if (api) {
    if (!existsSync(join(dir,"bin/server.js")) || !existsSync(join(dir,"package.json"))) fail("production-deps","missing");
    if (!existsSync(join(dir,"pnpm-lock.yaml"))) fail("production-deps","lock");
    cpSync("/rail-tools/store","/tmp/pnpm-store",{recursive:true});
    invoke("production-deps","pnpm",["install","--prod","--offline","--frozen-lockfile",
      "--config.manage-package-manager-versions=false","--store-dir=/tmp/pnpm-store"],dir);
    passed.push("production-deps");
    invoke("migration","node",["ace","migration:run","--force"],dir);
    passed.push("migration");
  } else if (!existsSync(join(dir,"dist/index.html")) || !readFileSync(join(dir,"dist/index.html")).length ||
      !existsSync(join(dir,"node_modules/.bin/serve"))) fail("http","missing");
  function respond() {
    const child=spawn(api?"node":"npx",api?["bin/server.js"]:["--offline","serve","dist","-s","-l",env.PORT],
      {cwd:dir,env,stdio:"ignore",detached:true});
    child.on("error",()=>{});
    try {
      const response=spawnSync("node",["-e","("+probe.toString()+")()",recipe],{cwd:dir,env,encoding:"utf8",timeout:35000});
      const code=Number(response.stdout);
      if (!child.pid || response.status!==0 || !Number.isInteger(code) || code<200 || code>=500) fail("http","response");
      return code;
    } finally { if (child.pid) try {process.kill(-child.pid,"SIGKILL");} catch { /* Already stopped. */ } }
  }
  const first=respond();
  passed.push("http");
  if (api) {
    const fingerprint=()=>invoke("restart","node",["-e","("+ledger.toString()+")().catch(()=>process.exit(1))"],dir).trim();
    const before=fingerprint();
    invoke("restart","node",["ace","migration:run","--force"],dir);
    const second=respond();
    if (first!==second) fail("restart","response");
    if (!/^[a-f0-9]{64}$/.test(before) || before!==fingerprint()) fail("restart","ledger");
    passed.push("restart");
  }
  return first;
}
module.exports={configure,start,selectDatabase,testReason};
