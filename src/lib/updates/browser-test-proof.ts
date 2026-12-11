export type BrowserTestProof = {
  commit: string;
  production: string;
  node: string;
  manifest: string;
  lock: string;
  checkedAt: number;
};

export function matchesBrowserProof(proof: BrowserTestProof | undefined, source: {
    commit: string; production: string; node: string; manifest: string; lock: string;
}, now = Date.now()) {
  return !!proof && /^[a-f0-9]{40}$/.test(source.commit) && /^dpl_[a-zA-Z0-9]+$/.test(source.production) &&
    /^\d+\.\d+\.\d+$/.test(source.node) && [source.manifest,source.lock].every(s => /^[a-f0-9]{64}$/.test(s)) &&
    proof.commit === source.commit && proof.production === source.production && proof.node === source.node &&
    proof.manifest === source.manifest && proof.lock === source.lock && Number.isSafeInteger(proof.checkedAt) &&
    proof.checkedAt <= now && now - proof.checkedAt < 6*60*60_000;
}

// Use only an exact runtime recorded by the worker for the selected Vercel Node line.
export function browserBuildInputs(lines: string[], runtime?: string) {
  for (const line of lines) {
    const m = /^VIGIE_BROWSER_INPUT (\d{1,2}\.\d{1,3}\.\d{1,3}) ([a-f0-9]{64}) ([a-f0-9]{64}) (?:verified|different|untested)$/.exec(line);
    if (m && runtime === m[1].split(".")[0]+".x") return {node:m[1],manifest:m[2],lock:m[3]};
  }
}

export type BrowserInputs = Pick<BrowserTestProof,"node"|"manifest"|"lock">;

export function sameBrowserInputs(actual: BrowserInputs, expected: BrowserInputs) {
  return actual.node === expected.node && actual.manifest === expected.manifest && actual.lock === expected.lock;
}

// A previous attempt can describe an older selection at the same commit.
// Recheck once against the current builder before spending time on the suite.
export async function confirmedBrowserInputs(actual: BrowserInputs, reference: BrowserInputs, refresh?: () => Promise<BrowserInputs>) {
  if (sameBrowserInputs(actual,reference)) return true;
  return !!refresh && sameBrowserInputs(actual,await refresh());
}
