import { describe, expect, it, vi } from 'vitest';
import { runReleaseTransaction } from '../../scripts/release-transaction.mjs';

function fixture() {
  const events = [];
  let retained = false;
  const lease = {
    assertHeld: vi.fn(async () => { events.push('held'); }),
    retain: vi.fn(() => { events.push('retain'); retained = true; }),
    release: vi.fn(async () => {
      if (retained) throw new Error('retained');
      events.push('release');
    }),
  };
  const operation = (name, result) => vi.fn(async () => { events.push(name); return result; });
  const operations = {
    verifyBaseline: operation('baseline', true),
    verifyCandidates: operation('candidates', true),
    deployBackend: operation('backend', { generation: 'verified-generation' }),
    verifyBackend: operation('verify-backend', true),
    publishFrontend: operation('frontend', 'published'),
    verifyRelease: operation('verify-release', true),
    restore: operation('restore', true),
    verifyRestored: operation('verify-restored', true),
  };
  return { lease, operations, events };
}

describe('release transaction', () => {
  it('holds one lease through verification, backend, frontend and final verification', async () => {
    const { lease, operations, events } = fixture();
    await expect(runReleaseTransaction({ lease, ...operations })).resolves.toEqual({ status: 'published' });
    expect(events.filter(event => event !== 'held')).toEqual([
      'baseline', 'candidates', 'backend', 'verify-backend', 'frontend', 'verify-release', 'release',
    ]);
    expect(operations.verifyBackend).toHaveBeenCalledWith({ generation: 'verified-generation' });
    expect(operations.verifyRelease).toHaveBeenCalledWith({ generation: 'verified-generation' });
    expect(lease.retain).not.toHaveBeenCalled();
  });

  it('releases a held lease when preflight rejects before backend mutation', async () => {
    const { lease, operations } = fixture();
    operations.verifyCandidates.mockResolvedValue(false);
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('verifyCandidates');
    expect(operations.deployBackend).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
    expect(lease.retain).not.toHaveBeenCalled();
  });

  it.each(['deployBackend', 'verifyBackend', 'publishFrontend', 'verifyRelease'])(
    'retains the lease after an ambiguous %s error', async name => {
      const { lease, operations } = fixture();
      operations[name].mockRejectedValue(new Error('uncertain outcome'));
      await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('uncertain outcome');
      expect(lease.retain).toHaveBeenCalledOnce();
      expect(lease.release).not.toHaveBeenCalled();
      expect(operations.restore).not.toHaveBeenCalled();
    },
  );

  it('restores only after the adapter reports a settled failure and verifies both systems', async () => {
    const { lease, operations, events } = fixture();
    operations.publishFrontend.mockResolvedValue('restore-required');
    await expect(runReleaseTransaction({ lease, ...operations })).resolves.toEqual({ status: 'restored' });
    expect(events.filter(event => event !== 'held').slice(-3)).toEqual(['restore', 'verify-restored', 'release']);
    expect(operations.verifyRestored).toHaveBeenCalledWith({ generation: 'verified-generation' });
  });

  it.each(['restore', 'verifyRestored'])('retains the lease when %s fails', async name => {
    const { lease, operations } = fixture();
    operations.publishFrontend.mockResolvedValue('restore-required');
    operations[name].mockRejectedValue(new Error('restore incomplete'));
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('restore incomplete');
    expect(lease.retain).toHaveBeenCalledOnce();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it.each(['restore', 'verifyRestored'])('retains the lease when %s does not confirm success', async name => {
    const { lease, operations } = fixture();
    operations.publishFrontend.mockResolvedValue('restore-required');
    operations[name].mockResolvedValue(false);
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow(name);
    expect(lease.retain).toHaveBeenCalledOnce();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('retains the lease if backend verification fails or frontend result is unknown', async () => {
    for (const name of ['verifyBackend', 'publishFrontend']) {
      const { lease, operations } = fixture();
      operations[name].mockResolvedValue(false);
      await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow();
      expect(lease.retain).toHaveBeenCalledOnce();
      expect(lease.release).not.toHaveBeenCalled();
    }
  });

  it('does not start a deployment when lease ownership is lost during preflight', async () => {
    const { lease, operations } = fixture();
    lease.assertHeld.mockRejectedValue(new Error('lost ownership'));
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('lock cleanup requires inspection');
    expect(lease.retain).toHaveBeenCalledOnce();
    expect(lease.release).not.toHaveBeenCalled();
    expect(operations.deployBackend).not.toHaveBeenCalled();
  });

  it('retains the lease when ownership is lost after backend deployment', async () => {
    const { lease, operations } = fixture();
    let held = true;
    lease.assertHeld.mockImplementation(async () => { if (!held) throw new Error('lost ownership'); });
    operations.deployBackend.mockImplementation(async () => { held = false; return { generation: 'new' }; });
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('lost ownership');
    expect(operations.verifyBackend).not.toHaveBeenCalled();
    expect(operations.publishFrontend).not.toHaveBeenCalled();
    expect(lease.retain).toHaveBeenCalledOnce();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('retains the lease when ownership is lost after frontend publication', async () => {
    const { lease, operations } = fixture();
    let held = true;
    lease.assertHeld.mockImplementation(async () => { if (!held) throw new Error('lost ownership'); });
    operations.publishFrontend.mockImplementation(async () => { held = false; return 'published'; });
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('lost ownership');
    expect(operations.verifyRelease).not.toHaveBeenCalled();
    expect(operations.restore).not.toHaveBeenCalled();
    expect(lease.retain).toHaveBeenCalledOnce();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('retains the lease if release fails after publication is verified', async () => {
    const { lease, operations } = fixture();
    lease.release.mockRejectedValue(new Error('release outcome unknown'));
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('release outcome unknown');
    expect(operations.verifyRelease).toHaveBeenCalledOnce();
    expect(lease.retain).toHaveBeenCalledOnce();
  });

  it('retains the lease if cleanup fails before any deployment', async () => {
    const { lease, operations } = fixture();
    operations.verifyBaseline.mockResolvedValue(false);
    lease.release.mockRejectedValue(new Error('release outcome unknown'));
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('lock cleanup requires inspection');
    expect(operations.deployBackend).not.toHaveBeenCalled();
    expect(lease.retain).toHaveBeenCalledOnce();
  });

  it('rejects incomplete adapter contracts without changing the lease', async () => {
    const { lease, operations } = fixture();
    delete operations.verifyRestored;
    await expect(runReleaseTransaction({ lease, ...operations })).rejects.toThrow('every release transaction operation');
    expect(lease.release).not.toHaveBeenCalled();
    expect(lease.retain).not.toHaveBeenCalled();
  });
});
