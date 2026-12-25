import { createHash } from 'node:crypto';
import { safePath } from './release-artifact.mjs';

const FINANCE_TARGET = 'functions:finance';
const ALLOWED_CHANGES = Object.freeze([
  'handlers/finance-activity.js',
  'handlers/finance-model.js',
  'handlers/finance.js',
]);
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Payloads are copied into immutable strings before hashes or transport are used.
export function freezeArtifact(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('Artifact files are required.');
  const seen = new Set();
  const result = files.map(file => {
    if (!file || typeof file.path !== 'string' || !ArrayBuffer.isView(file.bytes) || file.bytes.BYTES_PER_ELEMENT !== 1) throw new Error('Invalid artifact file.');
    const name = safePath(file.path);
    if (seen.has(name)) throw new Error('Duplicate artifact path.');
    seen.add(name);
    const bytes = Buffer.from(file.bytes);
    return Object.freeze({ path: name, sha256: sha256(bytes), size: bytes.length, base64: bytes.toString('base64') });
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return Object.freeze(result);
}

export function artifactDigest(files) {
  return sha256(JSON.stringify(files.map(({ path, sha256: hash, size }) => [path, hash, size])));
}

function validateScope(baseline, candidate) {
  if (baseline.length !== candidate.length) throw new Error('Finance candidate file inventory changed.');
  const changes = [];
  for (let i = 0; i < baseline.length; i++) {
    if (baseline[i].path !== candidate[i].path) throw new Error('Finance candidate file inventory changed.');
    if (baseline[i].sha256 !== candidate[i].sha256 || baseline[i].size !== candidate[i].size) changes.push(candidate[i].path);
  }
  if (JSON.stringify(changes) !== JSON.stringify(ALLOWED_CHANGES)) throw new Error('Finance candidate changes are outside the approved scope.');
}

// The caller must independently pin the deployed source and reviewed candidate
// digests. submitFinance must actually deploy these bytes and verify its receipt;
// this isolated adapter cannot establish those production guarantees itself.
export function createFinanceCandidateAdapters({ lease, baselineDigest, candidateDigest, readBaseline, readCandidate, verifyDeployedSource, submitFinance }) {
  if (!lease || typeof lease.assertHeld !== 'function' || ![baselineDigest, candidateDigest].every(value => /^[a-f0-9]{64}$/.test(value || '')) ||
      [readBaseline, readCandidate, verifyDeployedSource, submitFinance].some(value => typeof value !== 'function')) {
    throw new Error('Pinned digests, lease and finance adapters are required.');
  }

  async function verifiedCandidate() {
    await lease.assertHeld();
    if (await verifyDeployedSource(baselineDigest) !== true) throw new Error('Deployed finance source was not verified.');
    await lease.assertHeld();
    const baseline = freezeArtifact(await readBaseline());
    const candidate = freezeArtifact(await readCandidate());
    await lease.assertHeld();
    if (artifactDigest(baseline) !== baselineDigest || artifactDigest(candidate) !== candidateDigest) throw new Error('Finance artifact digest mismatch.');
    validateScope(baseline, candidate);
    return candidate;
  }

  let preflightPassed = false;
  let busy = false;
  async function exclusive(operation) {
    if (busy) throw new Error('Finance release adapter is already in use.');
    busy = true;
    try { return await operation(); } finally { busy = false; }
  }
  return Object.freeze({
    async verifyCandidates() {
      return exclusive(async () => {
        preflightPassed = false;
        await verifiedCandidate();
        preflightPassed = true;
        return true;
      });
    },
    async deployBackend() {
      return exclusive(async () => {
        if (!preflightPassed) throw new Error('Finance candidate preflight is required.');
        preflightPassed = false;
        const files = await verifiedCandidate();
        await lease.assertHeld();
        const receipt = await submitFinance(Object.freeze({ target: FINANCE_TARGET, digest: candidateDigest, files }));
        await lease.assertHeld();
        if (!receipt || receipt.target !== FINANCE_TARGET || receipt.digest !== candidateDigest || !receipt.generation) throw new Error('Finance deployment receipt was not verified.');
        return receipt;
      });
    },
  });
}
