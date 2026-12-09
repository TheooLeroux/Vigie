// Runtime self-identification in JavaScript served to the browser. Preserve the asset hash
// so a frontend observation can be distinguished from an installation/build log.
export function runtimePackages(source) {
  const versions = new Map();
  const patterns = [
    ['react-dom', /(?:^|[,{])\s*version\s*:\s*["'`]([^"'`]+)["'`]\s*,\s*rendererPackageName\s*:\s*["'`]react-dom["'`]/g],
    ['next', /\b(?:window|self)\.next\s*=\s*\{\s*version\s*:\s*["'`]([^"'`]+)["'`]\s*[,}]/g],
  ];
  for (const [name, pattern] of patterns) {
    for (const [,version] of source.matchAll(pattern)) {
      if (/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version)) {
        versions.set(name + '@' + version, {name,version});
      }
    }
  }
  return [...versions.values()];
}

export function linkedCdnPackages(html) {
  const packages = new Map();
  for (const tag of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b([^>]*)>/gi)) {
    const attr = /(?:^|\s)src\s*=\s*(["'])([^"']+)\1/i.exec(tag[1]);
    if (!attr) continue;
    const match = /^https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/([a-z0-9_.-]+)\/(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)\/[^?#]+\.js(?:[?#].*)?$/i.exec(attr[2]);
    if (match) packages.set(match[1]+'@'+match[2], {name:match[1], version:match[2], registry:'cdnjs'});
  }
  return [...packages.values()];
}
