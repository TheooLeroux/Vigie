import assert from "node:assert/strict";
import test from "node:test";
import { Capture, viteBuildFiles, viteStaticScript } from "../scripts/vercel-static-files";

test("le profil Vite exige la fin du build, une page et un seul bundle", () => {
  const events = ["vite v8.0.0 building client environment for production...", "dist/index.html   0.70 kB",
    "dist/assets/index-cf70.js  25.21 kB", "✓ built in 1.2s"].map(text => ({ text }));
  assert.deepEqual([...viteBuildFiles(events)], ["/assets/index-cf70.js"]);
  assert.throws(() => viteBuildFiles(events.slice(0, -1)));
  assert.throws(() => viteBuildFiles([...events, { text: "dist/secondary.html  2.01 kB" }]));
  assert.throws(() => viteBuildFiles([...events, { text: "dist/assets/extra.js  2.01 kB" }]));
});

test("une API applicative, une image dynamique ou un import suspend la capture statique", () => {
  for (const script of ['fetch("/api/data")', 'import(path)', 'new Worker(path)', '"/images/" + id + ".png"'])
    assert.throws(() => viteStaticScript(script));
  const capture = new Capture();
  capture.add("public/assets/app.js", Buffer.from("localStorage.getItem('theme')"));
  assert.equal(capture.browserStorage, true);
  assert.throws(() => capture.add("../app.js", Buffer.alloc(0)));
  assert.throws(() => capture.add("public/assets/app.js", Buffer.alloc(0)));
});
