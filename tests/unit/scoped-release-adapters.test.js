import { describe, expect, it, vi } from 'vitest';
import { artifactDigest, createFinanceCandidateAdapters, freezeArtifact } from '../../scripts/scoped-release-adapters.mjs';

const file = (path, value) => ({ path, bytes: Buffer.from(value) });
function fixture() {
  const baseline = [file('index.js', 'original'), file('handlers/finance-activity.js', 'a'), file('handlers/finance-model.js', 'm'), file('handlers/finance.js', 'f')];
  const candidate = [file('index.js', 'original'), file('handlers/finance-activity.js', 'a2'), file('handlers/finance-model.js', 'm2'), file('handlers/finance.js', 'f2')];
  const lease = { assertHeld: vi.fn(async () => {}) };
  const baselineDigest = artifactDigest(freezeArtifact(baseline));
  const candidateDigest = artifactDigest(freezeArtifact(candidate));
  const readBaseline = vi.fn(async () => baseline);
  const readCandidate = vi.fn(async () => candidate);
  const verifyDeployedSource = vi.fn(async () => true);
  const submitFinance = vi.fn(async ({ target, digest }) => ({ target, digest, generation: 'new-generation' }));
  const adapters = createFinanceCandidateAdapters({ lease, baselineDigest, candidateDigest, readBaseline, readCandidate, verifyDeployedSource, submitFinance });
  return { baseline, candidate, lease, baselineDigest, candidateDigest, readBaseline, readCandidate, verifyDeployedSource, submitFinance, adapters };
}

describe('scoped finance release adapters', () => {
  it('requires preflight and binds deployment to pinned immutable content and finance target', async () => {
    const f = fixture();
    await expect(f.adapters.deployBackend()).rejects.toThrow('preflight');
    expect(await f.adapters.verifyCandidates()).toBe(true);
    const receipt = await f.adapters.deployBackend();
    expect(receipt.target).toBe('functions:finance');
    const submitted = f.submitFinance.mock.calls[0][0];
    expect(submitted.digest).toBe(f.candidateDigest);
    expect(Object.isFrozen(submitted.files)).toBe(true);
    expect(Object.isFrozen(submitted.files[0])).toBe(true);
    expect(submitted.files.find(entry => entry.path === 'handlers/finance.js').base64).toBe(Buffer.from('f2').toString('base64'));
    expect(f.verifyDeployedSource).toHaveBeenCalledTimes(2);
    await expect(f.adapters.deployBackend()).rejects.toThrow('preflight');
  });

  it('copies bytes so later mutations do not change the approved payload', () => {
    const bytes = Buffer.from('original');
    const frozen = freezeArtifact([{ path: 'file.js', bytes }]);
    bytes.fill(0);
    expect(frozen[0].base64).toBe(Buffer.from('original').toString('base64'));
  });

  it.each(['add', 'remove', 'unrelated', 'missing-approved-change'])('rejects %s scope changes even when candidate is separately pinned', async kind => {
    const f = fixture();
    if (kind === 'add') f.candidate.push(file('handlers/email.js', 'extra'));
    if (kind === 'remove') f.candidate.pop();
    if (kind === 'unrelated') f.candidate[0].bytes = Buffer.from('changed');
    if (kind === 'missing-approved-change') f.candidate[1].bytes = Buffer.from('a');
    const adapters = createFinanceCandidateAdapters({ ...f, candidateDigest: artifactDigest(freezeArtifact(f.candidate)) });
    await expect(adapters.verifyCandidates()).rejects.toThrow(/inventory|scope/);
    expect(f.submitFinance).not.toHaveBeenCalled();
  });

  it('rejects tampering after preflight without invoking the transport', async () => {
    const f = fixture();
    await f.adapters.verifyCandidates();
    f.candidate[1].bytes = Buffer.from('tampered');
    await expect(f.adapters.deployBackend()).rejects.toThrow('digest mismatch');
    expect(f.submitFinance).not.toHaveBeenCalled();
  });

  it('rejects a false or throwing source verifier and a lost lease', async () => {
    const f = fixture();
    f.verifyDeployedSource.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'));
    await expect(f.adapters.verifyCandidates()).rejects.toThrow('not verified');
    await expect(f.adapters.verifyCandidates()).rejects.toThrow('unavailable');
    f.lease.assertHeld.mockRejectedValueOnce(new Error('lease lost'));
    await expect(f.adapters.verifyCandidates()).rejects.toThrow('lease lost');
    expect(f.submitFinance).not.toHaveBeenCalled();
  });

  it('rejects malformed or mismatched transport receipts', async () => {
    const f = fixture();
    for (const value of [false, {}, { target: 'functions:other', digest: f.candidateDigest, generation: 'g' }, { target: 'functions:finance', digest: 'wrong', generation: 'g' }]) {
      f.submitFinance.mockResolvedValueOnce(value);
      await f.adapters.verifyCandidates();
      await expect(f.adapters.deployBackend()).rejects.toThrow('receipt was not verified');
    }
  });

  it('rejects concurrent preflight while submission is pending', async () => {
    const f = fixture();
    let resolveSubmission;
    let started;
    const submitting = new Promise(resolve => { started = resolve; });
    f.submitFinance.mockImplementation(({ target, digest }) => {
      started();
      return new Promise(resolve => { resolveSubmission = () => resolve({ target, digest, generation: 'new' }); });
    });
    await f.adapters.verifyCandidates();
    const deployment = f.adapters.deployBackend();
    await submitting;
    await expect(f.adapters.verifyCandidates()).rejects.toThrow('already in use');
    resolveSubmission();
    await expect(deployment).resolves.toMatchObject({ generation: 'new' });
  });

  it('rejects duplicate, unsafe and non-byte inputs', () => {
    expect(() => freezeArtifact([file('../escape', 'x')])).toThrow('Unsafe release path');
    expect(() => freezeArtifact([file('x', '1'), file('x', '2')])).toThrow('Duplicate');
    expect(() => freezeArtifact([{ path: 'x', bytes: 'not bytes' }])).toThrow('Invalid');
  });
});
