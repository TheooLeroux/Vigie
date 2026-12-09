import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const npmManifest = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/;

export function safeName(value) {
  assert(typeof value === 'string' && value.length && value.length <= 1024);
  assert(!value.split('/').some(s => !s || s === '.' || s === '..' || /[\\:\x00-\x1f]/.test(s)), 'Unsafe artifact path');
  return value;
}

export function previewDatabase(raw) {
  const url = new URL(raw);
  assert(url.protocol === 'postgresql:' && url.hostname.endsWith('.neon.tech') && url.pathname === '/vigie_sbom_preview');
  return url.href;
}

export function installedPackages(route, manifests) {
  const pairs = new Map();
  for (const [file, uid] of route.files.filter(([f]) => npmManifest.test(f))) {
    const raw = manifests[uid];
    assert.equal(hash(raw, 'sha1'), uid, 'Package manifest differs from deployment');
    const pkg = JSON.parse(raw);
    assert(typeof pkg.name === 'string' && typeof pkg.version === 'string' && pkg.name && pkg.version, 'Unversioned package root in function');
    pairs.set(JSON.stringify([pkg.name, pkg.version]), [pkg.name, pkg.version]);
  }
  return [...pairs.values()].sort((a,b) => compare(a[0],b[0]) || compare(a[1],b[1]));
}
