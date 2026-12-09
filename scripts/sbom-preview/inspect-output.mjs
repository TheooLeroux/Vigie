import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const [output, privateFile] = process.argv.slice(2);
const digest = value => createHash('sha256').update(value).digest('hex');
const bom = await readFile(privateFile);
const digestBom = digest(bom);
const staticRoot = await realpath(path.join(output, 'static'));
const files = [];
async function walk(dir, names) {
  for (const entry of await readdir(dir, {withFileTypes:true})) {
    const name = [...names, entry.name];
    const resolved = await realpath(path.join(dir, entry.name));
    assert(resolved.startsWith(staticRoot + path.sep), 'Static entry escapes public build');
    const info = await stat(resolved);
    if (info.isDirectory()) { await walk(resolved, name); continue; }
    assert(info.isFile());
    const publicPath = name.join('/');
    assert(!/(?:^|\/)(?:\.env(?:\..*)?|\.git|\.vigie-preview-inventory|node_modules)(?:\/|$)|(?:\.cdx\.json|\.map)$|(?:^|\/)(?:sbom|bom)\.json$/i.test(publicPath), 'Private file found in public output');
    const bytes = await readFile(resolved);
    const sha256 = digest(bytes);
    assert.notEqual(sha256, digestBom, 'Private SBOM found in public output');
    files.push({path:publicPath, sha256});
  }
}
await walk(staticRoot, []);
files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
assert(files.some(f => f.path === 'index.html') && files.some(f => /\.js$/.test(f.path)));
const config = JSON.parse(await readFile(path.join(output, 'config.json'), 'utf8'));
assert.equal(config.version, 3);
const functions = (await readdir(path.join(output, 'functions/api'))).filter(name => name.endsWith('.func')).sort();
assert(functions.length > 0);
console.log(JSON.stringify({bomSha256:digestBom,staticSha256:digest(JSON.stringify(files)),files,functions}));
