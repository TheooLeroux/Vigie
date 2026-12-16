// Runs in the final image. Only fixed-shape receipts leave this process.
const fs=require("node:fs");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const hash=file=>crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function get(path) {
  const res=await fetch("http://127.0.0.1:3389"+path,{redirect:"manual",signal:AbortSignal.timeout(2500)});
  assert.equal(res.status,200);
  return Buffer.from(await res.arrayBuffer());
}

async function check() {
  const recipe=process.argv[1];
  assert.deepEqual(fs.readdirSync("/sys/class/net"),["lo"]);
  const receipt={node:process.versions.node,manifest:hash("package.json"),lock:hash("pnpm-lock.yaml"),assets:0};
  let body;
  for(let i=0;i<60;i++) {
    try { body=await get("/"); break; }
    catch { await new Promise(resolve=>setTimeout(resolve,300)); }
  }
  assert.ok(body?.length);
  if(recipe==="adonis") receipt.server=hash("build/bin/server.js");
  if(recipe==="static") {
    assert.ok(body.equals(fs.readFileSync("dist/index.html")));
    const paths=new Set(Array.from(body.toString().matchAll(/(?:src|href)=["'](\/assets\/[\w./-]+\.(?:js|css))["']/g),m=>m[1]));
    assert.ok(paths.size>0 && paths.size<=64);
    for(const path of paths) {
      assert.ok(!path.includes(".."));
      const received=await get(path);
      assert.ok(received.length && received.equals(fs.readFileSync("dist"+path)));
    }
    receipt.assets=paths.size;
  }
  console.log(JSON.stringify(receipt));
}
check().catch(()=>process.exit(1));
