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
